package com.ethereumagent.firewall.pii.api

data class DetectedSpan(
    val start: Int,
    val endExclusive: Int,
    val category: String,
    val source: String,
    val confidence: Float? = null,
    val normalizedValue: String? = null,
    val priority: Int = 0,
    val warning: String? = null,
) {
    init {
        require(start >= 0 && endExclusive > start) { "Invalid span [$start, $endExclusive)" }
    }
}

fun interface PiiDetector {
    suspend fun detect(text: String): List<DetectedSpan>
}

data class VaultEntry(val category: String, val value: String)

interface PlaceholderVault {
    /**
     * Returns the session placeholder for a value. [normalizedValue] is the de-duplication key
     * (e.g. a lowercased address without 0x); [originalValue] is the text as the user wrote it,
     * which is what [reveal] hands back.
     */
    suspend fun resolve(sessionId: String, category: String, normalizedValue: String, originalValue: String = normalizedValue): String

    /** Reverse lookup of a placeholder issued earlier in the same session; returns the original text, null when unknown. */
    suspend fun reveal(sessionId: String, placeholder: String): VaultEntry?
    suspend fun clear(sessionId: String)
}

data class RedactionResult(
    val processedText: String,
    val replacements: List<Replacement>,
    val warnings: List<String>,
)

data class Replacement(
    val placeholder: String,
    val category: String,
    val source: String,
    val confidence: Float?,
)

interface PiiRedactor {
    suspend fun redact(sessionId: String, text: String): RedactionResult
}
