package com.ethereumagent.tools.storage

import androidx.room.Entity
import androidx.room.ColumnInfo
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(tableName = "tool_contract_references", primaryKeys = ["name"])
data class ContractReferenceEntity(val name: String, val address: String)

@Entity(
    tableName = "tool_resolutions",
    primaryKeys = ["userId", "sessionId", "placeholder", "tag"],
    indices = [Index(value = ["userId", "sessionId", "resolvedPlaceholder"], unique = true)],
)
data class ResolutionEntity(
    val userId: String, val sessionId: String, val placeholder: String, val tag: String,
    val value: String, val resolvedPlaceholder: String, val resolver: String,
)

@Entity(
    tableName = "tool_calculations",
    primaryKeys = ["userId", "sessionId", "reference"],
    indices = [Index(value = ["userId", "sessionId", "createdAtMs"])],
)
data class CalculationEntity(
    val userId: String, val sessionId: String, val reference: String,
    val value: String, val expression: String, val createdAtMs: Long,
)

/** The per-prompt transaction proposal ("big JSON"). [stepsJson] holds raw addresses and wei: host-only. */
@Entity(
    tableName = "tool_proposals",
    primaryKeys = ["proposalId"],
    indices = [Index(value = ["userId", "sessionId", "createdAtMs"]), Index(value = ["userId", "sessionId", "promptId"])],
)
data class ProposalEntity(
    val proposalId: String, val userId: String, val sessionId: String, val promptId: String,
    val chainId: Long, val stepsJson: String, val status: String,
    val createdAtMs: Long, val updatedAtMs: Long,
)

/** One simulation of a proposal. A passed simulation carries the ticket that authorizes execution. */
@Entity(
    tableName = "tool_simulations",
    primaryKeys = ["simulationId"],
    indices = [Index(value = ["userId", "sessionId", "createdAtMs"]), Index(value = ["ticketId"], unique = true)],
)
data class SimulationEntity(
    val simulationId: String, val proposalId: String, val userId: String, val sessionId: String, val promptId: String,
    val account: String, val chainId: Long, val blockNumber: String?, val intentHash: String?,
    val status: String, val failedStep: Int?, val reasonCode: String?, val reportJson: String?,
    val ticketId: String?, val ticketStatus: String?, val ticketExpiresAtMs: Long?,
    val createdAtMs: Long,
    val policyRevision: Long?,
    @ColumnInfo(defaultValue = "'[]'") val stepDecisionsJson: String,
    val contractCheckJson: String? = null,
)

/** The outcome and policy status of one execution step. */
@Entity(
    tableName = "tool_execution_steps",
    primaryKeys = ["ticketId", "stepIndex"],
    indices = [Index(value = ["userId", "sessionId", "ticketId"]), Index(value = ["userId", "status"])],
)
data class ExecutionStepEntity(
    val ticketId: String, val stepIndex: Int, val simulationId: String, val proposalId: String,
    val userId: String, val sessionId: String, val recipient: String, val value: String,
    val status: String, val policyStatus: String, val txHash: String?, val errorCode: String?,
    val updatedAtMs: Long,
    /** Reconciliation evidence: the sender's pending nonce and the chain head before the wallet was asked. */
    val nonceBefore: String?, val blockBefore: String?,
    val attemptedAtMs: Long?,
    @ColumnInfo(defaultValue = "'0x'") val data: String = "0x",
)

@Entity(tableName = "transfer_policies", primaryKeys = ["userId", "wallet", "chainId"])
data class TransferPolicyEntity(
    val userId: String,
    val wallet: String,
    val chainId: Long,
    val revision: Long,
    val iv: ByteArray,
    val ciphertext: ByteArray,
)

@Entity(tableName = "policy_passphrase")
data class PolicyPassphraseEntity(
    @PrimaryKey val id: Int = 1,
    val version: Int,
    val salt: ByteArray,
    val verifier: ByteArray,
    /** Wrong passphrases in a row; reset by a correct one. Drives the lockout. */
    @ColumnInfo(defaultValue = "0") val failedAttempts: Int = 0,
    /** Wall-clock time until which every passphrase check is refused without being evaluated. */
    @ColumnInfo(defaultValue = "0") val lockedUntilMs: Long = 0,
    /** Time of the last wrong passphrase; a clock set back before it keeps the lockout. */
    @ColumnInfo(defaultValue = "0") val lastFailureMs: Long = 0,
)

/**
 * Firewall placeholders issued in a chat (`<Placeholder_address_3>` → value). Persisted so a
 * placeholder number is never issued twice in one chat, not even after the app restarts: chat
 * history and the tools' resolution cache keep referring to the earlier value.
 *
 * [valueKey] is the de-duplication key. For categories that must never be revealed (wallet
 * secrets) it is a SHA-256 digest and [originalValue] is null: the secret itself is not stored.
 */
@Entity(
    tableName = "firewall_placeholders",
    primaryKeys = ["sessionId", "placeholder"],
    indices = [
        Index(value = ["sessionId", "category", "valueKey"], unique = true),
        Index(value = ["sessionId", "category", "number"], unique = true),
    ],
)
data class FirewallPlaceholderEntity(
    val sessionId: String,
    val placeholder: String,
    val category: String,
    val number: Int,
    val valueKey: String,
    val originalValue: String?,
    val createdAtMs: Long,
)

/**
 * Raw chat transcript, for showing and reloading a chat to its owner. It is never sent to the LLM.
 * [content] is what the user typed, or the assistant answer with references rehydrated;
 * [redactedContent] is the same message as the LLM saw or wrote it.
 */
@Entity(
    tableName = "agent_chat_messages",
    indices = [Index(value = ["userId", "sessionId", "id"]), Index(value = ["promptId"])],
)
data class AgentChatMessageEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val userId: String, val sessionId: String, val promptId: String,
    val role: String, val content: String, val redactedContent: String?, val status: String?,
    val createdAtMs: Long,
)

/**
 * Redacted LLM exchange and local trace rows, ordered by [seq] within each prompt.
 * Negative sequence numbers are reserved for firewall diagnostics and excluded from LLM history.
 */
@Entity(
    tableName = "agent_context_messages",
    indices = [Index(value = ["userId", "sessionId", "id"]), Index(value = ["promptId", "seq"])],
)
data class AgentContextMessageEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val userId: String, val sessionId: String, val promptId: String, val seq: Int,
    val role: String, val content: String?, val toolCallsJson: String?, val toolCallId: String?, val toolName: String?,
    val createdAtMs: Long,
)

/** One row per chat session of a user, derived from [AgentChatMessageEntity]. */
data class AgentSessionRow(
    val sessionId: String, val title: String?, val messageCount: Int,
    val startedAtMs: Long, val lastActivityMs: Long,
)

@Entity(tableName = "tool_swap_continuations", indices = [Index(value = ["userId", "pending"])])
data class SwapContinuationEntity(
    @PrimaryKey val approvalTicketId: String,
    val userId: String,
    val sessionId: String,
    val pending: Boolean,
    val payload: String,
)
