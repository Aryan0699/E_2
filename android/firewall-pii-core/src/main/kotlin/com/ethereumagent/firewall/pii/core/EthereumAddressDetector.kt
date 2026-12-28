package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector

data class AddressDetectionConfig(
    val contextWindowWords: Int = 5,
    val contextKeywords: Set<String> = setOf(
        "eth", "ethereum", "wallet", "address", "send", "sent", "receive", "recipient",
        "transfer", "token", "usdc", "usdt", "weth",
    ),
)

class EthereumAddressDetector(
    private val config: AddressDetectionConfig = AddressDetectionConfig(),
) : PiiDetector {
    override suspend fun detect(text: String): List<DetectedSpan> {
        val result = mutableListOf<DetectedSpan>()
        val occupied = mutableListOf<IntRange>()

        PREFIXED.findAll(text).forEach { match ->
            val value = match.value
            val body = value.drop(2)
            val mixed = body.any(Char::isLowerCase) && body.any(Char::isUpperCase)
            result += match.toSpan(
                source = "address_regex_tier_1",
                warning = if (mixed && !Eip55.isValid(value)) "INVALID_EIP55_CHECKSUM" else null,
            )
            occupied += match.range
        }

        UNPREFIXED.findAll(text).forEach { match ->
            if (occupied.any { it overlaps match.range }) return@forEach
            val value = match.value
            val hasLower = value.any { it in 'a'..'f' }
            val hasUpper = value.any { it in 'A'..'F' }
            when {
                hasLower && hasUpper && Eip55.isValid(value) -> result += match.toSpan("address_regex_tier_2")
                !hasLower || !hasUpper -> if (hasCryptoContext(text, match.range)) {
                    result += match.toSpan("address_regex_tier_3")
                }
            }
        }
        return result.sortedBy { it.start }
    }

    private fun hasCryptoContext(text: String, addressRange: IntRange): Boolean {
        val words = WORD.findAll(text).toList()
        val firstAfter = words.indexOfFirst { it.range.first > addressRange.last }.let { if (it == -1) words.size else it }
        val lastBefore = words.indexOfLast { it.range.last < addressRange.first }
        val from = (lastBefore - config.contextWindowWords + 1).coerceAtLeast(0)
        val until = (firstAfter + config.contextWindowWords).coerceAtMost(words.size)
        return words.subList(from, until).any { it.value.lowercase() in config.contextKeywords }
    }

    private fun MatchResult.toSpan(source: String, warning: String? = null) = DetectedSpan(
        start = range.first,
        endExclusive = range.last + 1,
        category = "address",
        source = source,
        confidence = 1f,
        normalizedValue = value.lowercase().removePrefix("0x"),
        priority = 100,
        warning = warning,
    )

    private infix fun IntRange.overlaps(other: IntRange): Boolean = first <= other.last && other.first <= last

    companion object {
        private val PREFIXED = Regex("(?i)(?<![0-9a-f])0x[0-9a-f]{40}(?![0-9a-f])")
        private val UNPREFIXED = Regex("(?i)(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])")
        private val WORD = Regex("[\\p{L}\\p{N}_]+")
    }
}
