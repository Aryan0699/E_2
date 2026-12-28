package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CredentialDetectorsTest {
    private val key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318"
    private val seed = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    private fun redactor(vararg extra: PiiDetector) = CompositePiiRedactor(
        listOf(SecretDetector(), HashDetector(), EnsNameDetector(), EthereumAddressDetector(), CryptoValueDetector(), *extra),
        InMemoryPlaceholderVault(),
    )

    private fun out(text: String, vararg extra: PiiDetector) = runBlocking { redactor(*extra).redact("s", text).processedText }

    @Test fun privateKeysAndSeedPhrasesAreSecrets() {
        assertEquals("my private key is <Placeholder_secret_1>", out("my private key is 0x$key"))
        assertEquals("pk: <Placeholder_secret_1>", out("pk: 0x$key"))
        assertEquals("here <Placeholder_secret_1> ok", out("here $key ok")) // no 0x prefix: not a tx hash
        assertEquals("seed: <Placeholder_secret_1>", out("seed: $seed"))
        assertEquals("<Placeholder_secret_1>", out(seed.uppercase())) // case-insensitive
    }

    @Test fun ordinaryTextIsNotASeedPhrase() {
        val eleven = seed.split(" ").take(11).joinToString(" ")
        assertEquals(eleven, out(eleven))
        assertEquals("please check my balance and send all of it to my brother today", out("please check my balance and send all of it to my brother today"))
    }

    @Test fun hashesAndEnsNamesAreResolvableCategories() {
        assertEquals("tx <Placeholder_hash_1> status?", out("tx 0x$key status?"))
        assertEquals("pay <Placeholder_ens_1> and <Placeholder_ens_2>", out("pay vitalik.eth and Pay.Alice.ETH"))
        assertEquals("send 1 eth", out("send 1 eth").replace("<Placeholder_val_1>", "1"))
    }

    @Test fun amountsInEveryCommonForm() {
        listOf("send .5 eth", "send 1 ether", "send 1000000 wei", "gas 3 gwei", "send 5e-3 eth", "send \$100 now", "send 1,000.5 USDC", "send 0.5eth").forEach {
            assertTrue("$it → ${out(it)}", out(it).contains("<Placeholder_val_1>"))
        }
        assertEquals("send <Placeholder_val_1> eth", out("send 5e-3 eth")) // whole number, not "5e-<…>"
        assertEquals("block 12345 has 7 txs", out("block 12345 has 7 txs")) // plain numbers stay
    }

    @Test fun modelSpansCoverWholeWords() {
        val subword = object : PiiDetector { // like the model tagging "भे" inside "भेजो"
            override suspend fun detect(text: String) = listOf(DetectedSpan(text.indexOf("भे"), text.indexOf("भे") + 2, "person", "model"))
        }
        assertEquals("<Placeholder_person_1>", out("भेजो", subword))
    }

    @Test fun secretsAreNeverRevealable() {
        assertTrue(SecretDetector.CATEGORY in NON_REVEALABLE_CATEGORIES)
        assertFalse("hash" in NON_REVEALABLE_CATEGORIES)
        assertEquals(2048, SecretDetector.BIP39.size)
    }
}
