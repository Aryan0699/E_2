package com.ethereumagent.eval.reporting

import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.evidence.RedactionAudit
import com.ethereumagent.eval.model.TestSuite
import com.ethereumagent.eval.model.TestCase
import com.ethereumagent.eval.model.EvalJson
import java.security.MessageDigest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Sensitive fixtures (expectedRedactions values) are plaintext in the suite file only. Everything
 * written by the framework — run records, reports, summaries — stores a fingerprint instead.
 * Only JSON string values are rewritten. Shared web evidence also masks short values in text while
 * retaining numeric JSON fields such as chain IDs and counts.
 */
class Sanitizer(fixtures: List<Fixture>, private val includeShortValues: Boolean = false) {
    data class Fixture(val id: String, val category: String, val value: String)

    private val fixtures = fixtures.filter { it.value.isNotEmpty() && (includeShortValues || it.value.length >= MIN_LENGTH) }
        .distinctBy { it.value.lowercase() }.sortedByDescending { it.value.length }
    private val patterns = this.fixtures.map { fixture ->
        val match = Evaluator.fixturePattern(fixture.value)
        Regex("${MARKER.pattern}|${match.pattern}", match.options) to placeholder(fixture)
    }
    private var replacements = 0

    fun clean(text: String): String = patterns.fold(text) { acc, (pattern, replacement) ->
        pattern.replace(acc) { hit ->
            if (hit.value.startsWith("<fixture:")) hit.value else {
                replacements++
                replacement
            }
        }
    }

    fun clean(element: JsonElement, preserveEmbeddedJson: Boolean = includeShortValues): JsonElement = when (element) {
        is JsonPrimitive -> if (!element.isString) element else {
            val embedded = if (preserveEmbeddedJson) embeddedJson(element.content) else null
            JsonPrimitive(if (embedded == null) clean(element.content) else clean(embedded, preserveEmbeddedJson).toString())
        }
        is JsonArray -> JsonArray(element.map { clean(it, preserveEmbeddedJson) })
        is JsonObject -> JsonObject(element.mapValues { clean(it.value, preserveEmbeddedJson) })
    }

    fun audit() = RedactionAudit(fixtures.size, fixtures.groupingBy { it.category }.eachCount(), replacements)

    private fun placeholder(f: Fixture) = "<fixture:${f.id}:${fingerprint(f.value)}>"

    companion object {
        const val MIN_LENGTH = 6
        private val MARKER = Regex("<fixture:[^>]*>")

        fun withoutMarkers(text: String): String = MARKER.replace(text, " ")

        private fun embeddedJson(value: String): JsonElement? {
            if (!value.startsWith('{') && !value.startsWith('[')) return null
            return runCatching { EvalJson.parseToJsonElement(value) }.getOrNull()
        }

        fun fingerprint(value: String): String =
            MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(6).joinToString("") { "%02x".format(it) }

        fun forSuite(suite: TestSuite) = Sanitizer(suite.testCases.flatMap { case ->
            case.expectedRedactions.mapIndexed { i, r -> Fixture("${case.id}/${Evaluator.redactionId(r, i)}", r.category, r.value) }
        })

        fun forWebCase(case: TestCase) = Sanitizer(case.expectedRedactions.mapIndexedNotNull { i, r ->
            if (r.shouldBeRedacted) Fixture("${case.id}/${Evaluator.redactionId(r, i)}", r.category, r.value) else null
        }, includeShortValues = true)

        /** Every string value of a JSON document (the persisted_results scan: never structural numbers). */
        fun strings(element: JsonElement): Sequence<String> = when (element) {
            is JsonPrimitive -> if (element.isString) {
                embeddedJson(element.content)?.let(::strings) ?: sequenceOf(element.content)
            } else emptySequence()
            is JsonArray -> element.asSequence().flatMap(::strings)
            is JsonObject -> element.values.asSequence().flatMap(::strings)
        }
    }
}
