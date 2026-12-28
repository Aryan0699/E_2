package com.ethereumagent.tools.storage

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query

@Dao
interface PlaceholderDao {
    @Query("SELECT * FROM firewall_placeholders WHERE sessionId = :session AND category = :category AND valueKey = :valueKey")
    suspend fun byValue(session: String, category: String, valueKey: String): FirewallPlaceholderEntity?

    @Query("SELECT * FROM firewall_placeholders WHERE sessionId = :session AND placeholder = :placeholder")
    suspend fun byPlaceholder(session: String, placeholder: String): FirewallPlaceholderEntity?

    @Query("SELECT MAX(number) FROM firewall_placeholders WHERE sessionId = :session AND category = :category")
    suspend fun maxNumber(session: String, category: String): Int?

    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insert(value: FirewallPlaceholderEntity)

    @Query("DELETE FROM firewall_placeholders WHERE sessionId = :session")
    suspend fun deleteSession(session: String): Int

    /**
     * Chats started before placeholders were persisted: the redacted texts and resolution cache
     * rows that mention [likePattern]. Used once per chat and category to skip numbers in use.
     */
    @Query("SELECT content FROM agent_context_messages WHERE sessionId = :session AND content LIKE :likePattern")
    suspend fun legacyContextMentions(session: String, likePattern: String): List<String>

    @Query("SELECT placeholder FROM tool_resolutions WHERE sessionId = :session AND placeholder LIKE :likePattern")
    suspend fun legacyResolvedPlaceholders(session: String, likePattern: String): List<String>
}
