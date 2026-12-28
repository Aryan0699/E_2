package com.ethereumagent.agent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** Message roles and local firewall trace labels. */
object AgentRoles {
    const val SYSTEM = "system"
    const val USER = "user"
    const val ASSISTANT = "assistant"
    const val TOOL = "tool"
    const val FIREWALL_REDACTION = "firewall.redact"
    const val FIREWALL_INJECTION = "firewall.prompt_injection"
}

/**
 * How a turn ended. BLOCKED is set only by the input firewall (nothing reached the model);
 * COMPLETED, WAITING and FAILED are reported by the model in its final answer (see [AgentAnswer]);
 * CANCELLED is the user pressing Stop. The UI shows only the text, never this value.
 */
enum class AgentTurnStatus(val wire: String) {
    COMPLETED("completed"), FAILED("failed"), BLOCKED("blocked"), CANCELLED("cancelled"),
    /** The model needs something from the user (a missing or ambiguous value, a confirmation) before it can go on. */
    WAITING("waiting");

    companion object { fun fromWire(value: String?): AgentTurnStatus? = entries.firstOrNull { it.wire == value } }
}

// ---------------------------------------------------------------- memory

/** One row of the raw chat transcript (`agent_chat_messages`). Never sent to the LLM. */
data class ChatMessage(
    val id: Long = 0,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val role: String,
    /** What the user typed, or the assistant answer with references rehydrated. */
    val content: String,
    /** The same message as the LLM saw or wrote it; null when the firewall blocked the prompt. */
    val redactedContent: String?,
    /** Assistant rows only. */
    val status: AgentTurnStatus?,
    val createdAtMs: Long,
)

/** A redacted exchange row, or a local firewall diagnostic with a negative sequence number. */
data class ContextMessage(
    val id: Long = 0,
    val userId: String,
    val sessionId: String,
    val promptId: String,
    val seq: Int,
    val role: String,
    val content: String?,
    val toolCalls: List<LlmToolCall> = emptyList(),
    val toolCallId: String? = null,
    val toolName: String? = null,
    val createdAtMs: Long,
)

data class ChatSessionSummary(
    val sessionId: String,
    val title: String?,
    val messageCount: Int,
    val startedAtMs: Long,
    val lastActivityMs: Long,
)

interface AgentMemoryStore {
    suspend fun appendChat(message: ChatMessage): Long
    suspend fun appendContext(messages: List<ContextMessage>)

    /** Every context row of the newest [maxPrompts] prompts of the session, oldest first. */
    suspend fun recentContext(userId: String, sessionId: String, maxPrompts: Int): List<ContextMessage>
    suspend fun promptContext(userId: String, sessionId: String, promptId: String): List<ContextMessage>

    /** Local diagnostics and LLM exchange, ordered by sequence. */
    suspend fun executionTrace(userId: String, sessionId: String, promptId: String): List<ContextMessage>

    /** The newest [limit] chat messages of the session, oldest first. */
    suspend fun chatHistory(userId: String, sessionId: String, limit: Int): List<ChatMessage>
    suspend fun sessions(userId: String, limit: Int): List<ChatSessionSummary>

    /** Removes the session's chat messages and context rows. Transfer records (the audit trail) are kept. */
    suspend fun deleteSession(userId: String, sessionId: String)
}

// ---------------------------------------------------------------- LLM

@Serializable
data class LlmToolCall(val id: String, val name: String, val arguments: String)

data class LlmMessage(
    val role: String,
    val content: String?,
    val toolCalls: List<LlmToolCall> = emptyList(),
    val toolCallId: String? = null,
    val name: String? = null,
)

data class LlmToolSpec(val name: String, val description: String, val parameters: JsonObject)

data class LlmResponse(val message: LlmMessage, val finishReason: String? = null)

fun interface LlmClient {
    suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse
}

/** A provider failure. [message] must never carry request content. */
class LlmException(
    message: String,
    val httpCode: Int? = null,
    val retryable: Boolean = false,
    cause: Throwable? = null,
    /** How long the provider asked us to wait before retrying (rate limits), when it said so. */
    val retryAfterMs: Long? = null,
) : Exception(message, cause)

// ---------------------------------------------------------------- turn

data class AgentTurnResult(
    val promptId: String,
    val status: AgentTurnStatus,
    /** The answer to show the user, with references rehydrated. */
    val text: String,
    /** The answer as the model wrote it (references intact); null when no model answer exists. */
    val redactedText: String?,
)

fun interface PromptInjectionClassifier {
    /** Returns the injection score in [0, 1] for the redacted text, or throws if it cannot be checked. */
    suspend fun score(redactedText: String): Double

    /**
     * Scores the message as written and with transport encodings decoded (HIGH_RISK on a hit), then the
     * views that only exist if it was disguised, such as escapes or ROT13 (SUSPICIOUS on a hit).
     * See [PromptInjectionViews].
     */
    suspend fun verdict(redactedText: String): PromptInjectionVerdict {
        val views = PromptInjectionViews.of(redactedText)
        if (listOf(redactedText, views.decoded).distinct().any { risky(it) }) return PromptInjectionVerdict.HIGH_RISK
        if (views.guessed.any { risky(it) }) return PromptInjectionVerdict.SUSPICIOUS
        return PromptInjectionVerdict.LOW_RISK
    }

    private suspend fun risky(text: String): Boolean {
        val score = score(text)
        require(score in 0.0..1.0)
        return score >= 0.90
    }
}

/**
 * LOW_RISK and SUSPICIOUS reach the model; SUSPICIOUS also tells it the message hides instructions.
 * HIGH_RISK and UNAVAILABLE are held for the user's review.
 */
enum class PromptInjectionVerdict { LOW_RISK, SUSPICIOUS, HIGH_RISK, UNAVAILABLE }

data class PromptInjectionReview(
    val sessionId: String,
    val promptId: String,
    val verdict: PromptInjectionVerdict,
)

/** Progress of one turn. Every payload is redacted: the same data the LLM sees. */
sealed interface AgentEvent {
    val promptId: String

    data class FirewallChecked(override val promptId: String, val redactedText: String?, val entityCount: Int) : AgentEvent {
        val traceDetail: String get() = redactedText?.let { "$entityCount value(s) redacted → ${it.take(400)}" }
            ?: "Redaction unavailable · message blocked"
    }
    data class PromptInjectionChecked(override val promptId: String, val verdict: PromptInjectionVerdict) : AgentEvent
    data class ModelCall(override val promptId: String, val iteration: Int) : AgentEvent
    data class ToolStarted(override val promptId: String, val callId: String, val name: String, val arguments: String) : AgentEvent
    data class ToolFinished(override val promptId: String, val callId: String, val name: String, val ok: Boolean, val result: String) : AgentEvent
    data class Finished(override val promptId: String, val status: AgentTurnStatus) : AgentEvent
}

/** Per-turn status of the chat's recent executions (statuses only, no values), or null when none. */
fun interface ExecutionSummaryProvider {
    suspend fun summary(context: com.ethereumagent.tools.contract.ToolCallContext): String?
}

fun interface AgentLogger {
    /** Receives redacted diagnostics only; never raw user values. */
    fun log(level: Level, message: String, error: Throwable?)

    enum class Level { DEBUG, INFO, WARN, ERROR }

    companion object { val NONE = AgentLogger { _, _, _ -> } }
}
