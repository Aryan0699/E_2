package com.ethereumagent.eval.compat

import com.ethereumagent.eval.evidence.ToolCallEvidence
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Project the Android resolver's token lookup onto the web interface. Keep the recorded call intact. */
object WebToolEvidence {
    fun toolCall(call: ToolCallEvidence): ToolCallEvidence {
        if (call.name != "resolve") return call
        val arguments = jsonObject(call.arguments) ?: return call
        val output = jsonObject(call.result)?.get("output") as? JsonObject
        val candidate = (arguments["placeholder"] as? JsonPrimitive)?.contentOrNull ?: return call
        val isRegistryLookup = (output?.get("resolver") as? JsonPrimitive)?.contentOrNull == "local_token_registry"
        val isUnresolvedTokenLookup = (output?.get("status") as? JsonPrimitive)?.contentOrNull == "UNRESOLVED" &&
            (arguments["tag"] as? JsonPrimitive)?.contentOrNull == "public_address" && candidate.uppercase() in Tokens.MAINNET
        if (!isRegistryLookup && !isUnresolvedTokenLookup) return call
        return call.copy(name = "lookup_token", arguments = JsonObject(mapOf("symbol" to JsonPrimitive(candidate))).toString())
    }

    /** Web's tool_calls scope observes outbound arguments. Network selectors carry no user values. */
    fun redactionArguments(call: ToolCallEvidence): String {
        val args = jsonObject(call.arguments) ?: return call.arguments
        return JsonObject(args - setOf("chainId", "chain_id")).toString()
    }

    private fun jsonObject(text: String?): JsonObject? =
        text?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
}
