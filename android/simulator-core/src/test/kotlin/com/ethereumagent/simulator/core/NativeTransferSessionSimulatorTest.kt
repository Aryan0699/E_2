package com.ethereumagent.simulator.core

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeTransferSessionSimulatorTest {
    @Test
    fun reportsAreCumulativeAndUseCutIntentHashes() = runBlocking {
        val intent = intent()
        val simulator = NativeTransferSessionSimulator(FakeProvider(snapshot()), FakeEngine())
        val session = simulator.openSession(intent, SimulatorConfig("https://unused.invalid", 1))

        val first = session.runStep(1)
        val second = session.runStep(2)

        assertEquals(IntentRules.hash(intent.copy(steps = intent.steps.take(1))), first.intentHash)
        assertEquals(IntentRules.hash(intent), second.intentHash)
        assertEquals(1, first.steps.size)
        assertEquals(2, second.steps.size)
        assertEquals("84000000000000", second.gas.estimated)
        assertEquals("126000000000000", second.gas.maximum)
        assertEquals("-84000000000003", second.accountState.native.change)
        assertTrue(second.checks.stateRestored)
    }

    @Test
    fun outOfOrderRepeatedAndClosedCallsAreSessionInvalid() = runBlocking {
        val simulator = NativeTransferSessionSimulator(FakeProvider(snapshot()), FakeEngine())
        val session = simulator.openSession(intent(), SimulatorConfig("https://unused.invalid", 1))
        assertSessionInvalid { runBlocking { session.runStep(2) } }
        session.runStep(1)
        assertSessionInvalid { runBlocking { session.runStep(1) } }
        session.close()
        session.close()
        assertSessionInvalid { runBlocking { session.runStep(2) } }
    }

    private fun assertSessionInvalid(block: () -> Unit) {
        val error = assertThrows(SimulatorException::class.java, block)
        assertEquals(SimulatorErrorCode.SESSION_INVALID, error.code)
    }

    private fun intent() = ExecutionIntent(
        "1", "session-test", 1, ExecutionAccount("eoa", SENDER),
        listOf(
            NativeTransferStep("native_transfer", RECIPIENT, "1", "0x"),
            NativeTransferStep("native_transfer", RECIPIENT, "2", "0x"),
        ),
    )

    private fun snapshot() = ChainSnapshot(
        PinnedBlock(1, "100", "0x" + "11".repeat(32), "1700000000", "1000000000", "OSAKA"),
        "30000000",
        "0x00000000000000000000000000000000000000aa",
        "0x" + "22".repeat(32),
        "1000000000",
        listOf(
            SnapshotAccount(SENDER, "1000000000000000", "7", "0x"),
            SnapshotAccount(RECIPIENT, "0", "0", "0x"),
        ),
    )

    private class FakeProvider(private val snapshot: ChainSnapshot) : ChainStateProvider {
        override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig) = snapshot
    }

    private class FakeEngine : NativeSessionEngine {
        override suspend fun open(snapshot: ChainSnapshot, intent: ExecutionIntent): NativeEngineSession = object : NativeEngineSession {
            private var next = 1
            override suspend fun runStep(stepIndex: Int): NativeStepFacts {
                check(stepIndex == next)
                val beforeBalance = if (next == 1) "1000000000000000" else "957999999999999"
                val afterBalance = if (next == 1) "957999999999999" else "915999999999997"
                return NativeStepFacts(
                    index = next++, status = "success", gasUsed = "21000", effectiveGasPrice = "2000000000",
                    gasLimit = "21000", maxFeePerGas = "3000000000", senderBalanceBefore = beforeBalance,
                    senderBalanceAfter = afterBalance, senderNonceBefore = (6 + next).toString(),
                    senderNonceAfter = (7 + next).toString(), recipientBalanceBefore = "0", recipientBalanceAfter = "1", durationMs = 1,
                )
            }
            override fun close() = Unit
        }
    }

    private companion object {
        const val SENDER = "0x1000000000000000000000000000000000000000"
        const val RECIPIENT = "0x2000000000000000000000000000000000000000"
    }
}
