package com.ethereumagent.agent.testclient

import com.ethereumagent.agent.testclient.ui.TxStatus
import com.ethereumagent.tools.core.ContractOperation
import com.ethereumagent.tools.core.TicketStatus
import com.ethereumagent.tools.core.ExecutionStepStatus
import com.ethereumagent.tools.core.ExecutionStepRecord
import com.ethereumagent.tools.core.SimulationRecord
import com.ethereumagent.tools.storage.RoomToolStore
import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode

/** One transfer of a request, as stored (raw values: shown to the user, never to the LLM). */
data class HistoryStep(
    val index: Int,
    val to: String,
    val valueWei: BigInteger,
    val status: TxStatus,
    val txHash: String? = null,
    /** Wallet / execution error code, or the policy / simulation reason for a skipped step. */
    val code: String? = null,
    val gasWei: String? = null,
    val chainStatus: String? = null,
)

/**
 * One transfer request = one simulation the user acted on (a review ticket), or a simulation whose
 * every transfer was blocked by policy. Approved transfers are "Sent" (submitted with a hash), never "confirmed".
 */
data class TransferRequest(
    val id: String,
    val ticketId: String?,
    val sessionId: String,
    val promptId: String,
    val chainId: Long,
    val from: String,
    val createdAtMs: Long,
    val updatedAtMs: Long,
    val steps: List<HistoryStep>,
    val blockNumber: String?,
    val balanceBefore: String?,
    val balanceAfter: String?,
    val gasWei: String?,
    val policyRevision: Long?,
    val contractLabel: String? = null,
    val slippageDetail: String? = null,
) {
    val sentWei: BigInteger get() = steps.filter { it.status == TxStatus.SENT }.sumOf { it.valueWei }
    val requestedWei: BigInteger get() = steps.sumOf { it.valueWei }
    val notExecutedWei: BigInteger get() = steps.filter { it.status.notExecuted }.sumOf { it.valueWei }

    val status: TxStatus get() {
        val all = steps.map { it.status }.toSet()
        return when {
            TxStatus.AWAITING in all -> TxStatus.AWAITING
            all.size == 1 -> all.first()
            TxStatus.SENT in all -> TxStatus.PARTIAL
            TxStatus.UNCONFIRMED in all -> TxStatus.UNCONFIRMED
            else -> listOf(TxStatus.REJECTED, TxStatus.BLOCKED, TxStatus.FAILED, TxStatus.SIM_FAILED, TxStatus.CANCELLED).first { it in all }
        }
    }

    /** Filters on the Transactions tab match any step. */
    fun matches(filter: HistoryFilter): Boolean = when (filter) {
        HistoryFilter.All -> true
        HistoryFilter.Sent -> steps.any { it.status == TxStatus.SENT }
        HistoryFilter.Rejected -> steps.any { it.status == TxStatus.REJECTED || it.status == TxStatus.CANCELLED }
        HistoryFilter.Blocked -> steps.any { it.status == TxStatus.BLOCKED }
        HistoryFilter.Failed -> steps.any { it.status == TxStatus.FAILED || it.status == TxStatus.SIM_FAILED }
        HistoryFilter.Unconfirmed -> steps.any { it.status == TxStatus.UNCONFIRMED || it.status == TxStatus.AWAITING }
    }
}

enum class HistoryFilter(val label: String) { All("All"), Sent("Sent"), Rejected("Rejected"), Blocked("Blocked"), Failed("Failed"), Unconfirmed("Unconfirmed") }

/** Did not move funds and never will (dashed grey in graphs). Unconfirmed / awaiting are unknown, not "not executed". */
val TxStatus.notExecuted get() = this in setOf(TxStatus.REJECTED, TxStatus.FAILED, TxStatus.CANCELLED, TxStatus.BLOCKED, TxStatus.SIM_FAILED)

private fun stepStatus(status: String): TxStatus = when (status) {
    ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED -> TxStatus.SENT
    ExecutionStepStatus.REVERTED -> TxStatus.FAILED
    ExecutionStepStatus.PENDING -> TxStatus.AWAITING
    ExecutionStepStatus.UNCONFIRMED -> TxStatus.UNCONFIRMED
    ExecutionStepStatus.REJECTED -> TxStatus.REJECTED
    ExecutionStepStatus.CANCELLED -> TxStatus.CANCELLED
    ExecutionStepStatus.POLICY_VIOLATED -> TxStatus.BLOCKED
    ExecutionStepStatus.SIMULATION_FAILED -> TxStatus.SIM_FAILED
    else -> TxStatus.FAILED
}

/** Reads the user's transfer requests across all chats from the tool database (read-only). */
class TransactionHistory(private val store: RoomToolStore) {
    suspend fun load(): List<TransferRequest> {
        val executed = store.recentExecutionSteps(LOCAL_USER, 0).groupBy { it.simulationId }
        val seenProposals = mutableSetOf<String>()
        return store.simulations(LOCAL_USER).mapNotNull { sim ->
            val rows = executed[sim.simulationId]
            val allBlocked = !sim.passed && sim.stepDecisions.isNotEmpty() &&
                sim.stepDecisions.all { it.status == ExecutionStepStatus.POLICY_VIOLATED }
            when {
                rows != null -> request(sim, rows)
                sim.contractCheck != null && sim.ticketStatus == TicketStatus.ACTIVE &&
                    (sim.ticketExpiresAtMs ?: 0) > System.currentTimeMillis() -> {
                    val proposal = store.proposal(LOCAL_USER, sim.sessionId, sim.proposalId)
                    if (proposal?.steps?.singleOrNull()?.contract?.operation == ContractOperation.SWAP) request(sim, emptyList()) else null
                }
                // A fully blocked plan never reaches review; keep the newest attempt per plan.
                allBlocked && seenProposals.add(sim.proposalId) -> request(sim, emptyList())
                else -> null
            }
        }.sortedByDescending { it.createdAtMs }
    }

    private suspend fun request(sim: SimulationRecord, rows: List<ExecutionStepRecord>): TransferRequest? {
        val proposal = store.proposal(LOCAL_USER, sim.sessionId, sim.proposalId)
        val action = proposal?.steps?.singleOrNull()?.contract
        val gas = sim.report?.steps.orEmpty()
        val executedSteps = rows.sortedBy { it.stepIndex }.mapIndexed { k, row ->
            HistoryStep(row.stepIndex, row.to, row.value.toBigIntegerOrNull() ?: BigInteger.ZERO, stepStatus(row.status), row.txHash, row.errorCode, gas.getOrNull(k)?.estimatedGasCost, row.status)
        }
        val skipped = sim.stepDecisions.filterNot { it.retained }.mapNotNull { decision ->
            val step = proposal?.steps?.firstOrNull { it.stepIndex == decision.stepIndex } ?: return@mapNotNull null
            HistoryStep(step.stepIndex, step.to, step.value.toBigIntegerOrNull() ?: BigInteger.ZERO, stepStatus(decision.status), code = decision.reasonCode)
        }
        val steps = (executedSteps + skipped).sortedBy { it.index }.ifEmpty {
            proposal?.steps.orEmpty().map { HistoryStep(it.stepIndex, it.to, it.value.toBigInteger(), TxStatus.READY) }
        }
        if (steps.isEmpty()) return null
        val contractLabel = when (action?.operation) {
            ContractOperation.SWAP -> action.quote?.request?.let { "${it.tokenIn} → ${it.tokenOut}" }
            ContractOperation.APPROVAL -> "${action.token} approval"
            ContractOperation.REVOCATION -> "${action.token} revocation"
            null -> null
        }
        val slippageDetail = sim.contractCheck?.measurement?.let { measure ->
            action?.quote?.request?.let { "${measure.slippagePercent}% · limit ${BigDecimal.valueOf(it.slippageBps.toLong(), 2).stripTrailingZeros().toPlainString()}%" }
        }
        return TransferRequest(
            id = sim.ticketId ?: sim.simulationId, ticketId = sim.ticketId, sessionId = sim.sessionId, promptId = sim.promptId,
            chainId = sim.chainId, from = sim.account, createdAtMs = sim.createdAtMs,
            updatedAtMs = rows.maxOfOrNull { it.updatedAtMs } ?: sim.createdAtMs, steps = steps,
            blockNumber = sim.blockNumber, balanceBefore = sim.report?.accountState?.native?.before,
            balanceAfter = sim.report?.accountState?.native?.after, gasWei = sim.report?.gas?.estimated,
            policyRevision = sim.policyRevision,
            contractLabel = contractLabel,
            slippageDetail = slippageDetail,
        )
    }
}

/**
 * Recipient colour index: the order in which each address first appears in the user's history,
 * so a recipient keeps the same colour in every list, graph and legend.
 */
fun recipientIndex(history: List<TransferRequest>): Map<String, Int> {
    val order = LinkedHashMap<String, Int>()
    for (request in history.sortedBy { it.createdAtMs }) for (step in request.steps) order.getOrPut(step.to.lowercase()) { order.size }
    return order
}

// ------------------------------------------------------------------ formatting

fun shortAddress(address: String): String = if (address.length > 12) "${address.take(6)}…${address.takeLast(4)}" else address

fun ethText(wei: BigInteger, decimals: Int = 4): String {
    val eth = BigDecimal(wei).movePointLeft(18)
    if (eth.signum() == 0) return "0"
    val scaled = eth.setScale(decimals, RoundingMode.HALF_UP).stripTrailingZeros()
    return if (scaled.signum() == 0) "<" + BigDecimal.ONE.movePointLeft(decimals).toPlainString() else scaled.toPlainString()
}

fun ethText(wei: String?, decimals: Int = 4): String = wei?.toBigIntegerOrNull()?.let { ethText(it, decimals) } ?: "—"

fun chainName(chainId: Long): String = when (chainId) { 1L -> "Mainnet"; SEPOLIA -> "Sepolia"; else -> "Chain $chainId" }

fun explorerTx(chainId: Long, hash: String) = (if (chainId == SEPOLIA) "https://sepolia.etherscan.io" else "https://etherscan.io") + "/tx/$hash"
fun explorerAddress(chainId: Long, address: String) = (if (chainId == SEPOLIA) "https://sepolia.etherscan.io" else "https://etherscan.io") + "/address/$address"

/** Plain-language reason for a step that was not sent. */
fun reasonText(code: String?): String = when (code) {
    "RECIPIENT_BLOCKED" -> "Recipient is on your blocked list"
    "TRANSACTION_LIMIT_EXCEEDED" -> "Over your per-transfer limit"
    "DAILY_SPENDING_LIMIT_EXCEEDED" -> "Over your daily limit"
    "GAS_LIMIT_EXCEEDED" -> "Gas estimate over your limit"
    "CONTRACT_CALL_DISABLED" -> "Swaps are disabled by wallet policy"
    "SLIPPAGE_LIMIT_EXCEEDED" -> "Simulated slippage is over your limit"
    "SLIPPAGE_UNVERIFIED" -> "Slippage could not be verified"
    "TRANSACTION_REVERTED", "execution_reverted" -> "Transaction reverted"
    "USER_REJECTED" -> "You rejected it in your wallet"
    "USER_CANCELLED" -> "Cancelled at review · not sent"
    "USER_STOPPED" -> "Stopped before your wallet was asked"
    "REVIEW_TIMEOUT" -> "Review expired · not sent"
    "not_enough_eth", "insufficient_funds", "INSUFFICIENT_FUNDS" -> "Not enough ETH"
    null -> "Not sent"
    else -> code.replace('_', ' ').lowercase().replaceFirstChar { it.uppercase() }
}
