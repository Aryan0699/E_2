package com.ethereumagent.simulator.contract

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ExecutionIntent(
    val version: String,
    val requestId: String,
    val chainId: Long,
    val account: ExecutionAccount,
    val steps: List<NativeTransferStep>,
)

@Serializable
data class ExecutionAccount(
    val type: String,
    val address: String,
)

@Serializable
data class NativeTransferStep(
    val kind: String,
    val to: String,
    val value: String,
    val data: String,
    val gas: String? = null,
    val fees: FeeParameters? = null,
    val nonce: String? = null,
    val createdByPriorStep: Int? = null,
    val deployment: Boolean = false,
)

@Serializable
data class FeeParameters(
    val maxFeePerGas: String,
    val maxPriorityFeePerGas: String,
)

@Serializable
data class SimulatorConfig(
    val rpcUrl: String,
    val expectedChainId: Long,
    val rpcTimeoutMs: Long = 10_000,
    val overallTimeoutMs: Long = 30_000,
)

@Serializable
data class PinnedBlock(
    val chainId: Long,
    val number: String,
    val hash: String,
    val timestamp: String,
    val baseFeePerGas: String,
    val spec: String,
)

@Serializable
data class SimulationReport(
    val version: String = "1",
    val simulationId: String,
    val requestId: String,
    val intentHash: String,
    val chain: SimulatedChain,
    val account: SimulatedAccount,
    val outcome: SimulationOutcome,
    val steps: List<StepReport>,
    val gas: GasSummary,
    val accountState: AccountStateReport,
    val notices: List<String>,
    val checks: SimulationChecks,
    val durationMs: Long,
)

@Serializable
data class SimulationOutcome(
    val allSucceeded: Boolean,
    val failedStep: Int? = null,
)

@Serializable
data class SimulatedChain(
    val chainId: Long,
    val blockNumber: String,
    val baseFeePerGas: String,
    val blockHash: String? = null,
)

@Serializable
data class SimulatedAccount(
    val type: String,
    val address: String,
)

@Serializable
data class StepReport(
    val index: Int,
    val kind: String = "native_transfer",
    val status: String,
    val reasonCode: String? = null,
    val gasUsed: String,
    val estimatedGasCost: String,
    val maxGasCost: String,
    val gasLimit: String? = null,
    val maxFeePerGas: String? = null,
    val maxPriorityFeePerGas: String? = null,
    val output: String? = null,
    val logs: List<SimulationLog> = emptyList(),
)

@Serializable
data class SimulationLog(val address: String, val topics: List<String>, val data: String)

@Serializable
data class GasSummary(
    val estimated: String,
    val maximum: String,
)

@Serializable
data class AccountStateReport(
    val native: BalanceChange,
    val tokens: List<TokenBalanceChange> = emptyList(),
)

@Serializable
data class BalanceChange(
    val before: String,
    val after: String,
    val change: String,
)

@Serializable
data class TokenBalanceChange(
    val token: String,
    val symbol: String? = null,
    val decimals: Int? = null,
    val before: String,
    val after: String,
    val change: String,
)

@Serializable
data class SimulationChecks(
    val stateRestored: Boolean,
    val balanceChangesExplained: Boolean,
)

@Serializable
enum class SimulatorErrorCode {
    @SerialName("INVALID_INTENT") INVALID_INTENT,
    @SerialName("UNSUPPORTED_CHAIN") UNSUPPORTED_CHAIN,
    @SerialName("CHAIN_MISMATCH") CHAIN_MISMATCH,
    @SerialName("STATE_READ_FAILED") STATE_READ_FAILED,
    @SerialName("ACCOUNT_NOT_EOA") ACCOUNT_NOT_EOA,
    @SerialName("RECIPIENT_NOT_EOA") RECIPIENT_NOT_EOA,
    @SerialName("SESSION_INVALID") SESSION_INVALID,
    @SerialName("EXECUTION_REJECTED") EXECUTION_REJECTED,
    @SerialName("INTERNAL_ERROR") INTERNAL_ERROR,
}

@Serializable
enum class SimulatorStage {
    @SerialName("VALIDATION") VALIDATION,
    @SerialName("SNAPSHOT") SNAPSHOT,
    @SerialName("NATIVE_OPEN") NATIVE_OPEN,
    @SerialName("EXECUTION") EXECUTION,
    @SerialName("SESSION") SESSION,
}

class SimulatorException(
    val code: SimulatorErrorCode,
    val stage: SimulatorStage,
    val retryable: Boolean,
    override val message: String,
    cause: Throwable? = null,
) : Exception(message, cause)
