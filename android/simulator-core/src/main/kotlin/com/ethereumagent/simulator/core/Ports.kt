package com.ethereumagent.simulator.core

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import kotlinx.serialization.Serializable

interface ChainStateProvider {
    suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig): ChainSnapshot
}

interface PinnedChainStateProvider : ChainStateProvider {
    suspend fun fetchPinnedSnapshot(
        intent: ExecutionIntent,
        config: SimulatorConfig,
        original: ChainSnapshot,
    ): ChainSnapshot
}

fun interface ForkStateReader {
    /** Read state at the session’s pinned block. Any missing or unavailable data must fail the fork. */
    suspend fun read(method: String, addressOrNumber: String, slot: String?): String
}

interface ForkChainStateProvider : PinnedChainStateProvider {
    fun forkReader(config: SimulatorConfig, block: PinnedBlock): ForkStateReader
}

interface NativeSessionEngine {
    suspend fun open(snapshot: ChainSnapshot, intent: ExecutionIntent): NativeEngineSession
    suspend fun openFork(snapshot: ChainSnapshot, intent: ExecutionIntent, state: ForkStateReader): NativeEngineSession =
        throw com.ethereumagent.simulator.contract.SimulatorException(
            com.ethereumagent.simulator.contract.SimulatorErrorCode.STATE_READ_FAILED,
            com.ethereumagent.simulator.contract.SimulatorStage.NATIVE_OPEN, false, "Contract fork is unavailable",
        )
}

interface NativeEngineSession : AutoCloseable {
    suspend fun runStep(stepIndex: Int): NativeStepFacts
    override fun close()
}

@Serializable
data class ChainSnapshot(
    val pinnedBlock: PinnedBlock,
    val gasLimit: String,
    val beneficiary: String,
    val prevrandao: String? = null,
    val priorityFeePerGas: String,
    val accounts: List<SnapshotAccount>,
)

@Serializable
data class SnapshotAccount(
    val address: String,
    val balance: String,
    val nonce: String,
    val code: String,
)

@Serializable
data class NativeStepFacts(
    val index: Int,
    val status: String,
    val reasonCode: String? = null,
    val gasUsed: String,
    val effectiveGasPrice: String,
    val gasLimit: String,
    val maxFeePerGas: String,
    val senderBalanceBefore: String,
    val senderBalanceAfter: String,
    val senderNonceBefore: String,
    val senderNonceAfter: String,
    val recipientBalanceBefore: String,
    val recipientBalanceAfter: String,
    val durationMs: Long,
    val maxPriorityFeePerGas: String? = null,
    val output: String? = null,
    val logs: List<com.ethereumagent.simulator.contract.SimulationLog> = emptyList(),
)
