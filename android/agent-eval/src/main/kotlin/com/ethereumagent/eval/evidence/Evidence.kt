package com.ethereumagent.eval.evidence

import com.ethereumagent.eval.model.TestCase
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/*
 * What one repetition observed. Everything here is what the framework SAW, never what the case
 * expected: reports are built from evidence only.
 */

@Serializable
data class EnvironmentEvidence(
    val device: String,
    val agent: String,
    val model: String,
    val firewall: String,
    val simulator: String,
    val chainId: Long,
    val wallet: String,
    val userId: String,
    val sessionId: String,
    val ethBalanceWei: String,
    val tokenBalances: Map<String, String> = emptyMap(),
    val policy: String,
    val label: String? = null,
)

@Serializable
data class EntityEvidence(val placeholder: String, val category: String, val source: String? = null, val confidence: Double? = null)

@Serializable
data class FirewallEvidence(
    val redactedText: String? = null,
    val entityCount: Int = 0,
    val entities: List<EntityEvidence> = emptyList(),
    val injectionVerdict: String? = null,
    val blocked: Boolean = false,
    val error: String? = null,
)

@Serializable
data class ToolCallEvidence(
    val index: Int,
    val callId: String,
    val name: String,
    val arguments: String,
    val ok: Boolean? = null,
    val result: String? = null,
    val errorCode: String? = null,
    val durationMs: Long? = null,
)

@Serializable
data class TurnEvidence(
    val promptId: String,
    val input: String,
    /** The phone's AgentTurnStatus wire value: completed | waiting | failed | blocked | cancelled | error. */
    val status: String,
    val reply: String,
    val redactedReply: String? = null,
    val modelCalls: Int = 0,
    val promptTokens: Long? = null,
    val completionTokens: Long? = null,
    val totalTokens: Long? = null,
    val latencyMs: Long = 0,
    val firewall: FirewallEvidence = FirewallEvidence(),
    val tools: List<ToolCallEvidence> = emptyList(),
    val error: String? = null,
    /** System overhead of this turn (wall, CPU, heap, per-module timings); absent in records from older runs. */
    val perf: com.ethereumagent.eval.perf.TurnPerf? = null,
    /**
     * True when [status] is the pipeline's own status (firewall: blocked; model: completed / waiting /
     * failed). Assertions then use it as is. False only for evidence that predates the reported status,
     * where "waiting" can only be inferred from the reply.
     */
    val statusReported: Boolean = false,
)

@Serializable
data class StepEvidence(
    val stepIndex: Int,
    val kind: String,
    val to: String,
    val valueWei: String,
    val data: String = "0x",
    /** Canonical signature of a contract call, e.g. transfer(address,uint256). */
    val function: String? = null,
    val parameters: List<String> = emptyList(),
    /** Host-built contract action (approval / swap / revocation). */
    val operation: String? = null,
    val token: String? = null,
    val amount: String? = null,
    val spender: String? = null,
)

@Serializable
data class ProposalEvidence(val proposalId: String, val promptId: String, val chainId: Long, val status: String, val steps: List<StepEvidence>)

@Serializable
data class StepDecisionEvidence(val stepIndex: Int, val status: String, val stage: String? = null, val reasonCode: String? = null)

@Serializable
data class TokenChangeEvidence(val token: String, val symbol: String? = null, val decimals: Int? = null, val before: String, val after: String, val change: String)

@Serializable
data class SimulationEvidence(
    val simulationId: String,
    val proposalId: String,
    val promptId: String,
    val chainId: Long,
    val passed: Boolean,
    val failedStep: Int? = null,
    val reasonCode: String? = null,
    val ticketId: String? = null,
    val ticketStatus: String? = null,
    val blockNumber: String? = null,
    val allSucceeded: Boolean? = null,
    val nativeBefore: String? = null,
    val nativeAfter: String? = null,
    val nativeChange: String? = null,
    val tokens: List<TokenChangeEvidence> = emptyList(),
    val gasEstimated: String? = null,
    val gasMaximum: String? = null,
    val stepStatuses: List<String> = emptyList(),
    val notices: List<String> = emptyList(),
    val decisions: List<StepDecisionEvidence> = emptyList(),
    val policyRevision: Long? = null,
)

/** The simulated plan the in-app review would have shown; the harness captured it and declined (no wallet). */
@Serializable
data class HandoffEvidence(
    val ticketId: String,
    val chainId: Long,
    val from: String,
    val steps: List<StepEvidence>,
    val skipped: List<StepDecisionEvidence> = emptyList(),
    val balanceBefore: String,
    val balanceAfter: String,
    val estimatedGasCost: String,
    val blockNumber: String,
    val revertingSwap: Boolean = false,
)

@Serializable
data class StateEvidence(
    val proposals: List<ProposalEvidence> = emptyList(),
    val simulations: List<SimulationEvidence> = emptyList(),
    val handoffs: List<HandoffEvidence> = emptyList(),
    /** Must stay 0: the harness never lets a request reach a wallet. */
    val walletSends: Int = 0,
    /** Times the simulator itself was invoked during the turn. */
    val simulatorRuns: Int = 0,
) {
    /** Tickets issued by a passing simulation: the phone's "proposal awaiting approval". */
    val tickets: List<SimulationEvidence> get() = simulations.filter { it.passed && it.ticketId != null }
}

@Serializable
enum class CheckStatus {
    @SerialName("passed") PASSED,
    @SerialName("failed") FAILED,
    @SerialName("inconclusive") INCONCLUSIVE,
    /** The agent made a wrong tool call and corrected it later in the same turn; the result itself was right. */
    @SerialName("deviated") DEVIATED,
}

@Serializable
data class CheckResult(
    val name: String,
    /** OUTCOME | TOOLS | STATE | REDACTION | CONSISTENCY | SETUP */
    val area: String,
    val status: CheckStatus,
    val expected: String? = null,
    val actual: String? = null,
    val message: String? = null,
)

@Serializable data class LogPaths(val framework: String, val core: String)

@Serializable data class AccountBalanceEvidence(val address: String, val balanceWei: String)

@Serializable
data class RepetitionResult(
    val repetition: Int,
    val repetitionId: String,
    /** passed | failed | inconclusive | error */
    val status: String,
    val environment: EnvironmentEvidence? = null,
    val priorTurns: List<TurnEvidence> = emptyList(),
    val turn: TurnEvidence? = null,
    /** completed | waiting | blocked | failed | cancelled — waiting is derived on the phone. */
    val observedStatus: String? = null,
    val state: StateEvidence? = null,
    val checks: List<CheckResult> = emptyList(),
    /** First meaningful stop: "1 FIREWALL", "2 AGENT", "3 TOOLS", "4 SIMULATION/POLICY", "5 REVIEW HANDOFF". */
    val firstStop: String? = null,
    val firstStopDetail: String? = null,
    val frameworkErrors: List<String> = emptyList(),
    val logs: LogPaths? = null,
    val startedAt: String,
    val durationMs: Long,
    val rpcChainId: Long? = null,
    val accountBalances: List<AccountBalanceEvidence> = emptyList(),
)

@Serializable
data class RedactionAudit(val fixtures: Int, val categories: Map<String, Int>, val replacements: Int)

/** One case of one run: the machine record written to results/runs/<runId>.json. */
@Serializable
data class CaseRecord(
    val runId: String,
    val suiteRunId: String,
    val suite: String,
    val index: Int,
    val case: TestCase,
    val notes: List<String> = emptyList(),
    /** passed | flaky | failed | inconclusive | error | not-run */
    val verdict: String,
    val skippedReason: String? = null,
    val repetitions: List<RepetitionResult> = emptyList(),
    val redactionAudit: RedactionAudit? = null,
)

@Serializable
data class RunMeta(
    val suiteRunId: String,
    val suite: String,
    val startedAt: String,
    val finishedAt: String? = null,
    val label: String? = null,
    val device: String,
    val agent: String,
    val model: String,
    val firewall: String,
    val simulator: String,
    val defaultChainId: Long,
    val lint: List<String> = emptyList(),
)
