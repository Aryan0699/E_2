package com.ethereumagent.agent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

/**
 * The model's final answer for a turn: `{"status": "completed" | "waiting" | "failed", "text": "<markdown>"}`
 * (see the RESPONSE FORMAT section of [SystemPrompt]). [status] becomes the turn's [AgentTurnStatus];
 * [text] is what the user sees. The model cannot report BLOCKED (only the input firewall sets it) or
 * CANCELLED (only Stop does).
 *
 * An answer that is not this JSON (older prompts, a model that ignored the format) is kept as plain
 * text with status COMPLETED, exactly the behaviour before the status was reported; [structured]
 * is false so callers can tell.
 */
data class AgentAnswer(val status: AgentTurnStatus, val text: String, val structured: Boolean) {
    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }
        private val FENCE = Regex("^```[a-zA-Z]*\\s*|\\s*```$")
        private val MODEL_STATUSES = mapOf(
            "completed" to AgentTurnStatus.COMPLETED,
            "waiting" to AgentTurnStatus.WAITING,
            "failed" to AgentTurnStatus.FAILED,
        )

        fun parse(content: String?): AgentAnswer {
            val raw = content?.trim().orEmpty()
            val body = raw.replace(FENCE, "").trim()
            if (body.startsWith("{") && body.endsWith("}")) object_(body)?.let { return it }
            // Some models write the answer as prose and then the JSON object: use the trailing object.
            // The prose before it is dropped, so the user never sees the JSON.
            trailing(body)?.let { return it }
            return AgentAnswer(AgentTurnStatus.COMPLETED, raw, structured = false)
        }

        private fun object_(candidate: String): AgentAnswer? {
            val obj = runCatching { json.parseToJsonElement(candidate).jsonObject }.getOrNull() ?: return null
            val text = obj.string("text") ?: obj.string("message") ?: obj.string("response") ?: return null
            val status = obj.string("status")?.trim()?.lowercase()?.let { MODEL_STATUSES[it] }
            return AgentAnswer(status ?: AgentTurnStatus.COMPLETED, text.trim(), structured = status != null)
        }

        /** The last `{"status": …, "text": …}` object that ends the content, if any. */
        private fun trailing(body: String): AgentAnswer? {
            if (!body.endsWith("}")) return null
            val tail = body.substringAfterLast("```").trim().takeIf { it.endsWith("}") } ?: body
            var at = tail.lastIndexOf('{')
            while (at >= 0) {
                val candidate = tail.substring(at)
                if ("\"status\"" in candidate) object_(candidate)?.takeIf { it.structured }?.let { return it }
                at = tail.lastIndexOf('{', at - 1)
            }
            return null
        }

        private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    }
}
