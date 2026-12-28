package com.ethereumagent.simulator.revm

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.SnapshotAccount
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RevmNativeEngineInstrumentedTest {
    @Test
    fun loadsExecutesClosesAndRejectsStaleSession() {
        // ── Install the Android log bridge so all SIM_* tags appear in logcat ──
        AndroidSimulatorLoggerBridge.install()

        runBlocking {
            val engine = RevmNativeEngine()
            assertEquals("revm-43.0.3", engine.version)
            val session = engine.open(snapshot(), intent())

            val first = session.runStep(1)
            val second = session.runStep(2)
            assertEquals("success", first.status)
            assertEquals("8", first.senderNonceAfter)
            assertEquals("8", second.senderNonceBefore)
            assertEquals("9", second.senderNonceAfter)

            val handleField = session.javaClass.getDeclaredField("handle").apply { isAccessible = true }
            val staleHandle = handleField.getLong(session)
            session.close()
            session.close()
            assertTrue(NativeRevmBridge.nativeRunStep(staleHandle, 2).contains("SESSION_INVALID"))
            assertThrows(SimulatorException::class.java) {
                runBlocking { session.runStep(2) }
            }
        }
    }

    /** Kotlin-only step metadata must not reach the Rust parser, which rejects unknown fields. */
    @Test
    fun deploymentStepMetadataStaysOnTheKotlinSide() {
        val engine = RevmNativeEngine()
        val deployment = intent().copy(steps = listOf(
            NativeTransferStep("native_transfer", RECIPIENT, "1", "0x", deployment = true),
            NativeTransferStep("native_transfer", RECIPIENT, "2", "0x", createdByPriorStep = 1, deployment = true),
        ))
        runBlocking {
            val session = engine.open(snapshot(), deployment)
            assertEquals("success", session.runStep(1).status)
            assertEquals("success", session.runStep(2).status)
            session.close()
        }
    }

    @Test
    fun contractExecutionReadsPinnedStorageAndReturnsResult() = runBlocking {
        val engine = RevmNativeEngine()
        val source = snapshot()
        // SLOAD(0), then return the word.
        val state = source.copy(accounts = source.accounts.map {
            if (it.address == RECIPIENT) it.copy(code = "0x60005460005260206000f3") else it
        })
        val call = intent().copy(steps = listOf(NativeTransferStep("contract_call", RECIPIENT, "0", "0x12345678", gas = "100000")))
        var storageReads = 0
        engine.openFork(state, call) { method, key, slot ->
            when (method) {
                "eth_getStorageAt" -> {
                    assertEquals(RECIPIENT, key)
                    assertEquals("0x0", slot)
                    storageReads++
                    "0x" + "2a".padStart(64, '0')
                }
                "eth_getCode" -> "0x"
                "eth_getBalance", "eth_getTransactionCount" -> "0x0"
                else -> error("Unexpected fork read $method")
            }
        }.use { fork ->
            val report = fork.runStep(1)
            assertEquals("success", report.status)
            assertEquals("0x" + "2a".padStart(64, '0'), report.output)
            assertEquals(1, storageReads)
        }
    }

    private fun intent() = ExecutionIntent(
        version = "1",
        requestId = "instrumentation",
        chainId = 1,
        account = ExecutionAccount("eoa", SENDER),
        steps = listOf(
            NativeTransferStep("native_transfer", RECIPIENT, "1", "0x"),
            NativeTransferStep("native_transfer", RECIPIENT, "2", "0x"),
        ),
    )

    private fun snapshot() = ChainSnapshot(
        pinnedBlock = PinnedBlock(
            chainId = 1,
            number = "24000000",
            hash = "0x" + "11".repeat(32),
            timestamp = "1800000000",
            baseFeePerGas = "1000000000",
            spec = "OSAKA",
        ),
        gasLimit = "30000000",
        beneficiary = "0x00000000000000000000000000000000000000aa",
        prevrandao = "0x" + "22".repeat(32),
        priorityFeePerGas = "1000000000",
        accounts = listOf(
            SnapshotAccount(SENDER, "1000000000000000", "7", "0x"),
            SnapshotAccount(RECIPIENT, "0", "0", "0x"),
        ),
    )

    private companion object {
        const val SENDER = "0x1000000000000000000000000000000000000000"
        const val RECIPIENT = "0x2000000000000000000000000000000000000000"
    }
}
