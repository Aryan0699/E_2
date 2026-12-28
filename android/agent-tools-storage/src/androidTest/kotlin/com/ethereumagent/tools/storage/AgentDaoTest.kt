package com.ethereumagent.tools.storage

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AgentDaoTest {
    private fun chat(session: String, prompt: String, role: String, content: String, at: Long) =
        AgentChatMessageEntity(userId = "u1", sessionId = session, promptId = prompt, role = role, content = content, redactedContent = content, status = if (role == "assistant") "completed" else null, createdAtMs = at)

    private fun ctx(prompt: String, seq: Int, role: String) =
        AgentContextMessageEntity(userId = "u1", sessionId = "s1", promptId = prompt, seq = seq, role = role, content = "$prompt-$seq", toolCallsJson = null, toolCallId = null, toolName = null, createdAtMs = 0)

    @Test fun chatHistorySessionsAndContextWindows() = runTest {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), ToolDatabase::class.java).build()
        try {
            val dao = db.agent()
            dao.insertChat(chat("s1", "p1", "user", "first question", 10)); dao.insertChat(chat("s1", "p1", "assistant", "a1", 11))
            dao.insertChat(chat("s1", "p2", "user", "second", 20)); dao.insertChat(chat("s1", "p2", "assistant", "a2", 21))
            dao.insertChat(chat("s2", "p3", "user", "other chat", 30))

            assertEquals(listOf("second", "a2"), dao.chatHistory("u1", "s1", 2).map { it.content })
            val sessions = dao.sessions("u1", 10)
            assertEquals(listOf("s2", "s1"), sessions.map { it.sessionId })
            assertEquals("first question", sessions[1].title)
            assertEquals(4, sessions[1].messageCount)
            assertTrue(dao.sessions("u2", 10).isEmpty())

            dao.insertContext(listOf(ctx("p1", 0, "user"), ctx("p1", 1, "assistant")))
            dao.insertContext(listOf(ctx("p2", 0, "user"), ctx("p2", 1, "assistant"), ctx("p2", 2, "tool"), ctx("p2", 3, "assistant")))
            assertEquals(listOf("p2"), dao.recentPromptIds("u1", "s1", 1))
            assertEquals(listOf("p2", "p1"), dao.recentPromptIds("u1", "s1", 5))
            assertEquals(6, dao.contextForPrompts("u1", "s1", listOf("p1", "p2")).size)
            assertEquals(listOf(0, 1, 2, 3), dao.promptContext("u1", "s1", "p2").map { it.seq })
        } finally { db.close() }
    }
}
