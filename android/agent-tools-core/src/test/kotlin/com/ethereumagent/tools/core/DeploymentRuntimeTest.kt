package com.ethereumagent.tools.core

import java.math.BigInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DeploymentRuntimeTest {
    private val factory = DeploymentFactory("0x1234567890123456789012345678901234567890", "0x" + "0".repeat(64))
    private val sender = "0x" + "42".padStart(40, '0')

    @Test fun createsCallerBoundDeterministicAddressAndCalldata() {
        val first = DeploymentRuntime.deployStep(1, "artifact-1", factory, sender, "0x60006000")
        val repeated = DeploymentRuntime.deployStep(1, "artifact-1", factory, sender, "0x60006000")
        val differentCaller = DeploymentRuntime.deployStep(1, "artifact-1", factory, "0x" + "43".padStart(40, '0'), "0x60006000")

        assertEquals("0xeb5b6a09f858e5ca3ba651bc67fbaeeac02e02c0", first.deployment?.predictedAddress)
        assertEquals(first, repeated)
        assertNotEquals(first.deployment?.predictedAddress, differentCaller.deployment?.predictedAddress)
        assertEquals("0", first.value)
        assertEquals(factory.address, first.to)
    }

    @Test fun policyBlocksAnExplicitlyBlockedPredictedAddress() {
        val step = DeploymentRuntime.deployStep(1, "artifact-1", factory, sender, "0x60006000")
        val rules = TransactionPolicy(TransferPolicy(
            allowContractCalls = true,
            blockedRecipients = setOf(requireNotNull(step.deployment?.predictedAddress)),
        ))
        assertEquals("RECIPIENT_BLOCKED", rules.pre(step, BigInteger.ZERO))
    }

    @Test fun firstUseBootstrapsTheBundledFactoryThroughThePinnedSingleton() {
        val initCode = "0x60006000"
        val bundled = DeploymentRuntime.bundledFactory(initCode, factory.codeHash)
        val step = DeploymentRuntime.bootstrapFactoryStep("artifact-1", initCode, factory.codeHash)
        val evidence = requireNotNull(step.deployment)

        assertEquals("0xce0042b868300000d44a59004da54a005ffdcf9f", step.to)
        assertTrue(step.data.startsWith("0x4af63f02"))
        assertEquals(bundled.address, evidence.predictedAddress)
        assertEquals(bundled.codeHash, evidence.deployedCodeHash)
        assertNotEquals(bundled.address, DeploymentRuntime.bundledFactory("0x60016000", factory.codeHash).address)
    }
}
