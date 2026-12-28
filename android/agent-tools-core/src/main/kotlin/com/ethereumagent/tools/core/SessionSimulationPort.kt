package com.ethereumagent.tools.core

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SessionSimulator
import com.ethereumagent.simulator.contract.ReplayableSessionSimulator
import com.ethereumagent.simulator.contract.SimulationReplay
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.contract.SimulatorStage

/**
 * [SimulationPort] over the simulator's session API. One call = one session = one fresh fork:
 * every step of the intent runs in order on that fork (step N sees steps 1..N-1), and the session
 * is closed afterwards, so the next simulation (next prompt, or another chat) starts from a new
 * snapshot. Concurrent calls get independent sessions.
 */
class SessionSimulationPort(
    private val simulator: SessionSimulator,
    /** The simulator config for a chain, or null when no RPC is configured for it. */
    private val config: (chainId: Long) -> SimulatorConfig?,
    /**
     * Gas LIMIT simulated for steps that do not set one. The simulator's own default (21,000) is too
     * low on Amsterdam-spec chains (Sepolia today), whose state-gas rules charge more even for a plain
     * transfer. A limit only caps the simulation: reported costs use the gas actually used, and the
     * wallet estimates its own gas when sending.
     */
    private val defaultGasLimit: Long = 1_000_000,
) : ReplaySimulationPort {
    override fun replay(chainId: Long): SimulationReplay {
        val replayable = simulator as? ReplayableSessionSimulator
            ?: throw SimulatorException(SimulatorErrorCode.STATE_READ_FAILED, SimulatorStage.SNAPSHOT, false, "Pinned replay is unavailable.")
        val replay = replayable.replay(settings(chainId))
        return SimulationReplay { intent -> replay.open(withGasLimits(intent)) }
    }

    override suspend fun simulate(intent: ExecutionIntent): SimulationReport {
        val session = simulator.openSession(withGasLimits(intent), settings(intent.chainId))
        try {
            var report: SimulationReport? = null
            for (index in 1..session.stepCount) {
                report = session.runStep(index)
                if (!report.outcome.allSucceeded) break // the session stops after a rejected step
            }
            return report ?: throw SimulatorException(SimulatorErrorCode.INVALID_INTENT, SimulatorStage.VALIDATION, false, "The intent has no steps.")
        } finally {
            session.close()
        }
    }

    private fun settings(chainId: Long) = config(chainId)
        ?: throw SimulatorException(SimulatorErrorCode.UNSUPPORTED_CHAIN, SimulatorStage.VALIDATION, false, "No RPC is configured for this chain.")

    private fun withGasLimits(intent: ExecutionIntent) = intent.copy(
        steps = intent.steps.map { if (it.gas == null) it.copy(gas = defaultGasLimit.toString()) else it },
    )
}
