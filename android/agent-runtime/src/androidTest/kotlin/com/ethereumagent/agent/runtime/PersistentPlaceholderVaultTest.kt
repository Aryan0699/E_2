package com.ethereumagent.agent.runtime

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.firewall.pii.api.VaultEntry
import com.ethereumagent.tools.storage.AgentContextMessageEntity
import com.ethereumagent.tools.storage.ResolutionEntity
import com.ethereumagent.tools.storage.ToolDatabase
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Regression for placeholder reuse after a restart: with an in-memory vault a reopened chat got
 * `<Placeholder_address_1>` again for a new address, and `resolve` returned the cached old one.
 */
@RunWith(AndroidJUnit4::class)
class PersistentPlaceholderVaultTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    @Test fun placeholderNumbersAreNeverReissuedInAChat() = runTest {
        val name = "vault-${System.nanoTime()}.db"
        var db = ToolDatabase.open(context, name, null)
        try {
            var vault = PersistentPlaceholderVault(db, setOf("secret"))
            assertEquals("<Placeholder_address_1>", vault.resolve("chat", "address", "aa", "0xAA"))
            assertEquals("<Placeholder_address_1>", vault.resolve("chat", "address", "aa", "0xAA"))
            assertEquals("<Placeholder_address_2>", vault.resolve("chat", "address", "bb", "0xBB"))
            assertEquals("<Placeholder_address_1>", vault.resolve("other-chat", "address", "bb", "0xBB"))

            // App restart: a new process opens the same database.
            db.close()
            db = ToolDatabase.open(context, name, null)
            vault = PersistentPlaceholderVault(db, setOf("secret"))
            assertEquals("<Placeholder_address_3>", vault.resolve("chat", "address", "cc", "0xCC"))
            assertEquals("<Placeholder_address_1>", vault.resolve("chat", "address", "aa", "0xAA"))
            assertEquals(VaultEntry("address", "0xAA"), vault.reveal("chat", "<Placeholder_address_1>"))
            assertEquals(VaultEntry("address", "0xCC"), vault.reveal("chat", " <Placeholder_address_3> "))
            assertNull(vault.reveal("other-chat", "<Placeholder_address_3>"))
        } finally {
            db.close(); context.deleteDatabase(name)
        }
    }

    @Test fun secretsAreStoredAsDigestOnly() = runTest {
        val name = "vault-secret-${System.nanoTime()}.db"
        val db = ToolDatabase.open(context, name, null)
        try {
            val vault = PersistentPlaceholderVault(db, setOf("secret"))
            val seed = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
            val placeholder = vault.resolve("chat", "secret", seed, seed)
            assertEquals("<Placeholder_secret_1>", placeholder)
            assertEquals(placeholder, vault.resolve("chat", "secret", seed, seed))
            val row = db.placeholders().byPlaceholder("chat", placeholder)!!
            assertNull(row.originalValue)
            assertFalse(row.valueKey.contains("abandon"))
            assertEquals(VaultEntry("secret", ""), vault.reveal("chat", placeholder))
        } finally {
            db.close(); context.deleteDatabase(name)
        }
    }

    @Test fun chatsFromOlderBuildsContinueAfterTheirHighestNumber() = runTest {
        val name = "vault-legacy-${System.nanoTime()}.db"
        val db = ToolDatabase.open(context, name, null)
        try {
            // Written before placeholders were persisted: only the context and resolution cache remember them.
            db.agent().insertContext(listOf(AgentContextMessageEntity(
                userId = "u", sessionId = "legacy", promptId = "p", seq = 0, role = "user",
                content = "send <Placeholder_val_1> eth to <Placeholder_address_4>", toolCallsJson = null, toolCallId = null, toolName = null, createdAtMs = 1,
            )))
            db.tools().putResolution(ResolutionEntity("u", "legacy", "<Placeholder_address_6>", "public_address", "0x" + "11".repeat(20), "<Resolved1>", "firewall_vault"))
            val vault = PersistentPlaceholderVault(db, emptySet())
            assertEquals("<Placeholder_address_7>", vault.resolve("legacy", "address", "dd", "0xDD"))
            assertEquals("<Placeholder_val_2>", vault.resolve("legacy", "val", "2", "2"))
            assertEquals("<Placeholder_date_time_1>", vault.resolve("legacy", "date_time", "today", "today"))

            // Deleting a chat deletes the values behind its placeholders.
            db.agent().deleteSession("u", "legacy")
            assertNull(vault.reveal("legacy", "<Placeholder_address_7>"))
        } finally {
            db.close(); context.deleteDatabase(name)
        }
    }
}
