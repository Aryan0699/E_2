package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.tools.contract.ToolException
import java.math.BigInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.Serializable
import kotlin.coroutines.coroutineContext

data class PolicyScope(val userId: String, val wallet: String, val chainId: Long)

@Serializable
data class TransferPolicy(
    val transactionLimitWei: String? = null,
    val dailyLimitWei: String? = null,
    val gasEstimateLimitWei: String? = null,
    val blockedRecipients: Set<String> = emptySet(),
    val allowContractCalls: Boolean = false,
) {
    init {
        for (limit in listOfNotNull(transactionLimitWei, dailyLimitWei, gasEstimateLimitWei)) {
            require(Regex("0|[1-9][0-9]{0,77}").matches(limit) && limit.toBigInteger().bitLength() <= 256)
        }
        require(blockedRecipients.all(ADDRESS::matches))
    }
}

data class PolicySnapshot(val revision: Long, val rules: TransferPolicy)

fun interface PolicySource {
    suspend fun read(scope: PolicyScope): PolicySnapshot
}

fun interface PolicyLog {
    fun event(stage: String, stepIndex: Int?, code: String)
}

@Serializable
data class SimulationStepDecision(
    val stepIndex: Int,
    val status: String,
    val stage: String? = null,
    val reasonCode: String? = null,
) {
    val retained: Boolean get() = status == "passed"
}

internal const val DAILY_WINDOW_MS = 24 * 60 * 60 * 1000L

internal class TransactionPolicy(private val policy: TransferPolicy) {
    private val blocked = policy.blockedRecipients.map(String::lowercase).toSet()
    private val perTransfer = policy.transactionLimitWei?.toBigInteger()
    private val daily = policy.dailyLimitWei?.toBigInteger()
    private val gas = policy.gasEstimateLimitWei?.toBigInteger()
    val hasDailyCap: Boolean get() = daily != null

    fun pre(step: ProposalStep, spent: BigInteger): String? {
        val amount = step.value.toBigInteger()
        return when {
            step.kind == "contract_call" && !policy.allowContractCalls -> "CONTRACT_CALL_DISABLED"
            step.to.lowercase() in blocked || step.deployment?.predictedAddress?.lowercase() in blocked -> "RECIPIENT_BLOCKED"
            perTransfer != null && amount > perTransfer -> "TRANSACTION_LIMIT_EXCEEDED"
            daily != null && spent + amount > daily -> "DAILY_SPENDING_LIMIT_EXCEEDED"
            else -> null
        }
    }

    fun post(estimatedGasCost: String): String? {
        val cost = estimatedGasCost.toBigIntegerOrNull()?.takeIf { it.signum() >= 0 }
            ?: throw ToolException("SIMULATION_UNAVAILABLE", "The simulator returned an invalid gas estimate.")
        return if (gas != null && cost > gas) "GAS_LIMIT_EXCEEDED" else null
    }
}

internal data class PolicySimulation(val report: SimulationReport?, val steps: List<SimulationStepDecision>)

/** Replay discards the entire dirty session. Candidate and report indexes are local to each pass. */
internal suspend fun simulateWithPolicy(
    simulator: ReplaySimulationPort,
    intent: ExecutionIntent,
    steps: List<ProposalStep>,
    policy: TransactionPolicy,
    trackedSpend: BigInteger,
    log: PolicyLog,
): PolicySimulation {
    val dropped = mutableMapOf<Int, SimulationStepDecision>()
    val replay by lazy { simulator.replay(intent.chainId) }
    var pinnedBlock: com.ethereumagent.simulator.contract.PinnedBlock? = null
    while (true) {
        coroutineContext.ensureActive()
        var tentative = trackedSpend
        val preSkipped = mutableMapOf<Int, SimulationStepDecision>()
        val candidates = steps.withIndex().filter { (_, step) ->
            if (step.stepIndex in dropped) return@filter false
            val reason = policy.pre(step, tentative)
            if (reason == null) {
                tentative += step.value.toBigInteger()
                true
            } else {
                preSkipped[step.stepIndex] = SimulationStepDecision(
                    step.stepIndex, ExecutionStepStatus.POLICY_VIOLATED, "pre_policy", reason,
                )
                false
            }
        }
        fun finalDecisions() = steps.map { step ->
            dropped[step.stepIndex] ?: preSkipped[step.stepIndex]?.also {
                log.event("pre_policy", it.stepIndex, requireNotNull(it.reasonCode))
            } ?: SimulationStepDecision(step.stepIndex, "passed").also {
                log.event("pre_policy", it.stepIndex, "PASS")
                log.event("post_policy", it.stepIndex, "PASS")
            }
        }
        if (candidates.isEmpty()) return PolicySimulation(null, finalDecisions())

        var report: SimulationReport? = null
        var rejected: SimulationStepDecision? = null
        replay.open(intent.copy(steps = candidates.map { intent.steps[it.index] })).use { session ->
            requireValidSimulation(session.stepCount == candidates.size && (pinnedBlock == null || pinnedBlock == session.pinnedBlock))
            pinnedBlock = session.pinnedBlock
            for ((index, candidate) in candidates.withIndex()) {
                coroutineContext.ensureActive()
                val current = session.runStep(index + 1)
                val step = current.steps.lastOrNull()
                requireValidSimulation(
                    current.requestId == intent.requestId && current.chain.chainId == intent.chainId &&
                        current.chain.blockNumber == session.pinnedBlock.number &&
                        current.account.address.equals(intent.account.address, true) &&
                        current.checks.stateRestored && current.checks.balanceChangesExplained &&
                        current.steps.size == index + 1 && current.steps.map { it.index } == (1..index + 1).toList() &&
                        current.steps.dropLast(1).all { it.status == "success" } && step != null &&
                        current.outcome.allSucceeded == (step.status == "success") &&
                        current.outcome.failedStep == if (step.status == "success") null else index + 1,
                )
                checkNotNull(step)
                val original = candidate.value.stepIndex
                if (step.status != "success") {
                    rejected = SimulationStepDecision(original, ExecutionStepStatus.SIMULATION_FAILED, "simulate", safeReasonCode(step.reasonCode) ?: "simulation_failed")
                    break
                }
                val reason = policy.post(step.estimatedGasCost)
                if (reason != null) {
                    rejected = SimulationStepDecision(original, ExecutionStepStatus.POLICY_VIOLATED, "post_policy", reason)
                    break
                }
                report = current
            }
        }
        val failure = rejected ?: return PolicySimulation(report, finalDecisions())
        dropped[failure.stepIndex] = failure
        log.event(requireNotNull(failure.stage), failure.stepIndex, requireNotNull(failure.reasonCode))
        log.event("replay", failure.stepIndex, "STEP_EXCLUDED")
    }
}

private fun requireValidSimulation(valid: Boolean) {
    if (!valid) throw ToolException("SIMULATION_UNAVAILABLE", "The simulator returned inconsistent results.")
}

/** Used when the user has not saved a policy for a wallet and network: no limits, and contract calls allowed. */
internal val NO_LIMITS_POLICY = TransferPolicy(allowContractCalls = true)

/**
 * The policy for [scope]. Revision 0 means nothing is saved (or no passphrase exists), which places no limits on
 * payments: a policy is optional, and only narrows what is allowed once the user saves one.
 */
internal suspend fun PolicySource.readSafely(scope: PolicyScope): PolicySnapshot = try {
    read(scope).let { if (it.revision == 0L) it.copy(rules = NO_LIMITS_POLICY) else it }
} catch (error: CancellationException) {
    throw error
} catch (_: Exception) {
    throw ToolException("POLICY_UNAVAILABLE", "Transfer rules could not be loaded.")
}

internal suspend fun TransactionStore.spent(scope: PolicyScope, now: Long): BigInteger =
    trackedSpend(scope, now - DAILY_WINDOW_MS, now).fold(BigInteger.ZERO) { sum, value ->
        val wei = value.toBigIntegerOrNull()?.takeIf { it.signum() >= 0 }
            ?: throw ToolException("POLICY_UNAVAILABLE", "Tracked spending could not be verified.")
        sum + wei
    }
