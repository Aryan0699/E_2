package com.ethereumagent.agent.runtime

import androidx.room.withTransaction
import com.ethereumagent.firewall.pii.api.PlaceholderVault
import com.ethereumagent.firewall.pii.api.VaultEntry
import com.ethereumagent.tools.storage.FirewallPlaceholderEntity
import com.ethereumagent.tools.storage.ToolDatabase
import java.security.MessageDigest

/**
 * The firewall's placeholder vault, kept in the (encrypted) agent database instead of memory.
 *
 * An in-memory vault restarts numbering at `_1` whenever the process dies. A reopened chat then
 * gets `<Placeholder_address_1>` for a new value, while its history and the tools' resolution
 * cache still mean the old value by that name, so a transfer could be built to the old
 * recipient. Here a placeholder number is issued at most once per chat, for its whole lifetime:
 *
 * - The same value in the same chat always gets the same placeholder, across restarts.
 * - A new value gets the next number after every number used so far, including numbers that
 *   chats from older builds used before placeholders were persisted.
 * - Categories in [unrevealable] (wallet secrets) are stored as a SHA-256 digest only. The raw
 *   secret is never written, and [reveal] returns it as an empty value.
 */
class PersistentPlaceholderVault(
    private val database: ToolDatabase,
    private val unrevealable: Set<String>,
    private val clock: () -> Long = System::currentTimeMillis,
) : PlaceholderVault {
    private val dao get() = database.placeholders()

    override suspend fun resolve(sessionId: String, category: String, normalizedValue: String, originalValue: String): String {
        val secret = category in unrevealable
        val valueKey = if (secret) sha256(normalizedValue) else normalizedValue
        return database.withTransaction {
            dao.byValue(sessionId, category, valueKey)?.let { return@withTransaction it.placeholder }
            val number = (dao.maxNumber(sessionId, category) ?: legacyMax(sessionId, category)) + 1
            val placeholder = format(category, number)
            dao.insert(FirewallPlaceholderEntity(
                sessionId = sessionId, placeholder = placeholder, category = category, number = number,
                valueKey = valueKey, originalValue = if (secret) null else originalValue, createdAtMs = clock(),
            ))
            placeholder
        }
    }

    override suspend fun reveal(sessionId: String, placeholder: String): VaultEntry? =
        dao.byPlaceholder(sessionId, placeholder.trim())?.let { VaultEntry(it.category, it.originalValue.orEmpty()) }

    override suspend fun clear(sessionId: String) {
        dao.deleteSession(sessionId)
    }

    /** Highest `<Placeholder_<category>_N>` a chat used before placeholders were persisted; 0 if none. */
    private suspend fun legacyMax(sessionId: String, category: String): Int {
        val pattern = Regex("<Placeholder_" + Regex.escape(category) + "_([0-9]{1,9})>")
        val like = "%<Placeholder_${category}_%"
        val texts = dao.legacyContextMentions(sessionId, like) + dao.legacyResolvedPlaceholders(sessionId, like)
        return texts.maxOfOrNull { text -> pattern.findAll(text).maxOfOrNull { it.groupValues[1].toInt() } ?: 0 } ?: 0
    }

    private fun sha256(value: String) =
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }

    companion object {
        /** Same format as the in-memory vault, so chats and tools see no difference. */
        fun format(category: String, number: Int) = "<Placeholder_${category}_$number>"
    }
}
