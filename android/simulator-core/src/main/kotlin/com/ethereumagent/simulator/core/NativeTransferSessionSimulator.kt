package com.ethereumagent.simulator.core

import com.ethereumagent.simulator.contract.AccountStateReport
import com.ethereumagent.simulator.contract.BalanceChange
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.GasSummary
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.ReplayableSessionSimulator
import com.ethereumagent.simulator.contract.SimulationReplay
import com.ethereumagent.simulator.contract.SimulatedAccount
import com.ethereumagent.simulator.contract.SimulatedChain
import com.ethereumagent.simulator.contract.SimulationChecks
import com.ethereumagent.simulator.contract.SimulationOutcome
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.simulator.contract.SimulationSession
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.contract.SimulatorStage
import com.ethereumagent.simulator.contract.StepReport
import java.math.BigInteger
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.CancellationException

class NativeTransferSessionSimulator(
    private val chainStateProvider: ChainStateProvider,
    private val nativeEngine: NativeSessionEngine,
) : ReplayableSessionSimulator {
    override fun replay(config: SimulatorConfig): SimulationReplay {
        var original: ChainSnapshot? = null
        return SimulationReplay { intent ->
            open(intent, config) {
                val baseline = original
                if (baseline == null) {
                    chainStateProvider.fetchSnapshot(intent, config).also { original = it }
                } else {
                    val required = (intent.steps.map { it.to } + intent.account.address).map(String::lowercase).toSet()
                    if (baseline.accounts.map { it.address.lowercase() }.containsAll(required)) {
                        baseline
                    } else {
                        val provider = chainStateProvider as? PinnedChainStateProvider
                            ?: throw SimulatorException(SimulatorErrorCode.STATE_READ_FAILED, SimulatorStage.SNAPSHOT, false, "Pinned replay is unavailable")
                        val updated = provider.fetchPinnedSnapshot(intent, config, baseline)
                        if (updated.pinnedBlock != baseline.pinnedBlock) {
                            throw SimulatorException(SimulatorErrorCode.STATE_READ_FAILED, SimulatorStage.SNAPSHOT, false, "Pinned replay state changed")
                        }
                        baseline.copy(accounts = (baseline.accounts + updated.accounts).distinctBy { it.address.lowercase() })
                            .also { original = it }
                    }
                }
            }
        }
    }

    override suspend fun openSession(intent: ExecutionIntent, config: SimulatorConfig): SimulationSession =
        open(intent, config) { chainStateProvider.fetchSnapshot(intent, config) }

    private suspend fun open(
        intent: ExecutionIntent,
        config: SimulatorConfig,
        readSnapshot: suspend () -> ChainSnapshot,
    ): SimulationSession {
        IntentRules.validate(intent, config)
        return try {
            withTimeout(config.overallTimeoutMs) {
                val snapshot = readSnapshot()
                val engineSession = if (intent.steps.any { it.kind == "contract_call" }) {
                    val provider = chainStateProvider as? ForkChainStateProvider
                        ?: throw SimulatorException(SimulatorErrorCode.STATE_READ_FAILED, SimulatorStage.SNAPSHOT, false, "Contract fork is unavailable")
                    nativeEngine.openFork(snapshot, intent, provider.forkReader(config, snapshot.pinnedBlock))
                } else {
                    nativeEngine.open(snapshot, intent)
                }
                ActiveSession(intent, snapshot, engineSession)
            }
        } catch (error: SimulatorException) {
            SimulatorLogger.e(SimulatorLogger.TAG_SESSION, "DBG-SES-ERR1", "openSession FAILED — ${error.code}/${error.stage}")
            throw error
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            SimulatorLogger.e(SimulatorLogger.TAG_SESSION, "DBG-SES-ERR2", "openSession TIMEOUT after ${config.overallTimeoutMs} ms")
            throw SimulatorException(
                SimulatorErrorCode.STATE_READ_FAILED,
                SimulatorStage.SNAPSHOT,
                true,
                "Chain snapshot timed out",
            )
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            SimulatorLogger.e(SimulatorLogger.TAG_SESSION, "DBG-SES-ERR3", "openSession INTERNAL ERROR ${error.javaClass.simpleName}")
            throw SimulatorException(
                SimulatorErrorCode.INTERNAL_ERROR,
                SimulatorStage.NATIVE_OPEN,
                false,
                "Simulator session could not be opened",
                error,
            )
        }
    }
}

private class ActiveSession(
    private val intent: ExecutionIntent,
    private val snapshot: ChainSnapshot,
    private val engine: NativeEngineSession,
) : SimulationSession, SessionStateView {
    override val stepCount: Int = intent.steps.size
    override val pinnedBlock: PinnedBlock = snapshot.pinnedBlock

    private val mutex = Mutex()
    private val closed = AtomicBoolean(false)
    private val reports = mutableListOf<StepReport>()
    private val sessionId = "sim-${UUID.randomUUID()}"
    private val sessionStartedNs = System.nanoTime()
    private val initialSender = snapshot.accounts.first { it.address.equals(intent.account.address, ignoreCase = true) }
    private var currentSenderBalance = initialSender.balance
    private var nextStep = 1
    private var stopped = false
    override val senderBalanceBefore: String get() = initialSender.balance
    override val senderBalanceAfter: String get() = currentSenderBalance
    override val senderNonceBefore: String get() = initialSender.nonce
    override var senderNonceAfter: String = initialSender.nonce
        private set

    override suspend fun runStep(stepIndex: Int): SimulationReport {
        if (!mutex.tryLock()) throw invalidSession("Another step is already running")
        try {
            if (closed.get()) throw invalidSession("Session is closed")
            if (stopped) throw invalidSession("Session stopped after a failed step")
            if (stepIndex != nextStep) throw invalidSession("Steps must run once and in order")

            val facts = try {
                engine.runStep(stepIndex)
            } catch (error: SimulatorException) {
                stopped = true
                SimulatorLogger.e(SimulatorLogger.TAG_SESSION, "DBG-SES-ERR4", "native engine failed on step $stepIndex — ${error.code}")
                throw error
            } catch (error: CancellationException) {
                stopped = true
                throw error
            } catch (error: Exception) {
                stopped = true
                SimulatorLogger.e(SimulatorLogger.TAG_SESSION, "DBG-SES-ERR5", "native engine threw ${error.javaClass.simpleName} on step $stepIndex")
                throw SimulatorException(
                    SimulatorErrorCode.INTERNAL_ERROR,
                    SimulatorStage.EXECUTION,
                    false,
                    "Native execution failed",
                    error,
                )
            }
            val estimatedCost = BigInteger(facts.gasUsed) * BigInteger(facts.effectiveGasPrice)
            val maxCost = BigInteger(facts.gasLimit) * BigInteger(facts.maxFeePerGas)
            val reportStep = StepReport(
                index = facts.index,
                kind = intent.steps[stepIndex - 1].kind,
                status = facts.status,
                reasonCode = facts.reasonCode,
                gasUsed = facts.gasUsed,
                estimatedGasCost = estimatedCost.toString(),
                maxGasCost = if (facts.status == "success" || facts.reasonCode == "execution_reverted") maxCost.toString() else "0",
                gasLimit = facts.gasLimit.takeIf { intent.steps[stepIndex - 1].kind == "contract_call" },
                maxFeePerGas = facts.maxFeePerGas.takeIf { intent.steps[stepIndex - 1].kind == "contract_call" },
                maxPriorityFeePerGas = facts.maxPriorityFeePerGas,
                output = facts.output,
                logs = facts.logs,
            )
            reports += reportStep
            currentSenderBalance = facts.senderBalanceAfter
            senderNonceAfter = facts.senderNonceAfter
            nextStep++
            if (facts.status != "success") stopped = true
            val report = buildReport()
            return report
        } finally {
            mutex.unlock()
        }
    }

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            engine.close()
        }
    }

    private fun buildReport(): SimulationReport {
        val cutIntent = intent.copy(steps = intent.steps.take(reports.size))
        val failed = reports.firstOrNull { it.status != "success" }
        val estimated = reports.fold(BigInteger.ZERO) { sum, step -> sum + BigInteger(step.estimatedGasCost) }
        val maximum = reports.fold(BigInteger.ZERO) { sum, step -> sum + BigInteger(step.maxGasCost) }
        val before = BigInteger(initialSender.balance)
        val after = BigInteger(currentSenderBalance)
        val report = SimulationReport(
            simulationId = sessionId,
            requestId = intent.requestId,
            intentHash = IntentRules.hash(cutIntent),
            chain = SimulatedChain(
                chainId = snapshot.pinnedBlock.chainId,
                blockNumber = snapshot.pinnedBlock.number,
                baseFeePerGas = snapshot.pinnedBlock.baseFeePerGas,
                blockHash = snapshot.pinnedBlock.hash,
            ),
            account = SimulatedAccount(intent.account.type, intent.account.address),
            outcome = SimulationOutcome(failed == null, failed?.index),
            steps = reports.toList(),
            gas = GasSummary(estimated.toString(), maximum.toString()),
            accountState = AccountStateReport(
                native = BalanceChange(before.toString(), after.toString(), (after - before).toString()),
            ),
            notices = failed?.reasonCode?.let(::listOf) ?: emptyList(),
            checks = SimulationChecks(stateRestored = true, balanceChangesExplained = true),
            durationMs = (System.nanoTime() - sessionStartedNs) / 1_000_000,
        )
        return report
    }

    private fun invalidSession(message: String) = SimulatorException(
        SimulatorErrorCode.SESSION_INVALID,
        SimulatorStage.SESSION,
        false,
        message,
    )
}

/** Read-only diagnostics used by the standalone feasibility client. */
interface SessionStateView {
    val senderBalanceBefore: String
    val senderBalanceAfter: String
    val senderNonceBefore: String
    val senderNonceAfter: String
}
