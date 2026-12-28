package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.simulator.contract.StepReport
import com.ethereumagent.tools.contract.ToolException
import java.math.BigDecimal
import java.math.BigInteger
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.jsonPrimitive
import org.bouncycastle.jcajce.provider.digest.Keccak

private val TRANSFER_TOPIC = eventTopic("Transfer(address,address,uint256)")
private val APPROVAL_TOPIC = eventTopic("Approval(address,address,uint256)")
private val WORD = Regex("0x[0-9a-fA-F]{64}")
private const val SLIPPAGE_LIMIT_EXCEEDED = "SLIPPAGE_LIMIT_EXCEEDED"

internal data class ContractEvaluation(val check: ContractCheck, val report: SimulationReport? = null)

internal suspend fun ToolHandlers.swapPolicy(scope: PolicyScope): PolicySnapshot =
    ports.policy?.readSafely(scope)
        ?: throw ToolException("POLICY_NOT_CONFIGURED", "Transfer rules are not available on this device.")

internal suspend fun ToolHandlers.evaluateContract(
    proposal: Proposal,
    owner: String,
    snapshot: PolicySnapshot,
    reviewed: ContractCheck? = null,
    reviewedStep: ExecutionPlanStep? = null,
): ContractEvaluation {
    val step = proposal.steps.single()
    val action = checkNotNull(step.contract)
    if (!contractBindingValid(proposal.chainId, owner, step)) return blocked("INVALID_CONTRACT_CALL")
    val rules = TransactionPolicy(snapshot.rules)
    val scope = PolicyScope(proposal.userId, owner.lowercase(), proposal.chainId)
    val spent = if (rules.hasDailyCap) store().spent(scope, ports.clock.nowMs()) else BigInteger.ZERO
    rules.pre(step, spent)?.let { return blocked(it) }
    if (action.operation != ContractOperation.SWAP &&
        snapshot.rules.blockedRecipients.any { it.equals(swapDeployment(proposal.chainId).router, true) }) {
        return blocked("RECIPIENT_BLOCKED")
    }

    val simulator = ports.simulation as? ReplaySimulationPort
        ?: throw ToolException("SIMULATION_UNAVAILABLE", "Pinned contract simulation is unavailable.")
    val intent = ExecutionIntent(
        "1", proposal.proposalId, proposal.chainId, ExecutionAccount("eoa", owner),
        listOf(NativeTransferStep(step.kind, step.to, step.value, step.data, reviewedStep?.gas)),
    )
    val replay = simulator.replay(proposal.chainId)
    return try {
        val report = replay.open(intent).use { fork ->
            verifyForkReport(intent, fork.pinnedBlock.number, fork.pinnedBlock.hash, fork.runStep(1))
        }
        val facts = report.steps.single()
        if (facts.status == "success") {
            rules.post(facts.estimatedGasCost)?.let { return blocked(it, report) }
        }
        if (action.operation != ContractOperation.SWAP) {
            if (facts.status != "success") return blocked(safeReasonCode(facts.reasonCode) ?: "SIMULATION_FAILED", report)
            if (!approvalEffect(facts, owner, step, proposal.chainId)) return blocked("APPROVAL_EFFECT_UNVERIFIED", report)
            return ContractEvaluation(ContractCheck(), report)
        }

        val quote = checkNotNull(action.quote)
        val route = swapDeployment(proposal.chainId)
        val tokenOut = quote.request.output(route).address
        val priceRevert = facts.reasonCode == "execution_reverted" && isMinimumOutputRevert(facts.output)
        val measurement = when {
            facts.status == "success" -> outputDelivered(facts, owner, tokenOut) to false
            priceRevert -> {
                // This alternate calldata only runs on a second instance of the original in-memory fork.
                val diagnostic = swapStep(proposal.chainId, owner, quote, diagnostic = true)
                val alternate = intent.copy(steps = listOf(intent.steps.single().copy(data = diagnostic.data)))
                val replayed = replay.open(alternate).use { fork ->
                    if (fork.pinnedBlock.hash != report.chain.blockHash) throw unavailable()
                    verifyForkReport(alternate, fork.pinnedBlock.number, fork.pinnedBlock.hash, fork.runStep(1))
                }.steps.single()
                if (replayed.status != "success") return blocked("SLIPPAGE_UNVERIFIED", report)
                outputDelivered(replayed, owner, tokenOut) to false
            }
            facts.reasonCode == "execution_reverted" -> {
                val hash = report.chain.blockHash ?: return blocked("SLIPPAGE_UNVERIFIED", report)
                val estimate = try {
                    swapChain(proposal.chainId).quoteAtFee(quote.request, quote.poolFee, SwapBlock(report.chain.blockNumber, hash))
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    return blocked("SLIPPAGE_UNVERIFIED", report)
                }
                estimate to true
            }
            else -> return blocked(safeReasonCode(facts.reasonCode) ?: "SIMULATION_FAILED", report)
        }
        val (amount, estimated) = measurement
        val baseline = quote.quotedAmountOut.toBigInteger()
        val measured = swapMeasurement(baseline, amount, estimated)
        if (exceedsSlippage(baseline, amount, quote.request.slippageBps)) {
            return blocked(SLIPPAGE_LIMIT_EXCEEDED, report, measured)
        }
        if (priceRevert) return blocked("SLIPPAGE_UNVERIFIED", report, measured)
        val revert = facts.reasonCode.takeIf { facts.status != "success" }
        if (revert != null) {
            val maxGas = if (reviewedStep == null) facts.maxGasCost else {
                val gas = reviewedStep.gas?.toBigIntegerOrNull()
                val fee = reviewedStep.maxFeePerGas?.toBigIntegerOrNull()
                if (gas == null || fee == null) return blocked("GAS_UNVERIFIED", report, measured)
                if (fee < report.chain.baseFeePerGas.toBigInteger()) return blocked("FEE_TOO_LOW", report, measured)
                (gas * fee).toString()
            }
            if (maxGas.toBigIntegerOrNull()?.signum() != 1 ||
                facts.gasLimit?.toBigIntegerOrNull()?.signum() != 1 ||
                facts.maxFeePerGas?.toBigIntegerOrNull()?.signum() != 1 ||
                facts.maxPriorityFeePerGas?.toBigIntegerOrNull()?.signum()?.let { it >= 0 } != true
            ) return blocked("GAS_UNVERIFIED", report, measured)
            rules.post(maxGas)?.let { return blocked(it, report, measured) }
            if (reviewed != null && reviewed.revertReason != revert) return blocked("SWAP_REVIEW_CHANGED", report, measured)
        }
        ContractEvaluation(ContractCheck(measured, revertReason = revert), report)
    } catch (e: CancellationException) {
        throw e
    } catch (e: ToolException) {
        throw e
    } catch (e: Exception) {
        throw ToolException("SIMULATION_UNAVAILABLE", "The swap could not be simulated on pinned state.", cause = e)
    }
}

private fun verifyForkReport(
    intent: ExecutionIntent,
    blockNumber: String,
    blockHash: String,
    report: SimulationReport,
): SimulationReport {
    val facts = report.steps.singleOrNull() ?: throw unavailable()
    val success = facts.status == "success"
    if (report.requestId != intent.requestId || report.chain.chainId != intent.chainId ||
        report.chain.blockNumber != blockNumber || !report.chain.blockHash.equals(blockHash, true) ||
        !report.account.address.equals(intent.account.address, true) || facts.index != 1 ||
        facts.kind != "contract_call" || !report.checks.stateRestored || !report.checks.balanceChangesExplained ||
        report.outcome.allSucceeded != success || report.outcome.failedStep != (if (success) null else 1)
    ) throw unavailable()
    return report
}

private fun unavailable() = ToolException("SIMULATION_UNAVAILABLE", "Pinned swap simulation returned inconsistent results.")

private fun isMinimumOutputRevert(output: String?): Boolean {
    if (output == null || !output.startsWith("0x08c379a0")) return false
    return runCatching {
        AbiCodec.decode(listOf("string"), "0x" + output.drop(10)).single().jsonPrimitive.content == "Too little received"
    }.getOrDefault(false)
}

private fun approvalEffect(facts: StepReport, owner: String, step: ProposalStep, chainId: Long): Boolean {
    val action = checkNotNull(step.contract)
    val router = swapDeployment(chainId).router
    val returnValue = facts.output
    // USDT has an empty ABI return. The Approval event verifies the effect for both ERC-20 variants.
    if (returnValue != "0x" && (!WORD.matches(returnValue.orEmpty()) || returnValue?.drop(2)?.toBigIntegerOrNull(16) != BigInteger.ONE)) {
        return false
    }
    return facts.logs.lastOrNull { log ->
        log.address.equals(step.to, true) && log.topics.size == 3 && log.topics[0].equals(APPROVAL_TOPIC, true) &&
            log.topics[1].equals(addressTopic(owner), true) && log.topics[2].equals(addressTopic(router), true)
    }?.data?.takeIf(WORD::matches)?.drop(2)?.toBigIntegerOrNull(16) == action.amount.toBigInteger()
}

private fun outputDelivered(facts: StepReport, owner: String, token: String): BigInteger {
    val wallet = addressTopic(owner)
    val logs = facts.logs.filter { log ->
        log.address.equals(token, true) && log.topics.size == 3 && log.topics[0].equals(TRANSFER_TOPIC, true)
    }
    return logs.fold(BigInteger.ZERO) { total, log ->
        val amount = log.data.takeIf(WORD::matches)?.drop(2)?.toBigIntegerOrNull(16) ?: throw unavailable()
        val received = if (log.topics[2].equals(wallet, true)) amount else BigInteger.ZERO
        val sent = if (log.topics[1].equals(wallet, true)) amount else BigInteger.ZERO
        total + received - sent
    }.max(BigInteger.ZERO)
}

private fun eventTopic(signature: String): String =
    "0x" + Keccak.Digest256().digest(signature.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }

private fun addressTopic(owner: String) = "0x" + owner.removePrefix("0x").padStart(64, '0')

private fun blocked(reason: String, report: SimulationReport? = null, measurement: SwapMeasurement? = null) =
    ContractEvaluation(ContractCheck(measurement, blockedReason = reason), report)

internal fun ContractAction.review(chainId: Long, check: ContractCheck, facts: StepReport): ContractReview {
    val deployment = swapDeployment(chainId)
    val request = quote?.request
    val decimals = request?.input(deployment)?.decimals ?: deployment.token(token).decimals
    val outDecimals = request?.output(deployment)?.decimals
    return ContractReview(
        operation, token, formatSwapUnits(amount, decimals), deployment.router,
        request?.tokenIn, request?.tokenOut,
        quote?.let { formatSwapUnits(it.quotedAmountOut, checkNotNull(outDecimals)) },
        quote?.let { formatSwapUnits(it.minimumAmountOut, checkNotNull(outDecimals)) },
        check.measurement?.let { formatSwapUnits(it.amountOut, checkNotNull(outDecimals)) },
        check.measurement?.slippagePercent,
        request?.let { BigDecimal.valueOf(it.slippageBps.toLong(), 2).stripTrailingZeros().toPlainString() },
        check.measurement?.priceQuote ?: false, check.revertReason, facts.maxGasCost,
    )
}
