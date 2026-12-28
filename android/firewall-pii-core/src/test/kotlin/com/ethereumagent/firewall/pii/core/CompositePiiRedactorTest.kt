package com.ethereumagent.firewall.pii.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class CompositePiiRedactorTest {
    @Test fun `redacts amount and address with required placeholder form`() = runBlocking {
        val redactor = CompositePiiRedactor(
            listOf(EthereumAddressDetector(), CryptoValueDetector()),
            InMemoryPlaceholderVault(),
        )
        val result = redactor.redact(
            "session",
            "Send 1.25 eth to 0xde709f2102306220921060314715629080e2fb77",
        )
        assertEquals("Send <Placeholder_val_1> eth to <Placeholder_address_1>", result.processedText)
    }

    @Test fun `same session reuses normalized values`() = runBlocking {
        val redactor = CompositePiiRedactor(listOf(CryptoValueDetector()), InMemoryPlaceholderVault())
        assertEquals("Send <Placeholder_val_1> eth", redactor.redact("s", "Send 2 eth").processedText)
        assertEquals("Again <Placeholder_val_1> ETH", redactor.redact("s", "Again 2 ETH").processedText)
    }
}
