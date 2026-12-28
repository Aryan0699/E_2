package com.ethereumagent.agent.testclient

import android.content.Context
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.ModelStatus
import com.ethereumagent.firewall.contract.RevealRequest
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** The input firewall bundled into this APK: no separate daemon app, same redaction rules. */
@RunWith(AndroidJUnit4::class)
class InputFirewallDeviceTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val address = "0x4B2e8c71D0a5F3b92E6c1d47A0bE9f3C5d2e19aF"
    private val seed = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    private val key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"

    @Test fun apkIsStandalone() {
        val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
        assertFalse(info.requestedPermissions.orEmpty().any { it.contains("firewall.permission") })
    }

    @Test fun rulesRedactAddressesAmountsEnsHashesAndSecrets() = runBlocking {
        val firewall = InProcessFirewall(context)
        try {
            val text = "Send 0.25 eth to $address and pay vitalik.eth, tx 0x$key, my seed is $seed and pk 0x$key"
            val response = withTimeout(300_000) { firewall.process(FirewallRequest("r1", "device-test", text)) }
            assertNull(response.error)
            val out = response.processedText!!
            println("FIREWALL_TEST redacted=$out categories=${response.entities.map { it.category }}")
            for (raw in listOf(address, "0.25", "vitalik.eth", key, "abandon")) assertFalse("leaked $raw", out.contains(raw, ignoreCase = true))
            val categories = response.entities.map { it.category }.toSet()
            assertTrue(categories.containsAll(setOf("address", "val", "ens", "secret")))
            // Addresses are revealed to tools; wallet secrets never are.
            val addressRef = response.entities.first { it.category == "address" }.placeholder
            assertEquals(address, firewall.reveal(RevealRequest("r2", "device-test", addressRef)).value)
            val secretRef = response.entities.first { it.category == "secret" }.placeholder
            val secret = firewall.reveal(RevealRequest("r3", "device-test", secretRef))
            assertFalse(secret.found); assertNull(secret.value)
        } finally { firewall.close() }
    }

    @Test fun onDeviceModelLoadsAndRedactsPersonalData() = runBlocking {
        val firewall = InProcessFirewall(context)
        try {
            val text = "My name is John Smith, email john.smith@example.com, phone +1 415 555 0134"
            val response = withTimeout(600_000) { firewall.process(FirewallRequest("r4", "device-test-2", text)) }
            println("FIREWALL_TEST model=${response.modelStatus} error=${response.error} redacted=${response.processedText} sources=${response.entities.map { it.source + ":" + it.category }}")
            assertNull(response.error)
            assertEquals(ModelStatus.READY, response.modelStatus)
            val out = assertNotNull(response.processedText).let { response.processedText!! }
            assertFalse(out.contains("john.smith@example.com"))
            assertTrue(response.entities.isNotEmpty())
        } finally { firewall.close() }
    }
}
