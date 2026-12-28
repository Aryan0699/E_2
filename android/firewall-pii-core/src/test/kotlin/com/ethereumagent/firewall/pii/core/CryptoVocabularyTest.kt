package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CryptoVocabularyTest {
    /** Mimics the PII model: labels the given substrings as PERSON. */
    private class FakeModel(private vararg val names: String) : PiiDetector {
        override suspend fun detect(text: String) = names.flatMap { name ->
            Regex(Regex.escape(name), RegexOption.IGNORE_CASE).findAll(text).map { DetectedSpan(it.range.first, it.range.last + 1, "person", "model") }.toList()
        }
    }

    private fun redactor(vararg names: String) =
        CompositePiiRedactor(listOf(EthereumAddressDetector(), CryptoValueDetector(), FakeModel(*names)), InMemoryPlaceholderVault())

    @Test fun networkNamesAreNotRedactedEvenWhenTheModelSplitsThem() = runBlocking {
        val r = redactor("sep", "Sepolia", "sepolianetwork", "Arbitrum", "MetaMask")
        assertEquals("sepolia balance", r.redact("s", "sepolia balance").processedText) // model flagged only "sep"
        assertEquals("what is my balance on Sepolia", r.redact("s", "what is my balance on Sepolia").processedText)
        assertEquals("sepolianetwork", r.redact("s", "sepolianetwork").processedText)
        assertEquals("bridge to Arbitrum from MetaMask", r.redact("s", "bridge to Arbitrum from MetaMask").processedText)
    }

    @Test fun realNamesAndValuesAreStillRedacted() = runBlocking {
        val r = redactor("Alice", "Sepolia")
        assertEquals(
            "send <Placeholder_val_1> eth to <Placeholder_person_1> on Sepolia",
            r.redact("s", "send 0.5 eth to Alice on Sepolia").processedText,
        )
    }

    @Test fun aModelSpanIsSplitAroundNetworkNames() = runBlocking {
        val r = redactor("batao sepolia pe")
        assertEquals("mere wallet ka balance <Placeholder_person_1> sepolia <Placeholder_person_2>", r.redact("s", "mere wallet ka balance batao sepolia pe").processedText)
        // Each part is its own value, even when the model gave the whole span a normalized form.
        val normalizing = CompositePiiRedactor(listOf(object : PiiDetector {
            override suspend fun detect(text: String) = listOf(DetectedSpan(text.indexOf("batao"), text.indexOf("batao") + 16, "person", "model", normalizedValue = "batao sepolia pe"))
        }), InMemoryPlaceholderVault())
        assertEquals("<Placeholder_person_1> sepolia <Placeholder_person_2>", normalizing.redact("t", "batao sepolia pe").processedText)
    }

    @Test fun vocabularyRules() {
        listOf("Sepolia", "sepolia-testnet", "ETH", "eth-mainnet", "USDC", "gwei", "basescan", "arbitrum_chain").forEach { assertTrue(it, CryptoVocabulary.isCryptoTerm(it)) }
        listOf("Alice", "Sepp", "Bob", "sepoliax", "Victor").forEach { assertFalse(it, CryptoVocabulary.isCryptoTerm(it)) }
        assertFalse(CryptoVocabulary.coversOnlyCryptoTerms("Alice Sepolia", 0, 13)) // mixed span keeps the name
    }
}
