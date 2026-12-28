package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import java.math.BigInteger
import kotlinx.serialization.json.*

/**
 * wallet_status: what the user's wallet did with this chat's transfers. For each step of the
 * latest (or given) execution: what the wallet answered (approved and sent, rejected by the user,
 * an error, no answer), and a live check of the sender's nonce on-chain, which shows whether
 * anything was broadcast. Unknown outcomes are reconciled first. Plus the wallet's live state.
 * Only codes and references reach the model.
 */
internal suspend fun ToolHandlers.walletStatus(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("ticketId"))
    val store = ports.transactions ?: throw ToolException("INTERNAL_ERROR", "Transaction storage is not configured.")
    val ticketId = args.optionalString("ticketId")?.trim()
        ?: store.recentTickets(context.userId, context.chatSessionId, 1).firstOrNull()
        ?: throw ToolException("TICKET_NOT_FOUND", "No transfer was executed in this chat yet.")
    val simulation = store.simulationByTicket(context.userId, context.chatSessionId, ticketId)
        ?: throw ToolException("TICKET_NOT_FOUND", "The ticket was not found in this chat.")
    reconciler.reconcile(context.userId)
    val continuation = store.swapContinuation(context.userId, context.chatSessionId, ticketId)?.let {
        val result = continueSwap(buildJsonObject { put("approvalTicketId", ticketId) }, context, quietRpc = true)
        (result as ToolOutput.Json).value
    }
    val steps = store.executionSteps(context.userId, context.chatSessionId, ticketId)
    val pendingNonce = runCatching {
        val hex = (ports.chainReads?.call(simulation.chainId, "eth_getTransactionCount", buildJsonArray { add(simulation.account); add("pending") }) as? JsonPrimitive)?.contentOrNull
        hex?.takeIf { it.startsWith("0x") }?.let { BigInteger(it.drop(2).ifEmpty { "0" }, 16) }
    }.getOrNull()
    val wallet = ports.walletState?.snapshot()
    return ToolOutput.Json(buildJsonObject {
        put("ticketId", ticketId)
        continuation?.let { put("swapContinuation", it) }
        put("wallet", buildJsonObject {
            put("connected", wallet?.connected ?: false)
            wallet?.chainId?.let { put("onTransactionNetwork", it == simulation.chainId) }
            put("waitingForApproval", wallet?.awaitingApproval ?: false)
            wallet?.lastError?.let { put("lastError", it) }
        })
        val answered = steps.map { step ->
            buildJsonObject {
                put("stepIndex", step.stepIndex)
                put("status", step.status)
                put("walletAnswer", walletAnswer(step))
                put("onChain", onChain(step, pendingNonce))
                step.txHash?.let { put("txHash", codec.redact(context, it, ReferenceFormat.TAG_TRANSACTION_HASH, "wallet_status")) }
            }
        }
        val skipped = simulation.stepDecisions.filterNot { it.retained }.map { decision ->
            buildJsonObject {
                put("stepIndex", decision.stepIndex)
                put("status", decision.status)
                put("walletAnswer", "never_asked")
                put("onChain", "not_broadcast")
                decision.stage?.let { put("stage", it) }
                decision.reasonCode?.let { put("reasonCode", it) }
            }
        }
        put("steps", JsonArray((answered + skipped).sortedBy { it.getValue("stepIndex").jsonPrimitive.int }))
    })
}

/** The wallet's answer to the request, in plain codes. */
fun walletAnswer(step: ExecutionStepRecord): String = when {
    step.status in setOf(ExecutionStepStatus.SENT, ExecutionStepStatus.CONFIRMED, ExecutionStepStatus.REVERTED) -> "approved_and_sent"
    step.status == ExecutionStepStatus.REJECTED -> "rejected_by_user"
    step.status == ExecutionStepStatus.CANCELLED -> if (step.errorCode == "REVIEW_TIMEOUT" || step.errorCode == "USER_CANCELLED") "never_asked_review_not_confirmed" else "never_asked"
    step.status == ExecutionStepStatus.PENDING -> "waiting_for_answer"
    step.errorCode == "NOT_BROADCAST" -> "no_answer_and_not_broadcast"
    step.errorCode == "WALLET_TIMEOUT" || step.errorCode == "REQUEST_EXPIRED" -> "no_answer"
    step.errorCode == "ABANDONED" -> "stopped_by_user_while_waiting"
    step.errorCode == "INTERRUPTED" -> "app_closed_while_waiting"
    step.errorCode?.startsWith("WALLET_") == true -> "wallet_error:" + step.errorCode.removePrefix("WALLET_").lowercase()
    else -> "error:" + (step.errorCode ?: "unknown").lowercase()
}

/** What the chain shows for the step, from the sender's pending nonce. */
private fun onChain(step: ExecutionStepRecord, pendingNonce: BigInteger?): String {
    when (step.status) {
        ExecutionStepStatus.CONFIRMED -> return "confirmed"
        ExecutionStepStatus.REVERTED -> return "reverted"
        ExecutionStepStatus.SENT -> return "broadcast"
    }
    val before = step.nonceBefore?.toBigIntegerOrNull()
    return when {
        pendingNonce == null || before == null -> "unknown"
        pendingNonce <= before -> "not_broadcast"
        else -> "a_transaction_was_broadcast_from_the_wallet_but_not_matched_to_this_step"
    }
}

/** One step's outcome in plain words, for the model's per-turn summary (no values, no hashes). */
fun ExecutionStepRecord.plainOutcome(): String = when (walletAnswer(this)) {
    "approved_and_sent" -> when (status) {
        ExecutionStepStatus.CONFIRMED -> "confirmed on-chain"
        ExecutionStepStatus.REVERTED -> "reverted on-chain"
        else -> "sent (approved in the wallet and broadcast)"
    }
    "rejected_by_user" -> "NOT sent: the user rejected it in the wallet"
    "no_answer_and_not_broadcast" -> "NOT sent: the wallet gave no answer and the chain shows nothing was broadcast"
    "never_asked", "never_asked_review_not_confirmed" -> "NOT sent: the wallet was never asked"
    "waiting_for_answer" -> "waiting for the user's approval in the wallet"
    else -> if (status == ExecutionStepStatus.FAILED) "NOT sent (${walletAnswer(this)})" else "UNKNOWN whether sent (${walletAnswer(this)}); check with wallet_status"
}
