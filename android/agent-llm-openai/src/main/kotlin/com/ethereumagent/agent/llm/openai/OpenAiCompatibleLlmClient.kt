package com.ethereumagent.agent.llm.openai

import com.ethereumagent.agent.core.*
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Settings for any server that speaks the OpenAI Chat Completions API with function tools
 * (OpenAI, Groq, OpenRouter, vLLM, Ollama's OpenAI endpoint, ...).
 */
data class LlmConfig(
    val baseUrl: String = DEFAULT_BASE_URL,
    val apiKey: String,
    val model: String,
    val temperature: Double? = null,
    val timeoutMs: Long = 90_000,
) {
    override fun toString() = "LlmConfig(baseUrl=$baseUrl, model=$model, temperature=$temperature, timeoutMs=$timeoutMs)" // never the key

    companion object { const val DEFAULT_BASE_URL = "https://api.openai.com/v1" }
}

/** [config] is read on every call, so settings edited at runtime apply to the next request. */
class OpenAiCompatibleLlmClient(
    private val http: OkHttpClient = OkHttpClient(),
    private val config: () -> LlmConfig,
) : LlmClient {

    override suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse {
        val cfg = config()
        if (cfg.apiKey.isBlank()) throw LlmException("LLM API key is not configured.")
        if (cfg.model.isBlank()) throw LlmException("LLM model is not configured.")
        val url = cfg.baseUrl.trimEnd('/') + "/chat/completions"
        val body = requestBody(cfg, messages, tools)
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${cfg.apiKey}")
            .post(body.toString().toRequestBody(JSON))
            .build()
        val client = http.newBuilder().callTimeout(cfg.timeoutMs, TimeUnit.MILLISECONDS).build()
        return completeRequest(client, request, body.takeIf { tools.isNotEmpty() })
    }

    private suspend fun completeRequest(client: OkHttpClient, request: Request, fallbackBody: JsonObject?): LlmResponse {
        client.newCall(request).await().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val code = response.code
                val error = providerError(body)
                val message = (error?.get("message") as? JsonPrimitive)?.contentOrNull?.take(300)
                if (fallbackBody != null && code == 400 &&
                    (error?.get("param") as? JsonPrimitive)?.contentOrNull == "reasoning_effort" &&
                    message?.contains("set reasoning_effort to 'none'", ignoreCase = true) == true
                ) {
                    val adjustedBody = JsonObject(fallbackBody + ("reasoning_effort" to JsonPrimitive("none")))
                    val adjustedRequest = request.newBuilder().post(adjustedBody.toString().toRequestBody(JSON)).build()
                    response.close()
                    return completeRequest(client, adjustedRequest, fallbackBody = null)
                }
                throw LlmException(
                    "LLM request failed with HTTP $code${message?.let { ": $it" } ?: ""}", code,
                    retryable = code == 408 || code == 409 || code == 429 || code >= 500 || (code == 400 && isMalformedToolCall(message, body)),
                    retryAfterMs = retryAfterMs(response.header("Retry-After"), message),
                )
            }
            return parseResponse(body)
        }
    }

    companion object {
        private val JSON = "application/json".toMediaType()

        internal fun requestBody(cfg: LlmConfig, messages: List<LlmMessage>, tools: List<LlmToolSpec>): JsonObject = buildJsonObject {
            put("model", cfg.model)
            cfg.temperature?.let { put("temperature", it) }
            put("messages", JsonArray(messages.map(::encodeMessage)))
            if (tools.isNotEmpty()) {
                put("tools", JsonArray(tools.map { tool ->
                    buildJsonObject {
                        put("type", "function")
                        put("function", buildJsonObject { put("name", tool.name); put("description", tool.description); put("parameters", tool.parameters) })
                    }
                }))
                put("tool_choice", "auto")
            }
        }

        private fun encodeMessage(message: LlmMessage): JsonObject = buildJsonObject {
            put("role", message.role)
            when (message.role) {
                AgentRoles.TOOL -> { put("tool_call_id", message.toolCallId.orEmpty()); put("content", message.content.orEmpty()) }
                AgentRoles.ASSISTANT -> {
                    put("content", message.content?.let(::JsonPrimitive) ?: JsonNull)
                    if (message.toolCalls.isNotEmpty()) put("tool_calls", JsonArray(message.toolCalls.map { call ->
                        buildJsonObject {
                            put("id", call.id); put("type", "function")
                            put("function", buildJsonObject { put("name", call.name); put("arguments", call.arguments) })
                        }
                    }))
                }
                else -> put("content", message.content.orEmpty())
            }
        }

        internal fun parseResponse(body: String): LlmResponse {
            val root = runCatching { Json.parseToJsonElement(body).jsonObject }.getOrNull()
                ?: throw LlmException("LLM returned a non-JSON response.", retryable = true)
            val choice = (root["choices"] as? JsonArray)?.firstOrNull()?.jsonObject
                ?: throw LlmException("LLM response has no choices.", retryable = true)
            val message = choice["message"]?.jsonObject ?: throw LlmException("LLM response has no message.", retryable = true)
            val calls = (message["tool_calls"] as? JsonArray).orEmpty().mapIndexed { index, element ->
                val call = element.jsonObject
                val function = call["function"]?.jsonObject ?: throw LlmException("LLM tool call has no function.")
                LlmToolCall(
                    id = call["id"]?.jsonPrimitive?.contentOrNull ?: "call_$index",
                    name = function["name"]?.jsonPrimitive?.contentOrNull ?: throw LlmException("LLM tool call has no name."),
                    arguments = when (val args = function["arguments"]) {
                        null, JsonNull -> "{}"
                        is JsonPrimitive -> args.content
                        else -> args.toString() // some servers send an object instead of a string
                    },
                )
            }
            val content = (message["content"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
            return LlmResponse(LlmMessage(AgentRoles.ASSISTANT, content, calls), choice["finish_reason"]?.jsonPrimitive?.contentOrNull)
        }

        private val MALFORMED_TOOL_CALL = Regex("tool_use_failed|tool call validation failed|failed to parse tool call arguments", RegexOption.IGNORE_CASE)

        /** The model (not our request) produced an invalid tool call; a fresh sample usually succeeds. */
        internal fun isMalformedToolCall(message: String?, body: String): Boolean =
            MALFORMED_TOOL_CALL.containsMatchIn(message.orEmpty()) || MALFORMED_TOOL_CALL.containsMatchIn(body.take(2_000))

        private val TRY_AGAIN = Regex("try again in (?:(\\d+)m)?([0-9.]+)(ms|s)", RegexOption.IGNORE_CASE)

        /** From the `Retry-After` header (seconds), or a "try again in 1m2.5s / 750ms" hint in the error text (Groq, OpenAI). */
        internal fun retryAfterMs(header: String?, message: String?): Long? {
            header?.trim()?.toDoubleOrNull()?.let { return (it * 1000).toLong() }
            val match = message?.let(TRY_AGAIN::find) ?: return null
            val minutes = match.groupValues[1].toLongOrNull() ?: 0
            val amount = match.groupValues[2].toDoubleOrNull() ?: return null
            return minutes * 60_000 + if (match.groupValues[3].lowercase() == "ms") amount.toLong() else (amount * 1000).toLong()
        }

        private fun providerError(body: String): JsonObject? = runCatching {
            Json.parseToJsonElement(body).jsonObject["error"] as? JsonObject
        }.getOrNull()
    }
}

private suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isCancelled) return
            val timeout = e is InterruptedIOException
            continuation.resumeWithException(LlmException(if (timeout) "LLM request timed out." else "LLM server could not be reached.", retryable = true, cause = e))
        }
        override fun onResponse(call: Call, response: Response) { continuation.resume(response) }
    })
}
