package com.ethereumagent.tools.storage

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction

@Dao
interface AgentDao {
    @Insert(onConflict = OnConflictStrategy.ABORT) suspend fun insertChat(value: AgentChatMessageEntity): Long
    @Insert(onConflict = OnConflictStrategy.ABORT) suspend fun insertContext(values: List<AgentContextMessageEntity>)

    @Query("DELETE FROM agent_chat_messages WHERE userId=:user AND sessionId=:session")
    suspend fun deleteChat(user: String, session: String): Int

    @Query("DELETE FROM agent_context_messages WHERE userId=:user AND sessionId=:session")
    suspend fun deleteContext(user: String, session: String): Int

    /** The firewall values behind a chat's placeholders go with the chat. */
    @Query("DELETE FROM firewall_placeholders WHERE sessionId=:session")
    suspend fun deletePlaceholders(session: String): Int

    /** Deletes a chat session's messages, context and placeholder values in one transaction. */
    @Query("DELETE FROM contract_jobs WHERE userId=:user AND sessionId=:session")
    suspend fun deleteContracts(user: String, session: String): Int

    @Transaction
    suspend fun deleteSession(user: String, session: String) { deleteContext(user, session); deleteChat(user, session); deletePlaceholders(session); deleteContracts(user, session) }

    /** The newest [limit] chat messages of a session, oldest first. */
    @Query("SELECT * FROM (SELECT * FROM agent_chat_messages WHERE userId=:user AND sessionId=:session ORDER BY id DESC LIMIT :limit) ORDER BY id ASC")
    suspend fun chatHistory(user: String, session: String, limit: Int): List<AgentChatMessageEntity>

    @Query(
        """SELECT m.sessionId AS sessionId,
                  (SELECT f.content FROM agent_chat_messages f WHERE f.userId = m.userId AND f.sessionId = m.sessionId AND f.role = 'user' ORDER BY f.id LIMIT 1) AS title,
                  COUNT(*) AS messageCount, MIN(m.createdAtMs) AS startedAtMs, MAX(m.createdAtMs) AS lastActivityMs
           FROM agent_chat_messages m WHERE m.userId=:user
           GROUP BY m.sessionId ORDER BY lastActivityMs DESC LIMIT :limit""",
    )
    suspend fun sessions(user: String, limit: Int): List<AgentSessionRow>

    /** Ids of the newest [limit] prompts that have context rows, newest first. */
    @Query("SELECT promptId FROM agent_context_messages WHERE userId=:user AND sessionId=:session AND seq>=0 GROUP BY promptId ORDER BY MAX(id) DESC LIMIT :limit")
    suspend fun recentPromptIds(user: String, session: String, limit: Int): List<String>

    @Query("SELECT * FROM agent_context_messages WHERE userId=:user AND sessionId=:session AND seq>=0 AND promptId IN (:promptIds) ORDER BY id")
    suspend fun contextForPrompts(user: String, session: String, promptIds: List<String>): List<AgentContextMessageEntity>

    @Query("SELECT * FROM agent_context_messages WHERE userId=:user AND sessionId=:session AND promptId=:promptId AND seq>=0 ORDER BY seq")
    suspend fun promptContext(user: String, session: String, promptId: String): List<AgentContextMessageEntity>

    @Query("SELECT * FROM agent_context_messages WHERE userId=:user AND sessionId=:session AND promptId=:promptId ORDER BY seq")
    suspend fun executionTrace(user: String, session: String, promptId: String): List<AgentContextMessageEntity>
}
