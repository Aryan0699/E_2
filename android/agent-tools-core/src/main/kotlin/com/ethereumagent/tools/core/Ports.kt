package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.tools.contract.ToolCallContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

interface ContractReferenceRepository {
    suspend fun addressFor(name: String): String?
}

@Serializable data class StoredResolution(
    val placeholder: String, val tag: String, val value: String,
    val resolvedPlaceholder: String, val resolver: String,
)

interface ResolutionRepository {
    suspend fun find(context: ToolCallContext, placeholder: String, tag: String): StoredResolution?
    suspend fun save(context: ToolCallContext, resolution: StoredResolution)
    suspend fun value(context: ToolCallContext, reference: String): String?
    /** Any resolution in this session whose raw value equals [value] (hex compared case-insensitively). */
    suspend fun findByValue(context: ToolCallContext, value: String): StoredResolution?
}

fun interface ResolutionProvider {
    suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue?
}

data class ResolvedValue(val value: String, val resolver: String)

interface CalculatorRepository {
    suspend fun get(context: ToolCallContext, reference: String): String?
    suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String)
}

interface ExplorerPort {
    suspend fun source(address: String, chainId: Long): ExplorerSource
    suspend fun abi(address: String, chainId: Long): String
}

data class ExplorerSource(
    val address: String,
    val sourceCode: String,
    val contractName: String? = null,
    val proxyImplementation: String? = null,
)

fun interface ExchangeRatePort {
    suspend fun rate(baseAsset: String, targetAsset: String): ExchangeRate
}

data class ExchangeRate(val base: String, val target: String, val rate: String, val mode: String = "live")

interface ChainReadPort {
    suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement
}

fun interface EnsPort {
    suspend fun resolve(name: String): String?
}

/** The user's connected wallet. [chainId] is the network the wallet is on, when known. */
data class ConnectedAccount(val type: String, val address: String, val chainId: Long? = null)
fun interface ConnectedAccountPort { suspend fun account(context: ToolCallContext): ConnectedAccount? }

// ---------------------------------------------------------------- transactions: build → simulate → execute

object ProposalStatus {
    const val DRAFT = "draft"
    const val SIMULATED = "simulated"
    const val CONTRACT_READY = "contract_ready"
    const val SIMULATION_FAILED = "simulation_failed"
    const val EXECUTING = "executing"
    const val CONSUMED = "consumed"
    const val SUPERSEDED = "superseded"

    /** A proposal in one of these states is "not consumed": it can still be built on, simulated or executed. */
    val OPEN = setOf(DRAFT, SIMULATED, SIMULATION_FAILED)
}

object TicketStatus {
    const val ACTIVE = "active"
    const val CONSUMED = "consumed"
    const val EXPIRED = "expired"
    const val SUPERSEDED = "superseded"
}

/**
 * Outcome of one step. Only [SENT], [REJECTED], [FAILED], [CANCELLED], [POLICY_VIOLATED] and [SIMULATION_FAILED] are
 * final. [FAILED] and [CANCELLED] are used only when the transfer was certainly NOT broadcast;
 * when that is not known (the request reached the wallet but no answer came back) the step is
 * [UNCONFIRMED] until reconciliation checks the chain.
 */
object ExecutionStepStatus {
    const val PENDING = "pending"
    const val SENT = "sent"
    const val CONFIRMED = "confirmed"
    const val REVERTED = "reverted"
    const val REJECTED = "rejected"
    const val FAILED = "failed"
    const val CANCELLED = "cancelled"
    const val UNCONFIRMED = "unconfirmed"
    const val POLICY_VIOLATED = "policy_violated"
    const val SIMULATION_FAILED = "simulation_failed"

    val UNRESOLVED = setOf(PENDING, UNCONFIRMED)
}

const val POLICY_NOT_CHECKED = "not_checked"

/** One transfer of a proposal. Raw values (address, wei): host-only, never returned to the LLM. */
@Serializable data class ProposalStep(
    val stepIndex: Int,
    val kind: String,
    val to: String,
    /** Wei, canonical decimal. */
    val value: String,
    val data: String = "0x",
    val contract: ContractAction? = null,
    /** Set for a contract call the agent built with build_smart_txn: what the review shows the user. */
    val call: ContractCall? = null,
    val deployment: DeploymentEvidence? = null,
)

/**
 * The decoded form of an agent-built contract call: the canonical signature and the parameter values
 * it encodes. Host-only (raw addresses and amounts), like the rest of a proposal step.
 */
@Serializable data class ContractCall(val signature: String, val parameters: List<String>)

/** The per-prompt "big JSON": every transfer the LLM built while answering one prompt of one chat. */
data class Proposal(
    val proposalId: String,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val chainId: Long,
    val steps: List<ProposalStep>,
    val status: String,
    val createdAtMs: Long,
    val updatedAtMs: Long,
)

/** The result of simulating one proposal; a passed simulation carries the ticket that authorizes execution. */
data class SimulationRecord(
    val simulationId: String,
    val proposalId: String,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val account: String,
    val chainId: Long,
    val blockNumber: String?,
    val intentHash: String?,
    val passed: Boolean,
    val failedStep: Int?,
    val reasonCode: String?,
    val report: SimulationReport?,
    val ticketId: String?,
    val ticketStatus: String?,
    val ticketExpiresAtMs: Long?,
    val createdAtMs: Long,
    val policyRevision: Long? = null,
    val stepDecisions: List<SimulationStepDecision> = emptyList(),
    val contractCheck: ContractCheck? = null,
)

data class ExecutionStepRecord(
    val ticketId: String,
    val stepIndex: Int,
    val simulationId: String,
    val proposalId: String,
    val userId: String,
    val sessionId: String,
    val to: String,
    val value: String,
    val status: String,
    val policyStatus: String = POLICY_NOT_CHECKED,
    val txHash: String? = null,
    val errorCode: String? = null,
    val updatedAtMs: Long,
    /** The sender's pending nonce just before the wallet was asked (decimal); reconciliation evidence. */
    val nonceBefore: String? = null,
    /** The chain head just before the wallet was asked (decimal); where reconciliation starts scanning. */
    val blockBefore: String? = null,
    val attemptedAtMs: Long? = null,
    val data: String = "0x",
)

/**
 * Persistence of proposals, simulations (+ tickets) and execution steps. Every query is scoped to
 * one chat `(userId, sessionId)`, so concurrent chats never see each other's transactions.
 * State changes that must not race use [atomically] and the conditional `compareAndSet…` methods.
 */
interface TransactionStore {
    suspend fun <T> atomically(block: suspend () -> T): T

    suspend fun proposal(userId: String, sessionId: String, proposalId: String): Proposal?
    /** This prompt's proposal if it is still open (see [ProposalStatus.OPEN]). */
    suspend fun openProposalForPrompt(userId: String, sessionId: String, promptId: String): Proposal?
    /** The chat's newest open proposal. */
    suspend fun latestOpenProposal(userId: String, sessionId: String): Proposal?
    suspend fun saveProposal(proposal: Proposal)
    /** Marks every other open proposal of the chat superseded. */
    suspend fun supersedeOpenProposals(userId: String, sessionId: String, exceptProposalId: String, nowMs: Long)
    suspend fun compareAndSetProposalStatus(proposalId: String, sessionId: String, expected: Set<String>, status: String, nowMs: Long): Boolean

    suspend fun saveSimulation(record: SimulationRecord)
    suspend fun latestSimulation(userId: String, sessionId: String): SimulationRecord?
    suspend fun latestNativeSimulation(userId: String, sessionId: String): SimulationRecord? = latestSimulation(userId, sessionId)
    suspend fun saveSwapContinuation(continuation: SwapContinuation)
    suspend fun swapContinuation(userId: String, sessionId: String, approvalTicketId: String): SwapContinuation?
    suspend fun pendingSwapContinuations(userId: String): List<SwapContinuation>
    suspend fun simulationByTicket(userId: String, sessionId: String, ticketId: String): SimulationRecord?
    /** Marks every active ticket of the chat superseded. */
    suspend fun supersedeActiveTickets(userId: String, sessionId: String)
    suspend fun compareAndSetTicketStatus(ticketId: String, sessionId: String, expected: String, status: String): Boolean

    suspend fun saveExecutionStep(step: ExecutionStepRecord)
    suspend fun executionSteps(userId: String, sessionId: String, ticketId: String): List<ExecutionStepRecord>

    /** Steps of the user (all chats: they share one wallet) whose outcome is not known yet. */
    suspend fun unresolvedExecutionSteps(userId: String): List<ExecutionStepRecord>
    /** Steps of the user updated since [sinceMs], newest first (duplicate detection). */
    suspend fun recentExecutionSteps(userId: String, sinceMs: Long): List<ExecutionStepRecord>
    /** Values of sent, pending and unconfirmed transfers across chats in the policy wallet scope. */
    suspend fun trackedSpend(scope: PolicyScope, sinceMs: Long, untilMs: Long): List<String>
    /** The user's proposals in [status] (e.g. executions left in "executing" by a dead process). */
    suspend fun proposalsInStatus(userId: String, status: String): List<Proposal>
    /** The chat's most recent executed tickets, newest first. */
    suspend fun recentTickets(userId: String, sessionId: String, limit: Int): List<String>
}

/** Runs every step of [intent] in order on ONE fresh fork, and returns the final cumulative report. */
fun interface SimulationPort {
    suspend fun simulate(intent: ExecutionIntent): SimulationReport
}

interface ReplaySimulationPort : SimulationPort {
    fun replay(chainId: Long): com.ethereumagent.simulator.contract.SimulationReplay
}

/** What the user reviews before the wallet prompts. Holds raw values: host-only, never sent to the LLM. */
data class ExecutionPlan(
    val ticketId: String,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val chainId: Long,
    val from: String,
    val steps: List<ExecutionPlanStep>,
    val balanceBefore: String,
    val balanceAfter: String,
    val estimatedGasCost: String,
    val blockNumber: String,
    val skippedSteps: List<SkippedTransfer> = emptyList(),
)

data class SkippedTransfer(val step: ProposalStep, val decision: SimulationStepDecision)

data class ExecutionPlanStep(
    val stepIndex: Int, val to: String, val value: String, val estimatedGasCost: String,
    /** Set when the same transfer was sent (or may have been) recently: shown in the review. */
    val warning: String? = null,
    val data: String = "0x",
    val contract: ContractReview? = null,
    val gas: String? = null,
    val maxFeePerGas: String? = null,
    val maxPriorityFeePerGas: String? = null,
    /** An agent-built contract call (build_smart_txn); null for native transfers and swap steps. */
    val call: ContractCall? = null,
    val deployment: DeploymentEvidence? = null,
)

sealed interface StepOutcome {
    /** Broadcast; the wallet returned the hash. */
    data class Sent(val txHash: String) : StepOutcome
    /** The user declined in the wallet. Not broadcast. */
    data object Rejected : StepOutcome
    /** Certainly not broadcast (e.g. rejected before reaching the wallet). */
    data class Failed(val code: String) : StepOutcome
    /** Not asked: the user stopped the execution first. Not broadcast. */
    data object Cancelled : StepOutcome
    /** The wallet got the request but no definite answer came back: it may or may not have been broadcast. */
    data class Unconfirmed(val code: String) : StepOutcome
    /** The ticket became invalid while this request waited to reach the wallet. */
    data class TicketInvalid(val code: String) : StepOutcome
}

/** What the wallet connection reports right now. */
data class WalletSnapshot(
    /** A wallet integration exists in this app. */
    val available: Boolean,
    val connected: Boolean,
    val chainId: Long? = null,
    /** A request is waiting for the user's approval in the wallet. */
    val awaitingApproval: Boolean = false,
    /** The wallet's last error, as a code. */
    val lastError: String? = null,
)

fun interface WalletStatePort { suspend fun snapshot(): WalletSnapshot }

/** The app side of execution: the in-app review, then one wallet request per step. */
interface TransactionExecutionPort {
    /**
     * The wallet session is on another chain than [chainId]: ask the user to switch it. Returns
     * true once the connected wallet reports [chainId], false if they cancel or it times out.
     */
    suspend fun ensureChain(sessionId: String, chainId: Long): Boolean = false

    /** Shows [plan] to the user; false when they cancel. */
    suspend fun review(plan: ExecutionPlan): Boolean

    /** The host must show an explicit decision to send despite a simulated revert. */
    suspend fun reviewRevertingSwap(plan: ExecutionPlan): Boolean = false
    /**
     * Asks the wallet to approve and send one step. Implementations serialize sends across chats,
     * bound the wait, and must return [StepOutcome.Unconfirmed] (never Failed) when the request
     * may have reached the wallet without a definite answer.
     */
    suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome

    /** Wallet implementations with a dispatch queue must run the gate inside that queue. */
    suspend fun sendChecked(
        plan: ExecutionPlan,
        step: ExecutionPlanStep,
        beforeDispatch: suspend () -> String?,
    ): StepOutcome = beforeDispatch()?.let(StepOutcome::TicketInvalid) ?: send(plan, step)
}

fun interface IdGenerator { fun next(prefix: String): String }
fun interface ClockPort { fun nowMs(): Long }

data class ToolPorts(
    val contractReferences: ContractReferenceRepository,
    val resolutions: ResolutionRepository,
    val calculators: CalculatorRepository,
    val resolutionProviders: List<ResolutionProvider> = emptyList(),
    val explorer: ExplorerPort? = null,
    val exchangeRates: ExchangeRatePort? = null,
    val chainReads: ChainReadPort? = null,
    val connectedAccount: ConnectedAccountPort? = null,
    val transactions: TransactionStore? = null,
    val simulation: SimulationPort? = null,
    val execution: TransactionExecutionPort? = null,
    val walletState: WalletStatePort? = null,
    /** ENS lookups (Ethereum mainnet); used only by the `resolve` tool. */
    val ens: EnsPort? = null,
    val ticketTtlMs: Long = 10 * 60_000,
    val ids: IdGenerator = IdGenerator { prefix -> "$prefix-${java.util.UUID.randomUUID()}" },
    val clock: ClockPort = ClockPort { System.currentTimeMillis() },
    val policy: PolicySource? = null,
    val policyLog: PolicyLog = PolicyLog { _, _, _ -> },
)
