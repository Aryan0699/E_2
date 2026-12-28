package com.ethereumagent.agent.core

import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.tools.contract.AgentToolRegistry
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolErrorPayload
import com.ethereumagent.tools.contract.ToolOutcome
import com.ethereumagent.tools.contract.ToolOutput
import com.ethereumagent.tools.core.ClockPort
import com.ethereumagent.tools.core.ConnectedAccountPort
import com.ethereumagent.tools.core.ReferenceFormat
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

/**
 * Single-agent tool-calling loop.
 *
 * User text → redaction → prompt injection check → LLM ⇄ tools → rehydrated answer.
 *
 * The LLM only ever receives the firewall's redacted text and tool outputs, which the tools
 * redact themselves. This class passes them through unchanged; it never reads raw values except
 * to rehydrate the final answer for the chat transcript.
 */
class AgentLoop(
    private val registry: AgentToolRegistry,
    private val firewall: FirewallClient,
    private val llm: LlmClient,
    private val memory: AgentMemoryStore,
    private val references: ReferenceLookup,
    private val config: AgentConfig = AgentConfig(),
    private val ids: AgentIds = AgentIds(),
    private val clock: ClockPort = ClockPort { System.currentTimeMillis() },
    private val logger: AgentLogger = AgentLogger.NONE,
    /** The user's connected wallet; the model is told about it (as a reference) on every turn. */
    private val wallet: ConnectedAccountPort? = null,
    /** Per-turn status of this chat's recent executions (statuses only), or null when there are none. */
    private val executions: ExecutionSummaryProvider? = null,
    private val promptInjectionClassifier: PromptInjectionClassifier,
    private val reviewPromptInjection: suspend (PromptInjectionReview) -> Boolean = { false },
) {
    private val assembler = ContextAssembler(config)
    private val rehydrator = AnswerRehydrator(references, firewall, logger)
    private val sessionLocks = ConcurrentHashMap<String, Mutex>()
    private val toolSpecs by lazy {
        registry.descriptors(config.allowedTools).map { LlmToolSpec(it.name, it.description, it.inputSchema) }
    }
    private val systemPrompt by lazy { SystemPrompt.build(toolSpecs.map { it.name }, config.defaultChainId) }

    fun newSessionId(): String = ids.newSessionId()

    /** Runs one prompt. Turns of the same session are serialized; different sessions run concurrently. */
    suspend fun send(
        userId: String,
        sessionId: String,
        text: String,
        walletAddress: String? = null,
        onEvent: (AgentEvent) -> Unit = {},
    ): AgentTurnResult = sessionLocks.computeIfAbsent(sessionId) { Mutex() }.withLock {
        Turn(userId, sessionId, ids.newPromptId(), walletAddress, onEvent).run(text)
    }

    suspend fun history(userId: String, sessionId: String, limit: Int = 200): List<ChatMessage> = memory.chatHistory(userId, sessionId, limit)
    suspend fun sessions(userId: String, limit: Int = 50): List<ChatSessionSummary> = memory.sessions(userId, limit)
    suspend fun deleteSession(userId: String, sessionId: String) = memory.deleteSession(userId, sessionId)

    /** The redacted exchange of one prompt, exactly as the LLM saw it. */
    suspend fun trace(userId: String, sessionId: String, promptId: String): List<ContextMessage> = memory.promptContext(userId, sessionId, promptId)

    suspend fun executionTrace(userId: String, sessionId: String, promptId: String): List<ContextMessage> =
        memory.executionTrace(userId, sessionId, promptId)

    private inner class Turn(
        val userId: String,
        val sessionId: String,
        val promptId: String,
        walletAddress: String?,
        val emit: (AgentEvent) -> Unit,
    ) {
        val toolContext = ToolCallContext(userId, sessionId, walletAddress, turnId = promptId)
        var seq = 0
        /** The injection check found instructions hidden in a disguised form; the model is warned. */
        var suspicious = false

        suspend fun run(text: String): AgentTurnResult {
            val redactedText = try {
                val redacted = screen(text)
                val redactionEvent = AgentEvent.FirewallChecked(promptId, redacted?.first, redacted?.second ?: 0)
                recordFirewall(-2, AgentRoles.FIREWALL_REDACTION, redactionEvent.traceDetail)
                emit(redactionEvent)
                if (redacted == null) return blocked(text, FIREWALL_UNAVAILABLE)

                val verdict = checkPromptInjection(redacted.first)
                suspicious = verdict == PromptInjectionVerdict.SUSPICIOUS
                if (verdict == PromptInjectionVerdict.HIGH_RISK || verdict == PromptInjectionVerdict.UNAVAILABLE) {
                    val allowed = reviewPromptInjection(PromptInjectionReview(sessionId, promptId, verdict))
                    currentCoroutineContext().ensureActive()
                    if (!allowed) return blocked(text, PROMPT_NOT_SENT)
                }
                redacted.first
            } catch (error: CancellationException) {
                withContext(NonCancellable) {
                    // Keep a transcript entry so any checks recorded before Stop can still be opened.
                    if (memory.executionTrace(userId, sessionId, promptId).isNotEmpty()) {
                        chat(AgentRoles.USER, text, null, null)
                        finish(AgentTurnStatus.CANCELLED, CANCELLED, modelAnswer = null)
                    }
                }
                throw error
            }
            // History is read before this prompt is written, so it holds earlier prompts only.
            val history = assembler.assemble(memory.recentContext(userId, sessionId, config.maxContextPrompts))
            chat(AgentRoles.USER, text, redactedText, null)
            val userMessage = LlmMessage(AgentRoles.USER, redactedText)
            record(userMessage)
            // One leading system message: some models (gpt-oss via its "harmony" template) give little
            // weight to system messages placed later in the conversation.
            val turnContext = listOfNotNull(walletContext(), executionContext(), SystemPrompt.SUSPICIOUS_INPUT.takeIf { suspicious })
            val messages = mutableListOf(LlmMessage(AgentRoles.SYSTEM, (listOf(systemPrompt) + turnContext).joinToString("\n\n")))
                .apply { addAll(history); add(userMessage) }
            return try {
                loop(messages)
            } catch (error: CancellationException) {
                withContext(NonCancellable) { chat(AgentRoles.ASSISTANT, CANCELLED, CANCELLED, AgentTurnStatus.CANCELLED) }
                emit(AgentEvent.Finished(promptId, AgentTurnStatus.CANCELLED))
                throw error
            } catch (error: LlmException) {
                logger.log(AgentLogger.Level.ERROR, "llm failed prompt=$promptId http=${error.httpCode}", null)
                // If tools already acted, say what happened instead of a bare error.
                val summary = toolSummary(messages)
                val reason = modelFailure(error)
                if (summary == null) finish(AgentTurnStatus.FAILED, reason, modelAnswer = null)
                else finish(AgentTurnStatus.FAILED, "$reason\n\n$summary", modelAnswer = null, rehydrate = true)
            }
        }

        private suspend fun blocked(text: String, reason: String): AgentTurnResult = withContext(NonCancellable) {
            chat(AgentRoles.USER, text, null, null)
            finish(AgentTurnStatus.BLOCKED, reason, modelAnswer = null)
        }

        private suspend fun checkPromptInjection(text: String): PromptInjectionVerdict {
            val verdict = try {
                promptInjectionClassifier.verdict(text)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                logger.log(AgentLogger.Level.WARN, "prompt injection check unavailable for $promptId (${error.javaClass.simpleName})", null)
                PromptInjectionVerdict.UNAVAILABLE
            }
            currentCoroutineContext().ensureActive()
            recordFirewall(-1, AgentRoles.FIREWALL_INJECTION, verdict.name)
            emit(AgentEvent.PromptInjectionChecked(promptId, verdict))
            return verdict
        }

        private suspend fun recordFirewall(sequence: Int, role: String, detail: String) = memory.appendContext(listOf(
            ContextMessage(userId = userId, sessionId = sessionId, promptId = promptId, seq = sequence,
                role = role, content = detail, createdAtMs = clock.nowMs()),
        ))

        private suspend fun loop(messages: MutableList<LlmMessage>): AgentTurnResult {
            var toolCalls = 0
            for (iteration in 1..config.maxIterations) {
                emit(AgentEvent.ModelCall(promptId, iteration))
                val reply = complete(messages).message.copy(role = AgentRoles.ASSISTANT)
                record(reply); messages += reply
                if (reply.toolCalls.isEmpty()) {
                    // The model reports how the turn ended ({"status","text"}); the user sees only the text.
                    val answer = answer(reply.content)
                    return if (answer.text.isEmpty()) finish(AgentTurnStatus.FAILED, EMPTY_ANSWER, modelAnswer = null)
                    else finish(answer.status, answer.text, modelAnswer = answer.text)
                }
                // Every tool call must get a result message, even when it is refused.
                for (call in reply.toolCalls) {
                    val result = if (++toolCalls > config.maxToolCallsPerPrompt) {
                        toolError("TOOL_CALL_LIMIT", "Too many tool calls for one request.", "Answer with what you have.")
                    } else invokeTool(call)
                    val message = LlmMessage(AgentRoles.TOOL, result, toolCallId = call.id, name = call.name)
                    record(message); messages += message
                }
            }
            // Out of rounds: one last call with no tools, so the user still learns what was done
            // (e.g. which transfers were sent) instead of a bare error.
            logger.log(AgentLogger.Level.WARN, "step limit reached prompt=$promptId; asking for a final answer", null)
            emit(AgentEvent.ModelCall(promptId, config.maxIterations + 1))
            val final = complete(messages + LlmMessage(AgentRoles.SYSTEM, STEP_LIMIT_INSTRUCTION), tools = emptyList()).message
            val answer = answer(final.content)
            if (final.toolCalls.isNotEmpty() || answer.text.isEmpty()) return finish(AgentTurnStatus.FAILED, STEP_LIMIT, modelAnswer = null)
            record(LlmMessage(AgentRoles.ASSISTANT, final.content?.trim().orEmpty()))
            return finish(answer.status, answer.text, modelAnswer = answer.text)
        }

        private fun answer(content: String?): AgentAnswer = AgentAnswer.parse(content).also {
            if (!it.structured && it.text.isNotEmpty()) logger.log(AgentLogger.Level.WARN, "answer without a status prompt=$promptId; treated as completed", null)
        }

        private suspend fun invokeTool(call: LlmToolCall): String {
            emit(AgentEvent.ToolStarted(promptId, call.id, call.name, call.arguments))
            val result = when {
                call.name !in config.allowedTools ->
                    toolError("TOOL_NOT_ALLOWED", "This tool is not available.", "Use one of the listed tools.")
                else -> when (val args = parseArguments(call.arguments)) {
                    null -> toolError("INVALID_ARGUMENTS", "Tool arguments must be a JSON object.", "Send the arguments as a JSON object.")
                    else -> encode(registry.invoke(call.name, args, toolContext))
                }
            }.let { if (it.length > config.maxToolResultChars) it.take(config.maxToolResultChars) + TRUNCATED else it }
            emit(AgentEvent.ToolFinished(promptId, call.id, call.name, result.startsWith(OK_PREFIX), result))
            logger.log(AgentLogger.Level.DEBUG, "tool ${call.name} prompt=$promptId ok=${result.startsWith(OK_PREFIX)}", null)
            return result
        }

        private suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec> = toolSpecs): LlmResponse {
            var attempt = 0
            while (true) {
                try {
                    return llm.complete(messages.toList(), tools)
                } catch (error: LlmException) {
                    if (!error.retryable || attempt >= config.llmRetries) throw error
                    val wait = error.retryAfterMs?.let { it + 250 } ?: (config.llmRetryDelayMs * (attempt + 1))
                    if (wait > config.maxLlmRetryWaitMs) throw error
                    attempt++
                    logger.log(AgentLogger.Level.WARN, "llm retry $attempt in ${wait}ms prompt=$promptId http=${error.httpCode}", null)
                    delay(wait)
                }
            }
        }

        /** The wallet line for this turn; the address only ever appears as a reference. Not stored in context. */
        private suspend fun walletContext(): String {
            val account = try { wallet?.account(toolContext) } catch (error: CancellationException) { throw error }
                catch (error: Exception) { logger.log(AgentLogger.Level.WARN, "wallet state unavailable", error); null }
            val reference = account?.let { references.referenceFor(toolContext, it.address, ReferenceFormat.TAG_PUBLIC_ADDRESS, "connected_wallet") }
            return SystemPrompt.wallet(reference)
        }

        private suspend fun executionContext(): String? = try { executions?.summary(toolContext) }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) { logger.log(AgentLogger.Level.WARN, "execution summary unavailable", error); null }

        /** Runs the input firewall; null means "fail closed" (no LLM call). */
        private suspend fun screen(text: String): Pair<String, Int>? = try {
            val response = firewall.process(FirewallRequest(promptId, sessionId, text))
            when {
                response.error != null -> { logger.log(AgentLogger.Level.WARN, "firewall error ${response.error?.code}", null); null }
                response.processedText == null -> null
                else -> response.processedText!! to response.entities.size
            }
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) { logger.log(AgentLogger.Level.ERROR, "firewall unavailable", error); null }

        private suspend fun record(message: LlmMessage) = memory.appendContext(listOf(
            ContextMessage(
                userId = userId, sessionId = sessionId, promptId = promptId, seq = seq++, role = message.role,
                content = message.content, toolCalls = message.toolCalls, toolCallId = message.toolCallId,
                toolName = message.name, createdAtMs = clock.nowMs(),
            ),
        ))

        private suspend fun chat(role: String, content: String, redacted: String?, status: AgentTurnStatus?) {
            memory.appendChat(ChatMessage(0, userId, sessionId, promptId, role, content, redacted, status, clock.nowMs()))
        }

        /** [modelAnswer] is the model's own text (rehydrated for display); otherwise [text] is a fixed app message. */
        private suspend fun finish(status: AgentTurnStatus, text: String, modelAnswer: String?, rehydrate: Boolean = false): AgentTurnResult {
            val display = when {
                modelAnswer != null -> rehydrator.rehydrate(modelAnswer, toolContext)
                rehydrate -> rehydrator.rehydrate(text, toolContext)
                else -> text
            }
            chat(AgentRoles.ASSISTANT, display, modelAnswer ?: text, status)
            emit(AgentEvent.Finished(promptId, status))
            return AgentTurnResult(promptId, status, display, modelAnswer)
        }
    }

    companion object {
        private const val PROMPT_NOT_SENT = "Message stopped before it was sent."
        /**
         * Tells the user why the model could not answer and what to do, from the HTTP status and the
         * provider's error text. Never includes the request, the key or raw provider output.
         */
        internal fun modelFailure(error: LlmException): String {
            val text = error.message.orEmpty().lowercase()
            val wait = error.retryAfterMs?.let { ms -> if (ms >= 60_000) "about ${(ms + 59_999) / 60_000} min" else "about ${(ms + 999) / 1000} s" }
            val reason = when {
                error.httpCode == 429 && ("per day" in text || "tpd" in text || "rpd" in text) ->
                    "The model provider's daily limit for this API key is used up${wait?.let { "; it frees up in $it" } ?: ""}. Try later, or use another key or model in Settings."
                error.httpCode == 429 -> "The model provider is rate-limiting this API key${wait?.let { "; try again in $it" } ?: ""}."
                error.httpCode == 401 || error.httpCode == 403 || "api key" in text && "not configured" in text ->
                    "The LLM API key was rejected or is missing. Check it in Settings."
                error.httpCode == 404 || "model" in text && ("not found" in text || "does not exist" in text) || "model is not configured" in text ->
                    "The configured model was not found at this provider. Check the model name and base URL in Settings."
                error.httpCode == 400 && ("tool call validation" in text || "tool_use_failed" in text || "failed to parse tool call" in text) ->
                    "The model made an invalid tool call several times in a row. Please try again, perhaps rephrasing."
                error.httpCode == 400 && ("context" in text || "too long" in text || "maximum" in text) ->
                    "This request is too long for the model. Try a shorter message or start a new chat."
                error.httpCode == 400 -> "The model provider rejected the request (HTTP 400). Try rephrasing; if it keeps happening, check the model in Settings."
                error.httpCode != null && error.httpCode >= 500 -> "The model provider is having problems (HTTP ${error.httpCode}). Try again shortly."
                "timed out" in text -> "The model provider did not answer in time. Check your connection and try again."
                "could not be reached" in text -> "The model provider could not be reached. Check your internet connection and the base URL in Settings."
                else -> "The language model could not answer (${error.httpCode?.let { "HTTP $it" } ?: "no response"}). Try again."
            }
            return "Sorry, I couldn't get an answer from the language model. $reason"
        }

        /**
         * A fixed summary of this turn's transaction tools, for when the model cannot answer: the
         * user must learn what was already sent even if the LLM is unreachable.
         */
        internal fun toolSummary(messages: List<LlmMessage>): String? {
            val results = messages.filter { it.role == AgentRoles.TOOL && it.name in setOf("build_txn", "simulate_txn", "execute_txn") }
                .mapNotNull { m -> runCatching { m.name!! to Json.parseToJsonElement(m.content!!).jsonObject }.getOrNull() }
            if (results.isEmpty()) return null
            val execute = results.lastOrNull { it.first == "execute_txn" }?.second
            val steps = (execute?.get("output") as? JsonObject)?.get("steps") as? JsonArray
            if (steps != null) {
                val lines = steps.map { it.jsonObject }.joinToString("\n") { step ->
                    val status = step["status"]?.jsonPrimitive?.contentOrNull
                    val hash = step["txHash"]?.jsonPrimitive?.contentOrNull?.let { " (transaction $it)" }.orEmpty()
                    val meaning = when (status) {
                        "sent" -> "sent$hash"
                        "confirmed" -> "confirmed on-chain$hash"
                        "reverted" -> "reverted on-chain$hash"
                        "rejected" -> "rejected in your wallet, not sent"
                        "unconfirmed" -> "no answer from your wallet, it may have been sent; check your wallet's activity before trying again"
                        "cancelled" -> "not sent (cancelled)"
                        "failed" -> "not sent (failed)"
                        "policy_violated", "simulation_failed" -> "skipped (${(step["reasonCode"] ?: step["errorCode"])?.jsonPrimitive?.contentOrNull ?: status})"
                        else -> status ?: "unknown"
                    }
                    "- Transfer ${step["stepIndex"]?.jsonPrimitive?.contentOrNull}: $meaning"
                }
                return "What already happened:\n$lines"
            }
            val simulated = results.lastOrNull { it.first == "simulate_txn" }?.second
            val decisions = (simulated?.get("output") as? JsonObject)?.get("steps") as? JsonArray
            val skipped = decisions.orEmpty().map { it.jsonObject }.filter { it["status"]?.jsonPrimitive?.contentOrNull in setOf("policy_violated", "simulation_failed") }
            return if (skipped.isNotEmpty()) {
                "Nothing was sent. " + skipped.joinToString(" ") {
                    "Transfer ${it["stepIndex"]?.jsonPrimitive?.contentOrNull} was skipped (${it["reasonCode"]?.jsonPrimitive?.contentOrNull})."
                }
            } else if (simulated != null) "The transfers were simulated but not executed: nothing was sent."
            else "Transfers were prepared but not simulated or executed: nothing was sent."
        }

        const val FIREWALL_UNAVAILABLE = "Your message was not sent: the input firewall is unavailable, so it could not be checked for private data."
        const val MODEL_UNAVAILABLE = "Sorry, I couldn't reach the language model. Please try again."
        const val STEP_LIMIT = "Sorry, I couldn't finish this request within the allowed number of steps."
        internal const val STEP_LIMIT_INSTRUCTION = "No more tool calls are possible for this request. Reply to the user now: say exactly what was completed (using the tool results above) and what was not."
        const val EMPTY_ANSWER = "Sorry, the model returned an empty answer."
        const val CANCELLED = "Stopped."
        private const val OK_PREFIX = "{\"ok\":true"
        private const val TRUNCATED = "…[truncated]"
        private val json = Json { encodeDefaults = true }

        private fun parseArguments(raw: String): JsonObject? =
            runCatching { Json.parseToJsonElement(raw.ifBlank { "{}" }) as? JsonObject }.getOrNull()

        /** Tool outcomes are forwarded as the tool returned them; the tools have already redacted them. */
        internal fun encode(outcome: ToolOutcome): String = when (outcome) {
            is ToolOutcome.Success -> buildJsonObject {
                put("ok", true)
                put("output", when (val output = outcome.output) { is ToolOutput.Json -> output.value; is ToolOutput.Text -> JsonPrimitive(output.value) })
            }.toString()
            is ToolOutcome.Failure -> buildJsonObject {
                put("ok", false); put("error", json.encodeToJsonElement(ToolErrorPayload.serializer(), outcome.error))
            }.toString()
        }

        private fun toolError(code: String, message: String, hint: String) = buildJsonObject {
            put("ok", false)
            put("error", buildJsonObject { put("code", code); put("message", message); put("hint", hint); put("retryable", false) })
        }.toString()
    }
}
