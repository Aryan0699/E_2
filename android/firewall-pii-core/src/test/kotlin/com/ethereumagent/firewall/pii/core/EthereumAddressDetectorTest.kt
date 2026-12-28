package com.ethereumagent.firewall.pii.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class EthereumAddressDetectorTest {
    private val detector = EthereumAddressDetector()

    @Test fun `tier one always detects prefixed address and warns on bad mixed checksum`() = runBlocking {
        val spans = detector.detect("send to 0x52908400098527886E0F7030069857D2E4169Ee7")
        assertEquals(1, spans.size)
        assertEquals("address_regex_tier_1", spans.single().source)
        assertEquals("INVALID_EIP55_CHECKSUM", spans.single().warning)
    }

    @Test fun `tier two accepts valid mixed-case checksum without prefix`() = runBlocking {
        val address = "5AEDA56215b167893e80B4fE645BA6d5Bab767DE"
        assertTrue(Eip55.isValid(address))
        val spans = detector.detect(address)
        assertEquals("address_regex_tier_2", spans.single().source)
    }

    @Test fun `tier two rejects invalid mixed-case checksum without prefix`() = runBlocking {
        assertTrue(detector.detect("52908400098527886E0F7030069857D2E4169Ee7").isEmpty())
    }

    @Test fun `tier three requires nearby crypto context`() = runBlocking {
        val address = "de709f2102306220921060314715629080e2fb77"
        assertEquals(1, detector.detect("send eth to $address").size)
        assertTrue(detector.detect("unrelated reference $address in a document").isEmpty())
    }
}
