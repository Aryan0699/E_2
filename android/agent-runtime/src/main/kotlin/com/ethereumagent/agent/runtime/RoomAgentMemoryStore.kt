package com.ethereumagent.agent.runtime

import com.ethereumagent.agent.core.*
import com.ethereumagent.tools.storage.AgentChatMessageEntity
import com.ethereumagent.tools.storage.AgentContextMessageEntity
import com.ethereumagent.tools.storage.ToolDatabase
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** [AgentMemoryStore] on the `agent_chat_messages` / `agent_context_messages` tables of `agent-tools.db`. */
class RoomAgentMemoryStore(private val database: ToolDatabase) : AgentMemoryStore {
    private val dao get() = database.agent()
    private val toolCalls = ListSerializer(LlmToolCall.serializer())

    override suspend fun appendChat(message: ChatMessage): Long = dao.insertChat(
        AgentChatMessageEntity(
            userId = message.userId, sessionId = message.sessionId, promptId = message.promptId, role = message.role,
            content = message.content, redactedContent = message.redactedContent, status = message.status?.wire,
            createdAtMs = message.createdAtMs,
        ),
    )

    override suspend fun appendContext(messages: List<ContextMessage>) = dao.insertContext(messages.map {
        AgentContextMessageEntity(
            userId = it.userId, sessionId = it.sessionId, promptId = it.promptId, seq = it.seq, role = it.role,
            content = it.content, toolCallsJson = it.toolCalls.takeIf { calls -> calls.isNotEmpty() }?.let { calls -> Json.encodeToString(toolCalls, calls) },
            toolCallId = it.toolCallId, toolName = it.toolName, createdAtMs = it.createdAtMs,
        )
    })

    override suspend fun recentContext(userId: String, sessionId: String, maxPrompts: Int): List<ContextMessage> {
        if (maxPrompts <= 0) return emptyList()
        val prompts = dao.recentPromptIds(userId, sessionId, maxPrompts)
        if (prompts.isEmpty()) return emptyList()
        return dao.contextForPrompts(userId, sessionId, prompts).map { it.toModel() }
    }

    override suspend fun promptContext(userId: String, sessionId: String, promptId: String) =
        dao.promptContext(userId, sessionId, promptId).map { it.toModel() }

    override suspend fun executionTrace(userId: String, sessionId: String, promptId: String) =
        dao.executionTrace(userId, sessionId, promptId).map { it.toModel() }

    override suspend fun chatHistory(userId: String, sessionId: String, limit: Int) =
        dao.chatHistory(userId, sessionId, limit).map {
            ChatMessage(it.id, it.userId, it.sessionId, it.promptId, it.role, it.content, it.redactedContent, AgentTurnStatus.fromWire(it.status), it.createdAtMs)
        }

    override suspend fun sessions(userId: String, limit: Int) =
        dao.sessions(userId, limit).map { ChatSessionSummary(it.sessionId, it.title, it.messageCount, it.startedAtMs, it.lastActivityMs) }

    override suspend fun deleteSession(userId: String, sessionId: String) = dao.deleteSession(userId, sessionId)

    private fun AgentContextMessageEntity.toModel() = ContextMessage(
        id, userId, sessionId, promptId, seq, role, content,
        toolCallsJson?.let { Json.decodeFromString(toolCalls, it) } ?: emptyList(), toolCallId, toolName, createdAtMs,
    )
}
