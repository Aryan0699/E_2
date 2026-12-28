package com.ethereumagent.tools.storage

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DatabaseEncryptionTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val marker = "plaintext-marker-7f3a9c"

    private fun chat(content: String) = AgentChatMessageEntity(
        userId = "u", sessionId = "s", promptId = "p", role = "user", content = content, redactedContent = null, status = null, createdAtMs = 1,
    )

    @Test fun plaintextDatabaseFromAnOlderBuildIsEncryptedInPlaceWithItsRows() = runTest {
        val name = "encryption-${System.nanoTime()}.db"
        val file = context.getDatabasePath(name)
        try {
            ToolDatabase.open(context, name, null).apply { agent().insertChat(chat(marker)); close() }
            assertTrue(DatabaseEncryption.isPlaintext(file))

            val factory = DatabaseEncryption.openHelperFactory(context, name)
            assertFalse(DatabaseEncryption.isPlaintext(file))
            assertFalse(File(file.path + "-wal").exists() && File(file.path + "-wal").length() > 0)
            assertFalse(String(file.readBytes(), Charsets.ISO_8859_1).contains(marker))
            ToolDatabase.open(context, name, factory).apply {
                assertEquals(marker, agent().chatHistory("u", "s", 10).single().content)
                agent().insertChat(chat("second"))
                close()
            }

            // Next app start: the wrapped key is read back and the file opens again.
            ToolDatabase.open(context, name, DatabaseEncryption.openHelperFactory(context, name)).apply {
                assertEquals(listOf(marker, "second"), agent().chatHistory("u", "s", 10).map { it.content })
                close()
            }
            assertFalse(String(file.readBytes(), Charsets.ISO_8859_1).contains("second"))
        } finally {
            cleanUp(name)
        }
    }

    @Test fun anEncryptedDatabaseIsNeverReplacedWhenItsKeyIsGone() = runTest {
        val name = "encryption-key-${System.nanoTime()}.db"
        try {
            ToolDatabase.open(context, name, DatabaseEncryption.openHelperFactory(context, name)).apply { agent().insertChat(chat(marker)); close() }
            assertFalse(DatabaseEncryption.isPlaintext(context.getDatabasePath(name)))
            keyFile(name).delete()
            assertTrue(runCatching { DatabaseEncryption.openHelperFactory(context, name) }.exceptionOrNull() is IllegalStateException)
            assertTrue(context.getDatabasePath(name).length() > 0)
        } finally {
            cleanUp(name)
        }
    }

    private fun id(name: String) = MessageDigest.getInstance("SHA-256").digest(name.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun keyFile(name: String) = File(File(context.noBackupFilesDir, "database-keys"), "${id(name)}.key")

    private fun cleanUp(name: String) {
        context.deleteDatabase(name)
        keyFile(name).delete()
        KeystoreAead("agent.database-key.${id(name)}").deleteKey()
    }
}
