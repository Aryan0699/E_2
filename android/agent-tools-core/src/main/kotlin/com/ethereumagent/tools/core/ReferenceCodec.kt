package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolErrorDetail
import com.ethereumagent.tools.contract.ToolException
import java.math.BigInteger
import kotlinx.serialization.json.*

/**
 * The tools' privacy boundary. Inputs may carry references, which are resolved to raw values
 * here. Outputs are redacted before they leave the tool, so callers (and the LLM behind them)
 * only ever see references for addresses, hashes, amounts and calldata.
 */
internal class ReferenceCodec(private val ports: ToolPorts) {
    private val vault = ReferenceVault(ports.resolutions, ports.ids)

    // ---------------------------------------------------------------- inputs

    /**
     * Returns [raw] with every `<Resolved…>` / `calc_…` reference replaced by its stored value.
     * A firewall placeholder is rejected: it must go through the `resolve` tool first.
     */
    suspend fun resolveString(context: ToolCallContext, raw: String, field: String): String {
        ReferenceFormat.FIREWALL_PLACEHOLDER.find(raw)?.let { throw unresolvedPlaceholder(it.value, field) }
        if (!ReferenceFormat.RESOLVED.containsMatchIn(raw) && !ReferenceFormat.CALC.containsMatchIn(raw)) return raw
        var out = replaceAll(raw, ReferenceFormat.RESOLVED) { ref ->
            ports.resolutions.value(context, ref) ?: throw referenceNotFound(field)
        }
        out = replaceAll(out, ReferenceFormat.CALC) { ref ->
            ports.calculators.get(context, ref) ?: throw referenceNotFound(field)
        }
        return out
    }

    /** Resolves every string inside [element] (objects and arrays are walked). */
    suspend fun resolveElement(context: ToolCallContext, element: JsonElement, field: String): JsonElement = when (element) {
        is JsonObject -> JsonObject(element.mapValues { (key, value) -> resolveElement(context, value, "$field.$key") })
        is JsonArray -> JsonArray(element.mapIndexed { index, value -> resolveElement(context, value, "$field.$index") })
        is JsonPrimitive -> if (element.isString) JsonPrimitive(resolveString(context, element.content, field)) else element
    }

    /** Returns a copy of [args] with the listed top-level fields resolved; other fields are untouched. */
    suspend fun resolveFields(context: ToolCallContext, args: JsonObject, fields: Set<String>): JsonObject =
        JsonObject(args.mapValues { (key, value) -> if (key in fields) resolveElement(context, value, key) else value })

    // ---------------------------------------------------------------- outputs

    /** Returns the reference for [value], reusing the session's existing one when the value is already known. */
    suspend fun redact(context: ToolCallContext, value: String, tag: String, tool: String): String =
        vault.referenceFor(context, value, tag, "tool_output:$tool")

    /** Redacts an amount; hex quantities are stored as decimal so `reference_calculator` can use them. */
    suspend fun redactAmount(context: ToolCallContext, value: String, tool: String): String {
        val normalized = when {
            ReferenceFormat.HEX_QUANTITY.matches(value) && value.length <= 66 -> BigInteger(value.drop(2), 16).toString()
            else -> value.replace(",", "")
        }
        return redact(context, normalized, ReferenceFormat.TAG_NUMBER, tool)
    }

    /** Replaces every address, hash or longer hex run embedded in free text. */
    suspend fun redactText(context: ToolCallContext, text: String, tool: String): String =
        replaceAll(text, ReferenceFormat.EMBEDDED_HEX) { redact(context, it, hexTag(it, null), tool) }

    /**
     * Generic JSON redaction for chain data:
     * - addresses and 32-byte hashes become references;
     * - amounts (values under [AMOUNT_KEYS], and every element of `decoded`) become number references;
     * - longer hex blobs (calldata, bytecode, bloom filters) become hex_data references;
     * - other strings are scanned for embedded hex runs; numbers and booleans outside amount keys stay visible.
     */
    suspend fun redactJson(context: ToolCallContext, element: JsonElement, tool: String, key: String? = null, amount: Boolean = false): JsonElement = when (element) {
        is JsonObject -> JsonObject(element.mapValues { (k, v) -> redactJson(context, v, tool, k, k in AMOUNT_KEYS) })
        is JsonArray -> JsonArray(element.map { redactJson(context, it, tool, key, amount) })
        JsonNull -> element
        is JsonPrimitive -> redactPrimitive(context, element, tool, key, amount)
    }

    private suspend fun redactPrimitive(context: ToolCallContext, value: JsonPrimitive, tool: String, key: String?, amount: Boolean): JsonElement {
        val content = value.content
        if (!value.isString) {
            return if (amount && value.booleanOrNull == null) JsonPrimitive(redactAmount(context, content, tool)) else value
        }
        if (ReferenceFormat.isReference(content)) return value
        if (ReferenceFormat.ADDRESS.matches(content)) return JsonPrimitive(redact(context, content, ReferenceFormat.TAG_PUBLIC_ADDRESS, tool))
        if (ReferenceFormat.HEX_QUANTITY.matches(content)) {
            if (content.length == 2) return value // "0x": empty data / no code
            if (amount && content.length <= 66) return JsonPrimitive(redactAmount(context, content, tool))
            if (content.length >= 66) return JsonPrimitive(redact(context, content, hexTag(content, key), tool))
            return value // short quantity outside an amount field: nonce, gas, block number
        }
        if (amount && ReferenceFormat.DECIMAL.matches(content)) return JsonPrimitive(redactAmount(context, content, tool))
        return JsonPrimitive(redactText(context, content, tool))
    }

    private fun hexTag(hex: String, key: String?): String = when {
        ReferenceFormat.ADDRESS.matches(hex) -> ReferenceFormat.TAG_PUBLIC_ADDRESS
        ReferenceFormat.HASH.matches(hex) && key in TX_HASH_KEYS -> ReferenceFormat.TAG_TRANSACTION_HASH
        else -> ReferenceFormat.TAG_HEX_DATA
    }

    // ---------------------------------------------------------------- helpers

    private suspend fun replaceAll(input: String, regex: Regex, transform: suspend (String) -> String): String {
        val matches = regex.findAll(input).toList()
        if (matches.isEmpty()) return input
        val out = StringBuilder(); var last = 0
        for (match in matches) {
            out.append(input, last, match.range.first).append(transform(match.value)); last = match.range.last + 1
        }
        return out.append(input, last, input.length).toString()
    }

    companion object {
        val AMOUNT_KEYS = setOf("value", "balance", "amount", "decoded", "raw")
        val TX_HASH_KEYS = setOf("hash", "transactionHash")

        fun unresolvedPlaceholder(placeholder: String, field: String): ToolException {
            val tag = ReferenceFormat.firewallCategory(placeholder)?.let(ReferenceFormat::tagForFirewallCategory)
            val call = if (tag != null) "resolve with placeholder=$placeholder and tag=$tag" else "resolve for $placeholder"
            return ToolException(
                "UNRESOLVED_PLACEHOLDER", "$placeholder must be resolved before it can be used.",
                listOf(ToolErrorDetail(field, "unresolved firewall placeholder")),
                publicHint = "Call $call, then pass the returned resolvedPlaceholder instead.",
            )
        }

        fun referenceNotFound(field: String) = ToolException(
            "REFERENCE_NOT_FOUND", "A reference was not found in this chat.", listOf(ToolErrorDetail(field, "unknown reference")),
        )
    }
}
