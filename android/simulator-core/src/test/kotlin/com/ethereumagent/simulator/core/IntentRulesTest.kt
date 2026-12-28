package com.ethereumagent.simulator.core

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.FeeParameters
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class IntentRulesTest {
    @Test
    fun desktopCanonicalFixtureMatches() {
        val intent = ExecutionIntent(
            version = "1",
            requestId = "example-native-transfer",
            chainId = 31337,
            account = ExecutionAccount("eoa", "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"),
            steps = listOf(
                NativeTransferStep(
                    kind = "native_transfer",
                    to = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
                    value = "1000000000000000000",
                    data = "0x",
                ),
            ),
        )
        // Hashing stays desktop compatible even though this local chain is not executable on mobile.
        assertEquals(
            "0xb375940b225919bd55c819ea31ba1c96a3abc4432ed561b3ae75cd114282c563",
            IntentRules.hash(intent),
        )
    }

    @Test
    fun rejectsUnsupportedShapesAndPartialNonceSequence() {
        val base = validIntent()
        assertInvalid(base.copy(account = base.account.copy(type = "simple")))
        assertInvalid(base.copy(steps = base.steps.map { it.copy(data = "0x1234") }))
        assertInvalid(base.copy(steps = base.steps.mapIndexed { index, step -> step.copy(nonce = if (index == 0) "7" else null) }))
        assertInvalid(base.copy(steps = base.steps.mapIndexed { index, step -> step.copy(nonce = (7 + index * 2).toString()) }))
        assertInvalid(base.copy(steps = base.steps.map { it.copy(fees = FeeParameters("1", "2")) }))
    }

    @Test
    fun strictDecoderRejectsUnknownFields() {
        val json = """{"version":"1","requestId":"x","chainId":1,"account":{"type":"eoa","address":"0x1000000000000000000000000000000000000000"},"steps":[{"kind":"native_transfer","to":"0x2000000000000000000000000000000000000000","value":"1","data":"0x","unknown":true}]}"""
        assertThrows(Exception::class.java) { Json.decodeFromString<ExecutionIntent>(json) }
    }

    private fun validIntent() = ExecutionIntent(
        "1",
        "test",
        1,
        ExecutionAccount("eoa", "0x1000000000000000000000000000000000000000"),
        listOf(
            NativeTransferStep("native_transfer", "0x2000000000000000000000000000000000000000", "1", "0x", nonce = "7"),
            NativeTransferStep("native_transfer", "0x3000000000000000000000000000000000000000", "2", "0x", nonce = "8"),
        ),
    )

    private fun assertInvalid(intent: ExecutionIntent) {
        val error = assertThrows(SimulatorException::class.java) { IntentRules.validate(intent) }
        assertEquals(SimulatorErrorCode.INVALID_INTENT, error.code)
    }
}
