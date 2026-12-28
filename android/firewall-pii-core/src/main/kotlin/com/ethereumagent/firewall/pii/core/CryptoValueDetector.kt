package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector

/** Detects a transaction amount only when it is directly qualified by a crypto asset. */
class CryptoValueDetector : PiiDetector {
    override suspend fun detect(text: String): List<DetectedSpan> =
        (VALUE.findAll(text) + DOLLARS.findAll(text)).map { match ->
            val amount = match.groups[1]!!
            DetectedSpan(
                start = amount.range.first,
                endExclusive = amount.range.last + 1,
                category = "val",
                source = "crypto_value_regex",
                confidence = 1f,
                normalizedValue = normalize(amount.value),
                priority = 60,
            )
        }.toList()

    companion object {
        /** 1,000 · 12 · 0.5 · .5 · 5e-3 */
        private const val NUMBER = "(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][-+]?\\d+)?"
        private const val UNITS = "eth|ether|weth|wei|gwei|usdc|usdt|dai|usd|dollars?|matic|pol|bnb|avax"
        private val VALUE = Regex("(?i)(?<![\\p{L}\\p{N}_.])([+-]?$NUMBER)(?=\\s*(?:$UNITS)\\b)")
        /** $100, $ 12.50 */
        private val DOLLARS = Regex("(?<![\\p{L}\\p{N}_])\\$\\s?($NUMBER)")

        private fun normalize(raw: String): String {
            val plain = raw.replace(",", "")
            return runCatching { java.math.BigDecimal(plain).stripTrailingZeros().toPlainString() }.getOrDefault(plain)
        }
    }
}
