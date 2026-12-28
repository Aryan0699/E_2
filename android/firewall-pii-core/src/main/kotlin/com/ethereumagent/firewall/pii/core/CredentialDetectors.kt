package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector

/** Categories whose values the daemon must never reveal, not even to the agent's own tools. */
val NON_REVEALABLE_CATEGORIES = setOf(SecretDetector.CATEGORY)

/**
 * Wallet secrets: private keys and BIP-39 seed phrases. They are redacted as `secret`, which the
 * daemon never reveals, so they reach neither the LLM nor the tools' database.
 *
 * - 64 hex digits next to a key-ish word ("private key", "pk", "secret", …), or without a 0x prefix
 *   (transaction hashes are conventionally 0x-prefixed), are a private key.
 * - 12/15/18/21/24 consecutive words from the BIP-39 English list are a seed phrase.
 */
class SecretDetector : PiiDetector {
    override suspend fun detect(text: String): List<DetectedSpan> {
        val spans = mutableListOf<DetectedSpan>()
        HEX64.findAll(text).forEach { match ->
            val prefixed = match.value.startsWith("0x", ignoreCase = true)
            val before = text.substring(0, match.range.first).takeLast(40).lowercase()
            if (!prefixed || KEY_WORDS.containsMatchIn(before)) spans += span(match.range.first, match.range.last + 1, "private_key")
        }
        // Seed phrases: maximal runs of BIP-39 words separated by whitespace.
        val words = WORD.findAll(text).toList()
        var runStart = 0
        fun closeRun(endExclusive: Int) {
            val length = endExclusive - runStart
            if (length >= 12) {
                val usable = SEED_LENGTHS.last { it <= length }
                spans += span(words[runStart].range.first, words[runStart + usable - 1].range.last + 1, "seed_phrase")
            }
        }
        for (i in words.indices) {
            val isSeedWord = words[i].value.lowercase() in BIP39
            val contiguous = i > 0 && text.substring(words[i - 1].range.last + 1, words[i].range.first).isBlank()
            if (!isSeedWord) { closeRun(i); runStart = i + 1; continue }
            if (i > runStart && !contiguous) { closeRun(i); runStart = i }
        }
        closeRun(words.size)
        return spans
    }

    private fun span(start: Int, end: Int, source: String) =
        DetectedSpan(start, end, CATEGORY, source, confidence = 1f, priority = 90, warning = "SECRET_REDACTED")

    companion object {
        const val CATEGORY = "secret"
        private val HEX64 = Regex("(?<![0-9A-Za-z])(?:0[xX])?[0-9a-fA-F]{64}(?![0-9A-Za-z])")
        private val KEY_WORDS = Regex("(private|priv|pk|secret|key|seed|mnemonic|wallet import)\\W*$|(private|secret)\\s+key\\b.*$")
        private val WORD = Regex("\\p{L}+")
        private val SEED_LENGTHS = listOf(12, 15, 18, 21, 24)
        val BIP39: Set<String> by lazy {
            SecretDetector::class.java.getResourceAsStream("bip39-english.txt")!!.bufferedReader().readLines().map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        }
    }
}

/** 0x-prefixed 32-byte hashes (transaction or block hashes); resolvable with the `transaction_hash` tag. */
class HashDetector : PiiDetector {
    override suspend fun detect(text: String) = HASH.findAll(text).map {
        DetectedSpan(it.range.first, it.range.last + 1, "hash", "hash_regex", confidence = 1f, priority = 70)
    }.toList()

    private companion object { val HASH = Regex("(?<![0-9A-Za-z])0[xX][0-9a-fA-F]{64}(?![0-9A-Za-z])") }
}

/** ENS names (`alice.eth`, `pay.alice.eth`): they identify a person; resolvable with the `ethereum_name` tag. */
class EnsNameDetector : PiiDetector {
    override suspend fun detect(text: String) = ENS.findAll(text).map {
        DetectedSpan(it.range.first, it.range.last + 1, "ens", "ens_regex", confidence = 1f, priority = 65, normalizedValue = it.value.lowercase())
    }.toList()

    private companion object { val ENS = Regex("(?i)(?<![\\p{L}\\p{N}_.-])(?:[a-z0-9-]{1,63}\\.)+eth(?![\\p{L}\\p{N}_.-])") }
}
