package com.ethereumagent.simulator.contract

interface SessionSimulator {
    suspend fun openSession(
        intent: ExecutionIntent,
        config: SimulatorConfig,
    ): SimulationSession
}

interface ReplayableSessionSimulator : SessionSimulator {
    /** A proposal-local factory. Each call starts with the same pinned state. */
    fun replay(config: SimulatorConfig): SimulationReplay
}

fun interface SimulationReplay {
    suspend fun open(intent: ExecutionIntent): SimulationSession
}

interface SimulationSession : AutoCloseable {
    val stepCount: Int
    val pinnedBlock: PinnedBlock

    suspend fun runStep(stepIndex: Int): SimulationReport

    override fun close()
}
