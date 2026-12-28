package com.ethereumagent.tools.contract

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable

@Serializable
enum class ToolErrorCategory {
    invalid_input, not_found, upstream_error, rate_limited, timeout,
    unauthorized, forbidden, conflict, cancelled, internal,
}

@Serializable
data class ToolErrorDetail(val field: String? = null, val issue: String)

@Serializable
data class ToolErrorPayload(
    val code: String,
    val message: String,
    val category: ToolErrorCategory,
    val retryable: Boolean,
    val hint: String,
    val details: List<ToolErrorDetail> = emptyList(),
)

data class ToolErrorSpec(
    val category: ToolErrorCategory,
    val retryable: Boolean,
    val hint: String,
)

object ToolErrorCatalog {
    private val invalid = ToolErrorSpec(ToolErrorCategory.invalid_input, false, "Correct the arguments and try again.")
    private val internal = ToolErrorSpec(ToolErrorCategory.internal, false, "The tool is not available right now.")
    private val upstream = ToolErrorSpec(ToolErrorCategory.upstream_error, true, "Try again later.")
    private val notFound = ToolErrorSpec(ToolErrorCategory.not_found, false, "Check the identifier and try again.")

    val entries: Map<String, ToolErrorSpec> = buildMap {
        listOf("INVALID_INPUT", "INVALID_FUNCTION_SIGNATURE", "ENCODING_FAILED", "UNRESOLVED_PLACEHOLDER").forEach { put(it, invalid) }
        listOf("INTERNAL_ERROR", "REFERENCE_DATA_INVALID").forEach { put(it, internal) }
        listOf("UPSTREAM_ERROR", "REFERENCE_LOOKUP_FAILED", "RESULT_SAVE_FAILED", "RUN_NOT_SAVED", "EXCHANGE_RATE_UPSTREAM_FAILED").forEach { put(it, upstream) }
        listOf("REFERENCE_NOT_FOUND", "CONTRACT_NOT_VERIFIED", "FUNCTION_NOT_FOUND", "ASSET_NOT_FOUND", "RATE_UNAVAILABLE", "TICKET_NOT_FOUND", "SIMULATION_NOT_FOUND").forEach { put(it, notFound) }
        put("RATE_LIMITED", ToolErrorSpec(ToolErrorCategory.rate_limited, true, "Wait before trying again."))
        put("UPSTREAM_RATE_LIMITED", ToolErrorSpec(ToolErrorCategory.rate_limited, true, "Wait before trying again."))
        put("TIMEOUT", ToolErrorSpec(ToolErrorCategory.timeout, true, "Try again later."))
        put("CANCELLED", ToolErrorSpec(ToolErrorCategory.cancelled, false, "Start a new call if it is still needed."))
        // Transaction flow: build_txn → simulate_txn → execute_txn
        listOf("PROPOSAL_FULL", "CHAIN_MISMATCH", "UNSUPPORTED_CHAIN", "SIMULATION_INVALID").forEach { put(it, invalid) }
        put("NO_PROPOSAL", ToolErrorSpec(ToolErrorCategory.not_found, false, "Call build_txn for each transfer first."))
        put("WALLET_NOT_CONNECTED", ToolErrorSpec(ToolErrorCategory.unauthorized, false, "Ask the user to connect their wallet, then try again."))
        put("WRONG_CHAIN", ToolErrorSpec(ToolErrorCategory.conflict, false, "Ask the user to switch their wallet to the network of these transactions."))
        put("WRONG_ACCOUNT", ToolErrorSpec(ToolErrorCategory.conflict, false, "The connected wallet changed since the simulation; run simulate_txn again."))
        put("POLICY_UNAVAILABLE", internal)
        put("REVOCATION_BLOCKED", ToolErrorSpec(ToolErrorCategory.forbidden, false, "Check the wallet policy and simulation before retrying."))
        put("POLICY_NOT_CONFIGURED", ToolErrorSpec(ToolErrorCategory.forbidden, false,
            "If these are not the transfers the user just asked for (other network or recipients), call build_txn for the new request first. Otherwise tell the user that transfer rules are not available on this device."))
        listOf("TICKET_EXPIRED", "TICKET_STALE", "TICKET_CONSUMED").forEach {
            put(it, ToolErrorSpec(ToolErrorCategory.conflict, false, "Run simulate_txn again to get a fresh ticket."))
        }
        put("SIMULATION_UNAVAILABLE", ToolErrorSpec(ToolErrorCategory.upstream_error, true, "Try simulate_txn again later."))
    }

    fun spec(code: String): ToolErrorSpec = entries[code] ?: internal
}

class ToolException(
    val code: String,
    override val message: String,
    val details: List<ToolErrorDetail> = emptyList(),
    val publicHint: String? = null,
    cause: Throwable? = null,
) : Exception(message, cause) {
    fun payload(): ToolErrorPayload {
        val spec = ToolErrorCatalog.spec(code)
        return ToolErrorPayload(code, message, spec.category, spec.retryable, publicHint ?: spec.hint, details)
    }
}

fun Throwable.toSanitizedToolError(): ToolException = when (this) {
    is ToolException -> this
    is CancellationException -> ToolException("CANCELLED", "The call was cancelled.")
    else -> ToolException("INTERNAL_ERROR", "Internal tool failure.", cause = this)
}
