package com.ethereumagent.agent.runtime

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.agent.core.*
import com.ethereumagent.tools.storage.ToolDatabase
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomAgentMemoryStoreTest {
    @Test fun roundTripsChatAndContext() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val store = RoomAgentMemoryStore(db)
            store.appendChat(ChatMessage(0, "u", "chat-1", "prompt-1", AgentRoles.USER, "send 1 eth to 0xabc", "send <Placeholder_val_1> eth to <Placeholder_address_1>", null, 1))
            store.appendChat(ChatMessage(0, "u", "chat-1", "prompt-1", AgentRoles.ASSISTANT, "done", "done", AgentTurnStatus.COMPLETED, 2))
            val call = LlmToolCall("c1", "resolve", "{\"placeholder\":\"<Placeholder_address_1>\"}")
            store.appendContext(listOf(
                ContextMessage(0, "u", "chat-1", "prompt-1", -2, AgentRoles.FIREWALL_REDACTION, "2 values redacted", createdAtMs = 1),
                ContextMessage(0, "u", "chat-1", "prompt-1", -1, AgentRoles.FIREWALL_INJECTION, "LOW_RISK", createdAtMs = 1),
                ContextMessage(0, "u", "chat-1", "prompt-1", 0, AgentRoles.USER, "send <Placeholder_val_1> eth", createdAtMs = 1),
                ContextMessage(0, "u", "chat-1", "prompt-1", 1, AgentRoles.ASSISTANT, null, listOf(call), createdAtMs = 2),
                ContextMessage(0, "u", "chat-1", "prompt-1", 2, AgentRoles.TOOL, "{\"ok\":true}", toolCallId = "c1", toolName = "resolve", createdAtMs = 3),
                ContextMessage(0, "u", "chat-1", "blocked", -1, AgentRoles.FIREWALL_INJECTION, "HIGH_RISK", createdAtMs = 4),
            ))

            val history = store.chatHistory("u", "chat-1", 10)
            assertEquals(AgentTurnStatus.COMPLETED, history[1].status)
            assertNull(history[0].status)
            val context = store.recentContext("u", "chat-1", 1)
            assertEquals(listOf(call), context[1].toolCalls)
            assertEquals("c1", context[2].toolCallId)
            assertEquals(3, store.promptContext("u", "chat-1", "prompt-1").size)
            assertEquals(listOf(-2, -1, 0, 1, 2), store.executionTrace("u", "chat-1", "prompt-1").map { it.seq })
            assertEquals("HIGH_RISK", store.executionTrace("u", "chat-1", "blocked").single().content)
            assertTrue(store.promptContext("u", "chat-1", "blocked").isEmpty())
            assertEquals("send 1 eth to 0xabc", store.sessions("u", 5).single().title)
            assertTrue(store.recentContext("other", "chat-1", 5).isEmpty())
        } finally { db.close() }
    }

    @Test fun deleteSessionRemovesOnlyThatChat() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val store = RoomAgentMemoryStore(db)
            for (session in listOf("chat-1", "chat-2")) {
                store.appendChat(ChatMessage(0, "u", session, "p-$session", AgentRoles.USER, "hello $session", "hello", null, 1))
                store.appendContext(listOf(ContextMessage(0, "u", session, "p-$session", 0, AgentRoles.USER, "hello", createdAtMs = 1)))
            }
            store.appendChat(ChatMessage(0, "other", "chat-1", "p-x", AgentRoles.USER, "someone else", "x", null, 1))

            store.deleteSession("u", "chat-1")

            assertTrue(store.chatHistory("u", "chat-1", 10).isEmpty())
            assertTrue(store.executionTrace("u", "chat-1", "p-chat-1").isEmpty())
            assertEquals(listOf("chat-2"), store.sessions("u", 5).map { it.sessionId })
            assertEquals(1, store.executionTrace("u", "chat-2", "p-chat-2").size)
            assertEquals(1, store.chatHistory("other", "chat-1", 10).size)
        } finally { db.close() }
    }
}
