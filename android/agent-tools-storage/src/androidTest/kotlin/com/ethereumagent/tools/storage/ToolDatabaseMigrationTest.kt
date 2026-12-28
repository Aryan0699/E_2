package com.ethereumagent.tools.storage

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Builds a real version-1 file with the exact SQL Room generated for v1, then opens it with the
 * current ToolDatabase. Room validates the migrated tables against the current entities.
 */
@RunWith(AndroidJUnit4::class)
class ToolDatabaseMigrationTest {
    private val v1 = listOf(
        "CREATE TABLE IF NOT EXISTS `tool_contract_references` (`name` TEXT NOT NULL, `address` TEXT NOT NULL, PRIMARY KEY(`name`))",
        "CREATE TABLE IF NOT EXISTS `tool_resolutions` (`userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `placeholder` TEXT NOT NULL, `tag` TEXT NOT NULL, `value` TEXT NOT NULL, `resolvedPlaceholder` TEXT NOT NULL, `resolver` TEXT NOT NULL, PRIMARY KEY(`userId`, `sessionId`, `placeholder`, `tag`))",
        "CREATE UNIQUE INDEX IF NOT EXISTS `index_tool_resolutions_userId_sessionId_resolvedPlaceholder` ON `tool_resolutions` (`userId`, `sessionId`, `resolvedPlaceholder`)",
        "CREATE TABLE IF NOT EXISTS `tool_calculations` (`userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `reference` TEXT NOT NULL, `value` TEXT NOT NULL, `expression` TEXT NOT NULL, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`userId`, `sessionId`, `reference`))",
        "CREATE INDEX IF NOT EXISTS `index_tool_calculations_userId_sessionId_createdAtMs` ON `tool_calculations` (`userId`, `sessionId`, `createdAtMs`)",
        "CREATE TABLE IF NOT EXISTS `tool_runs` (`requestId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `intentJson` TEXT NOT NULL, `resultJson` TEXT NOT NULL, `status` TEXT NOT NULL, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`requestId`))",
        "CREATE INDEX IF NOT EXISTS `index_tool_runs_userId_sessionId_createdAtMs` ON `tool_runs` (`userId`, `sessionId`, `createdAtMs`)",
        "CREATE TABLE IF NOT EXISTS `tool_simulations` (`simulationId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `kind` TEXT NOT NULL, `status` TEXT NOT NULL, `resultJson` TEXT NOT NULL, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`simulationId`))",
        "CREATE INDEX IF NOT EXISTS `index_tool_simulations_userId_sessionId_createdAtMs` ON `tool_simulations` (`userId`, `sessionId`, `createdAtMs`)",
        "CREATE TABLE IF NOT EXISTS `tool_tickets` (`ticketId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `status` TEXT NOT NULL, `stepCount` INTEGER NOT NULL, `executedSteps` INTEGER NOT NULL, `reasonCode` TEXT, `expiresAtMs` INTEGER, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`ticketId`))",
        "CREATE INDEX IF NOT EXISTS `index_tool_tickets_userId_sessionId_createdAtMs` ON `tool_tickets` (`userId`, `sessionId`, `createdAtMs`)",
        "CREATE TABLE IF NOT EXISTS `tool_execution_steps` (`ticketId` TEXT NOT NULL, `stepIndex` INTEGER NOT NULL, `status` TEXT NOT NULL, `reasonCode` TEXT, PRIMARY KEY(`ticketId`, `stepIndex`))",
        "CREATE INDEX IF NOT EXISTS `index_tool_execution_steps_ticketId` ON `tool_execution_steps` (`ticketId`)",
        "CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT)",
        "INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42, '11824fde73c310cb05c070fc4988c137')",
    )

    @Test fun version1DatabaseMigratesToCurrentAndKeepsToolRows() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "migration-${System.nanoTime()}.db"
        SQLiteDatabase.openOrCreateDatabase(context.getDatabasePath(name).apply { parentFile?.mkdirs() }, null).use { db ->
            v1.forEach(db::execSQL)
            db.execSQL("INSERT INTO tool_resolutions VALUES ('u1','s1','<Placeholder_address_1>','public_address','0x1111111111111111111111111111111111111111','<Resolved1>','firewall_vault')")
            db.version = 1
        }
        val db = ToolDatabase.open(context, name)
        try {
            assertEquals("0x1111111111111111111111111111111111111111", db.tools().resolvedValue("u1", "s1", "<Resolved1>"))
            db.agent().insertChat(AgentChatMessageEntity(userId = "u1", sessionId = "s1", promptId = "prompt-1", role = "user", content = "hi", redactedContent = "hi", status = null, createdAtMs = 1))
            assertEquals(1, db.agent().chatHistory("u1", "s1", 10).size)
            db.tools().putProposal(ProposalEntity("proposal-1", "u1", "s1", "prompt-1", 11155111, "[]", "draft", 1, 1))
            assertEquals("proposal-1", db.tools().latestOpenProposal("u1", "s1", listOf("draft"))?.proposalId)
            val job = ContractJobEntity("u1", "s1", "job-1", 2, "{\"status\":\"compiled\"}")
            db.contracts().save(job)
            assertEquals(job, db.contracts().latest("u1", "s1"))
            assertNull(db.contracts().find("u1", "other-chat", job.id))
            db.agent().deleteSession("u1", "s1")
            assertNull(db.contracts().find("u1", "s1", job.id))
        } finally { db.close(); context.deleteDatabase(name) }
    }

    @Test fun version5KeepsThePassphraseAndAddsLockoutAndPlaceholderTables() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "v6-migration-${System.nanoTime()}.db"
        val helper = FrameworkSQLiteOpenHelperFactory().create(
            SupportSQLiteOpenHelper.Configuration.builder(context).name(name).callback(object : SupportSQLiteOpenHelper.Callback(5) {
                override fun onCreate(db: SupportSQLiteDatabase) {
                    v1.forEach(db::execSQL)
                    listOf(ToolDatabase.MIGRATION_1_2, ToolDatabase.MIGRATION_2_3, ToolDatabase.MIGRATION_3_4, ToolDatabase.MIGRATION_4_5).forEach { it.migrate(db) }
                    db.execSQL("INSERT INTO policy_passphrase (id, version, salt, verifier) VALUES (1, 1, X'0102', X'0304')")
                }
                override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unexpected upgrade")
            }).build(),
        )
        helper.writableDatabase
        helper.close()
        val db = ToolDatabase.open(context, name, null)
        try {
            val credential = db.policies().credential()!!
            assertArrayEquals(byteArrayOf(1, 2), credential.salt)
            assertEquals(0, credential.failedAttempts)
            assertEquals(0L, credential.lockedUntilMs)
            db.placeholders().insert(FirewallPlaceholderEntity("s", "<Placeholder_address_1>", "address", 1, "aa", "0xAA", 1))
            assertEquals(1, db.placeholders().maxNumber("s", "address"))
        } finally {
            db.close()
            context.deleteDatabase(name)
        }
    }

    @Test fun version4KeepsHistoryAndSupersedesOldActiveTickets() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "policy-migration-${System.nanoTime()}.db"
        val wallet = "0x" + "12".repeat(20)
        val helper = FrameworkSQLiteOpenHelperFactory().create(
            SupportSQLiteOpenHelper.Configuration.builder(context).name(name).callback(object : SupportSQLiteOpenHelper.Callback(4) {
                override fun onCreate(db: SupportSQLiteDatabase) {
                    v1.forEach(db::execSQL)
                    ToolDatabase.MIGRATION_1_2.migrate(db)
                    ToolDatabase.MIGRATION_2_3.migrate(db)
                    ToolDatabase.MIGRATION_3_4.migrate(db)
                    db.execSQL("INSERT INTO agent_chat_messages (userId, sessionId, promptId, role, content, createdAtMs) VALUES ('u', 'a', 'p', 'user', 'hello', 1)")
                    db.execSQL("INSERT INTO tool_simulations VALUES ('sim1','p','u','a','p','$wallet',1,'100','hash','passed',NULL,NULL,'{}','active1','active',9000,1)")
                    db.execSQL("INSERT INTO tool_simulations VALUES ('sim2','p','u','b','p','$wallet',1,'100','hash','passed',NULL,NULL,'{}','used1','consumed',9000,1)")
                    db.execSQL("INSERT INTO tool_execution_steps VALUES ('used1',1,'sim2','p','u','b','$wallet','15','sent','not_checked','hash',NULL,2,NULL,NULL)")
                }
                override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unexpected upgrade")
            }).build(),
        )
        helper.writableDatabase
        helper.close()
        val db = ToolDatabase.open(context, name)
        try {
            assertEquals("hello", db.agent().chatHistory("u", "a", 10).single().content)
            assertEquals("superseded", db.tools().simulationByTicket("u", "a", "active1")?.ticketStatus)
            assertEquals("consumed", db.tools().simulationByTicket("u", "b", "used1")?.ticketStatus)
            assertEquals("0x", db.tools().executionSteps("u", "b", "used1").single().data)
            assertEquals(listOf("15"), db.tools().trackedSpend("u", wallet, 1, 1, 3))
            assertEquals(emptyList<String>(), db.tools().trackedSpend("u", wallet, 11_155_111, 1, 3))
            assertEquals(emptyList<String>(), db.tools().trackedSpend("u", "0x" + "31".repeat(20), 1, 1, 3))
        } finally {
            db.close()
            context.deleteDatabase(name)
        }
    }
}
