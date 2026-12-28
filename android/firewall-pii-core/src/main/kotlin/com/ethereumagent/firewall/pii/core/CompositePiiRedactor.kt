package com.ethereumagent.firewall.pii.core

import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector
import com.ethereumagent.firewall.pii.api.PiiRedactor
import com.ethereumagent.firewall.pii.api.PlaceholderVault
import com.ethereumagent.firewall.pii.api.RedactionResult
import com.ethereumagent.firewall.pii.api.Replacement
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope

class CompositePiiRedactor(
    private val detectors: List<PiiDetector>,
    private val vault: PlaceholderVault,
    /** Model spans (anything but the address/amount detectors) that this rule rejects are not redacted. */
    private val isNotPii: (text: String, span: DetectedSpan) -> Boolean = ::isCryptoVocabulary,
) : PiiRedactor {
    override suspend fun redact(sessionId: String, text: String): RedactionResult = coroutineScope {
        val candidates = detectors.map { detector -> async { detector.detect(text) } }.awaitAll().flatten()
            .filterNot { isNotPii(text, it) }
            .flatMap { if (it.category in REGEX_CATEGORIES) listOf(it) else it.toWholeWords(text).withoutCryptoTerms(text) }
        val accepted = resolveOverlaps(candidates)
        val resolved = accepted.map { span ->
            val raw = text.substring(span.start, span.endExclusive)
            val placeholder = vault.resolve(sessionId, span.category, span.normalizedValue ?: raw, raw)
            span to placeholder
        }
        val output = StringBuilder(text)
        resolved.asReversed().forEach { (span, placeholder) ->
            output.replace(span.start, span.endExclusive, placeholder)
        }
        RedactionResult(
            processedText = output.toString(),
            replacements = resolved.map { (span, placeholder) ->
                Replacement(placeholder, span.category, span.source, span.confidence)
            },
            warnings = accepted.mapNotNull(DetectedSpan::warning).distinct(),
        )
    }

    private fun resolveOverlaps(spans: List<DetectedSpan>): List<DetectedSpan> {
        val valid = spans.filter { it.start >= 0 && it.endExclusive > it.start }
        val ranked = valid.sortedWith(
            compareByDescending<DetectedSpan> { it.priority }
                .thenByDescending { it.endExclusive - it.start }
                .thenBy { it.start },
        )
        val accepted = mutableListOf<DetectedSpan>()
        for (span in ranked) {
            if (accepted.none { it.start < span.endExclusive && span.start < it.endExclusive }) accepted += span
        }
        return accepted.sortedBy { it.start }
    }
}

/** Network, token and wallet words are never personal data; addresses and amounts are always kept. */
fun isCryptoVocabulary(text: String, span: DetectedSpan): Boolean =
    span.category !in REGEX_CATEGORIES && CryptoVocabulary.coversOnlyCryptoTerms(text, span.start, span.endExclusive)

/** Categories found by exact detectors; their spans are kept as found. */
private val REGEX_CATEGORIES = setOf("address", "val", "secret", "hash", "ens")

/** Model spans can end inside a word (e.g. "<Placeholder>ेजो"); redact whole words so no fragment leaks. */
private fun DetectedSpan.toWholeWords(text: String): DetectedSpan {
    var from = start; var to = endExclusive
    while (from > 0 && text[from - 1].isLetterOrDigit()) from--
    while (to < text.length && (text[to].isLetterOrDigit() || Character.getType(text[to]) == Character.NON_SPACING_MARK.toInt() || Character.getType(text[to]) == Character.COMBINING_SPACING_MARK.toInt())) to++
    return if (from == start && to == endExclusive) this else copy(start = from, endExclusive = to, normalizedValue = null)
}

/**
 * A model span such as "batao sepolia pe" is split around network/token words, which are never
 * personal data: "sepolia" stays visible, the rest is still redacted.
 */
private fun DetectedSpan.withoutCryptoTerms(text: String): List<DetectedSpan> {
    val words = Regex("[\\p{L}\\p{N}\\p{M}-]+").findAll(text.substring(start, endExclusive)).toList()
    if (words.none { CryptoVocabulary.isCryptoTerm(it.value) }) return listOf(this)
    val parts = mutableListOf<DetectedSpan>()
    var groupStart = -1; var groupEnd = -1
    for (word in words) {
        if (CryptoVocabulary.isCryptoTerm(word.value)) {
            if (groupStart >= 0) parts += copy(start = start + groupStart, endExclusive = start + groupEnd, normalizedValue = null)
            groupStart = -1
        } else {
            if (groupStart < 0) groupStart = word.range.first
            groupEnd = word.range.last + 1
        }
    }
    if (groupStart >= 0) parts += copy(start = start + groupStart, endExclusive = start + groupEnd, normalizedValue = null)
    return parts
}
