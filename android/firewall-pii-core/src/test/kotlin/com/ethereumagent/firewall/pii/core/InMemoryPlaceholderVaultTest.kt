package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.VaultEntry
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InMemoryPlaceholderVaultTest {
    @Test fun revealReturnsTheValueBehindAPlaceholderInTheSameSession() = runTest {
        val vault = InMemoryPlaceholderVault()
        val placeholder = vault.resolve("s1", "val", "0.5")
        assertEquals("<Placeholder_val_1>", placeholder)
        assertEquals(VaultEntry("val", "0.5"), vault.reveal("s1", placeholder))
    }

    @Test fun revealIsSessionScopedAndForgetsClearedSessions() = runTest {
        val vault = InMemoryPlaceholderVault()
        val placeholder = vault.resolve("s1", "address", "0xabc")
        assertNull(vault.reveal("s2", placeholder))
        vault.clear("s1")
        assertNull(vault.reveal("s1", placeholder))
    }

    @Test fun revealReturnsTheOriginalTextNotTheNormalizedKey() = runTest {
        val redactor = CompositePiiRedactor(listOf(EthereumAddressDetector()), InMemoryPlaceholderVault().also { vault = it })
        val result = redactor.redact("s1", "send to 0x000000000000000000000000000000000000dEaD please")
        val placeholder = result.replacements.single().placeholder
        assertEquals("0x000000000000000000000000000000000000dEaD", vault.reveal("s1", placeholder)?.value)
    }

    private lateinit var vault: InMemoryPlaceholderVault

    @Test fun repeatedValuesReuseOnePlaceholder() = runTest {
        val vault = InMemoryPlaceholderVault()
        assertEquals(vault.resolve("s1", "val", "2"), vault.resolve("s1", "val", "2"))
        assertEquals("<Placeholder_val_2>", vault.resolve("s1", "val", "3"))
        assertEquals("3", vault.reveal("s1", "<Placeholder_val_2>")?.value)
    }
}
