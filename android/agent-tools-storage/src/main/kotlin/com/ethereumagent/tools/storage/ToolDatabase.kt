package com.ethereumagent.tools.storage

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper

@Database(
    entities = [ContractReferenceEntity::class, ResolutionEntity::class, CalculationEntity::class,
        ProposalEntity::class, SimulationEntity::class, ExecutionStepEntity::class,
        AgentChatMessageEntity::class, AgentContextMessageEntity::class,
        TransferPolicyEntity::class, PolicyPassphraseEntity::class, FirewallPlaceholderEntity::class, SwapContinuationEntity::class, ContractJobEntity::class],
    version = 8,
    exportSchema = true,
)
abstract class ToolDatabase : RoomDatabase() {
    abstract fun tools(): ToolDao
    abstract fun agent(): AgentDao
    abstract fun policies(): PolicyDao
    abstract fun placeholders(): PlaceholderDao
    abstract fun contracts(): ContractDao

    companion object {
        /** v2 adds the agent memory tables: the raw chat transcript and the LLM context. */
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE TABLE IF NOT EXISTS `agent_chat_messages` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `promptId` TEXT NOT NULL, `role` TEXT NOT NULL, `content` TEXT NOT NULL, `redactedContent` TEXT, `status` TEXT, `createdAtMs` INTEGER NOT NULL)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_agent_chat_messages_userId_sessionId_id` ON `agent_chat_messages` (`userId`, `sessionId`, `id`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_agent_chat_messages_promptId` ON `agent_chat_messages` (`promptId`)")
                db.execSQL("CREATE TABLE IF NOT EXISTS `agent_context_messages` (`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `promptId` TEXT NOT NULL, `seq` INTEGER NOT NULL, `role` TEXT NOT NULL, `content` TEXT, `toolCallsJson` TEXT, `toolCallId` TEXT, `toolName` TEXT, `createdAtMs` INTEGER NOT NULL)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_agent_context_messages_userId_sessionId_id` ON `agent_context_messages` (`userId`, `sessionId`, `id`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_agent_context_messages_promptId_seq` ON `agent_context_messages` (`promptId`, `seq`)")
            }
        }

        /**
         * v3 replaces the stub-era transaction tables (tool_runs, tool_tickets, and the old
         * tool_simulations / tool_execution_steps) with the build → simulate → execute model:
         * per-prompt proposals, simulations carrying tickets, and per-step execution outcomes.
         */
        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                listOf("tool_runs", "tool_tickets", "tool_simulations", "tool_execution_steps").forEach { db.execSQL("DROP TABLE IF EXISTS `$it`") }
                db.execSQL("CREATE TABLE IF NOT EXISTS `tool_proposals` (`proposalId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `promptId` TEXT NOT NULL, `chainId` INTEGER NOT NULL, `stepsJson` TEXT NOT NULL, `status` TEXT NOT NULL, `createdAtMs` INTEGER NOT NULL, `updatedAtMs` INTEGER NOT NULL, PRIMARY KEY(`proposalId`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_tool_proposals_userId_sessionId_createdAtMs` ON `tool_proposals` (`userId`, `sessionId`, `createdAtMs`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_tool_proposals_userId_sessionId_promptId` ON `tool_proposals` (`userId`, `sessionId`, `promptId`)")
                db.execSQL("CREATE TABLE IF NOT EXISTS `tool_simulations` (`simulationId` TEXT NOT NULL, `proposalId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `promptId` TEXT NOT NULL, `account` TEXT NOT NULL, `chainId` INTEGER NOT NULL, `blockNumber` TEXT NOT NULL, `intentHash` TEXT NOT NULL, `status` TEXT NOT NULL, `failedStep` INTEGER, `reasonCode` TEXT, `reportJson` TEXT NOT NULL, `ticketId` TEXT, `ticketStatus` TEXT, `ticketExpiresAtMs` INTEGER, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`simulationId`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_tool_simulations_userId_sessionId_createdAtMs` ON `tool_simulations` (`userId`, `sessionId`, `createdAtMs`)")
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_tool_simulations_ticketId` ON `tool_simulations` (`ticketId`)")
                db.execSQL("CREATE TABLE IF NOT EXISTS `tool_execution_steps` (`ticketId` TEXT NOT NULL, `stepIndex` INTEGER NOT NULL, `simulationId` TEXT NOT NULL, `proposalId` TEXT NOT NULL, `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `recipient` TEXT NOT NULL, `value` TEXT NOT NULL, `status` TEXT NOT NULL, `policyStatus` TEXT NOT NULL, `txHash` TEXT, `errorCode` TEXT, `updatedAtMs` INTEGER NOT NULL, PRIMARY KEY(`ticketId`, `stepIndex`))")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_tool_execution_steps_userId_sessionId_ticketId` ON `tool_execution_steps` (`userId`, `sessionId`, `ticketId`)")
            }
        }

        /** v4 stores reconciliation evidence per execution step, and indexes steps by outcome. */
        val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE `tool_execution_steps` ADD COLUMN `nonceBefore` TEXT")
                db.execSQL("ALTER TABLE `tool_execution_steps` ADD COLUMN `blockBefore` TEXT")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_tool_execution_steps_userId_status` ON `tool_execution_steps` (`userId`, `status`)")
            }
        }

        val MIGRATION_4_5 = object : Migration(4, 5) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("""
                    CREATE TABLE `tool_simulations_v5` (
                        `simulationId` TEXT NOT NULL PRIMARY KEY, `proposalId` TEXT NOT NULL,
                        `userId` TEXT NOT NULL, `sessionId` TEXT NOT NULL, `promptId` TEXT NOT NULL,
                        `account` TEXT NOT NULL, `chainId` INTEGER NOT NULL, `blockNumber` TEXT,
                        `intentHash` TEXT, `status` TEXT NOT NULL, `failedStep` INTEGER,
                        `reasonCode` TEXT, `reportJson` TEXT, `ticketId` TEXT, `ticketStatus` TEXT,
                        `ticketExpiresAtMs` INTEGER, `createdAtMs` INTEGER NOT NULL, `policyRevision` INTEGER,
                        `stepDecisionsJson` TEXT NOT NULL DEFAULT '[]'
                    )
                """.trimIndent())
                db.execSQL("""
                    INSERT INTO tool_simulations_v5 (
                        simulationId, proposalId, userId, sessionId, promptId, account, chainId, blockNumber,
                        intentHash, status, failedStep, reasonCode, reportJson, ticketId, ticketStatus, ticketExpiresAtMs, createdAtMs
                    )
                    SELECT simulationId, proposalId, userId, sessionId, promptId, account, chainId, blockNumber,
                        intentHash, status, failedStep, reasonCode, reportJson, ticketId,
                        CASE WHEN ticketStatus = 'active' THEN 'superseded' ELSE ticketStatus END,
                        ticketExpiresAtMs, createdAtMs
                    FROM tool_simulations ORDER BY rowid
                """.trimIndent())
                db.execSQL("DROP TABLE `tool_simulations`")
                db.execSQL("ALTER TABLE `tool_simulations_v5` RENAME TO `tool_simulations`")
                db.execSQL("CREATE INDEX `index_tool_simulations_userId_sessionId_createdAtMs` ON `tool_simulations` (`userId`, `sessionId`, `createdAtMs`)")
                db.execSQL("CREATE UNIQUE INDEX `index_tool_simulations_ticketId` ON `tool_simulations` (`ticketId`)")
                db.execSQL("ALTER TABLE `tool_execution_steps` ADD COLUMN `attemptedAtMs` INTEGER")
                db.execSQL("CREATE TABLE `transfer_policies` (`userId` TEXT NOT NULL, `wallet` TEXT NOT NULL, `chainId` INTEGER NOT NULL, `revision` INTEGER NOT NULL, `iv` BLOB NOT NULL, `ciphertext` BLOB NOT NULL, PRIMARY KEY(`userId`, `wallet`, `chainId`))")
                db.execSQL("CREATE TABLE `policy_passphrase` (`id` INTEGER NOT NULL PRIMARY KEY, `version` INTEGER NOT NULL, `salt` BLOB NOT NULL, `verifier` BLOB NOT NULL)")
            }
        }

        /**
         * v6 persists firewall placeholders per chat (so numbers are never reissued after a restart)
         * and adds the policy passphrase's attempt counters for the lockout.
         */
        val MIGRATION_5_6 = object : Migration(5, 6) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE TABLE IF NOT EXISTS `firewall_placeholders` (`sessionId` TEXT NOT NULL, `placeholder` TEXT NOT NULL, `category` TEXT NOT NULL, `number` INTEGER NOT NULL, `valueKey` TEXT NOT NULL, `originalValue` TEXT, `createdAtMs` INTEGER NOT NULL, PRIMARY KEY(`sessionId`, `placeholder`))")
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_firewall_placeholders_sessionId_category_valueKey` ON `firewall_placeholders` (`sessionId`, `category`, `valueKey`)")
                db.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS `index_firewall_placeholders_sessionId_category_number` ON `firewall_placeholders` (`sessionId`, `category`, `number`)")
                db.execSQL("ALTER TABLE `policy_passphrase` ADD COLUMN `failedAttempts` INTEGER NOT NULL DEFAULT 0")
                db.execSQL("ALTER TABLE `policy_passphrase` ADD COLUMN `lockedUntilMs` INTEGER NOT NULL DEFAULT 0")
                db.execSQL("ALTER TABLE `policy_passphrase` ADD COLUMN `lastFailureMs` INTEGER NOT NULL DEFAULT 0")
            }
        }

        val MIGRATION_6_7 = object : Migration(6, 7) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE tool_simulations ADD COLUMN contractCheckJson TEXT")
                db.execSQL("ALTER TABLE tool_execution_steps ADD COLUMN data TEXT NOT NULL DEFAULT '0x'")
                db.execSQL("CREATE TABLE tool_swap_continuations (approvalTicketId TEXT NOT NULL PRIMARY KEY, userId TEXT NOT NULL, sessionId TEXT NOT NULL, pending INTEGER NOT NULL, payload TEXT NOT NULL)")
                db.execSQL("CREATE INDEX index_tool_swap_continuations_userId_pending ON tool_swap_continuations (userId, pending)")
            }
        }

        val MIGRATION_7_8 = object : Migration(7, 8) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE TABLE contract_jobs (userId TEXT NOT NULL, sessionId TEXT NOT NULL, id TEXT NOT NULL, updatedAtMs INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(userId, sessionId, id))")
                db.execSQL("CREATE INDEX index_contract_jobs_userId_sessionId_updatedAtMs ON contract_jobs (userId, sessionId, updatedAtMs)")
            }
        }

        val MIGRATIONS = arrayOf<Migration>(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5, MIGRATION_5_6, MIGRATION_6_7, MIGRATION_7_8)

        fun open(
            context: Context,
            name: String = "agent-tools.db",
            openHelperFactory: SupportSQLiteOpenHelper.Factory? = null,
        ): ToolDatabase {
            val builder = Room.databaseBuilder(context.applicationContext, ToolDatabase::class.java, name)
                .addMigrations(*MIGRATIONS)
            openHelperFactory?.let(builder::openHelperFactory)
            return builder.build()
        }
    }
}
