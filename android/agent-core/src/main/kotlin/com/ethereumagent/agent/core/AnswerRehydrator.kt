package com.ethereumagent.agent.core

import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.CalculatorRepository
import com.ethereumagent.tools.core.ReferenceFormat
import com.ethereumagent.tools.core.ResolutionRepository
import com.ethereumagent.tools.core.ReferenceVault
import kotlinx.coroutines.CancellationException

/** Reads the raw value behind a tool reference, and issues references, using the tools' own stores. */
class ReferenceLookup(
    private val resolutions: ResolutionRepository,
    private val calculators: CalculatorRepository,
) {
    private val vault = ReferenceVault(resolutions)

    /** The chat's reference for [value] (reused if it already has one). */
    suspend fun referenceFor(context: ToolCallContext, value: String, tag: String, source: String): String =
        vault.referenceFor(context, value, tag, source)

    suspend fun valueOf(context: ToolCallContext, reference: String): String? = when {
        ReferenceFormat.RESOLVED.matches(reference) -> resolutions.value(context, reference)
        ReferenceFormat.CALC.matches(reference) -> calculators.get(context, reference)
        else -> null
    }
}

/**
 * Turns a model answer into display text for its owner: `<Resolved…>` and `calc_…` come from the
 * tool stores, `<Placeholder_…>` from the firewall vault. A tool reference that does not exist (the
 * model mis-copied it) is shown as [UNKNOWN_VALUE]: a wallet must never show a guessed value.
 * An unknown firewall placeholder is left as written (the daemon's vault may have been cleared).
 * The result is only ever shown to the user and stored in the chat table, never sent to the LLM.
 */
class AnswerRehydrator(
    private val references: ReferenceLookup,
    private val firewall: FirewallClient?,
    private val logger: AgentLogger = AgentLogger.NONE,
) {
    suspend fun rehydrate(text: String, context: ToolCallContext): String {
        var out = replace(text, ReferenceFormat.RESOLVED) { references.valueOf(context, it) ?: unknown(it) }
        out = replace(out, ReferenceFormat.CALC) { references.valueOf(context, it) ?: unknown(it) }
        out = replace(out, ReferenceFormat.FIREWALL_PLACEHOLDER) { reveal(it, context) }
        return out
    }

    private fun unknown(reference: String): String {
        logger.log(AgentLogger.Level.WARN, "answer contains unknown reference $reference", null)
        return UNKNOWN_VALUE
    }

    companion object { const val UNKNOWN_VALUE = "[unknown value]" }

    private suspend fun reveal(placeholder: String, context: ToolCallContext): String? {
        val client = firewall ?: return null
        return try {
            val response = client.reveal(RevealRequest("${context.turnId ?: "reveal"}:$placeholder", context.chatSessionId, placeholder))
            response.value?.takeIf { response.found && response.error == null }
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) {
            logger.log(AgentLogger.Level.WARN, "firewall reveal failed for a placeholder", error); null
        }
    }

    private suspend fun replace(input: String, regex: Regex, lookup: suspend (String) -> String?): String {
        val matches = regex.findAll(input).toList()
        if (matches.isEmpty()) return input
        val cache = mutableMapOf<String, String?>()
        val out = StringBuilder(); var last = 0
        for (match in matches) {
            val value = cache.getOrPut(match.value) { lookup(match.value) } ?: match.value
            out.append(input, last, match.range.first).append(value); last = match.range.last + 1
        }
        return out.append(input, last, input.length).toString()
    }
}
