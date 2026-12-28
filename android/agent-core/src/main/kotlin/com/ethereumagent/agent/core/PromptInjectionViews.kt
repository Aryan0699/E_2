package com.ethereumagent.agent.core

import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.text.Normalizer
import java.util.Base64

/**
 * Readable views of a message for the prompt-injection classifier, which only understands plain text.
 *
 * - [decoded]: the message with hidden characters removed (zero-width, bidi and tag characters), NFKC-normalized,
 *   and each segment in a transport encoding (base64, hex, percent-encoding, HTML entities) replaced by what
 *   it decodes to. These encodings decode in one exact way, so an injection found here counts as plain text.
 * - [guessed]: further views that only exist if the text was deliberately disguised: backslash escapes
 *   (`i`, `\x69`) and ROT13 of the runs that read as English after rotation. Code and JSON also use
 *   escapes and any letters can be "rotated", so a hit here is a warning, not proof.
 */
internal class PromptInjectionViews private constructor(val decoded: String, val guessed: List<String>) {
    companion object {
        fun of(text: String): PromptInjectionViews {
            val decoded = decodeTransport(stripHidden(Normalizer.normalize(text, Normalizer.Form.NFKC)))
            val unescaped = decodeTransport(unescape(decoded))
            val guessed = listOf(unescaped, rot13Runs(unescaped)).distinct().filter { it != decoded }
            return PromptInjectionViews(decoded, guessed)
        }

        private const val MAX_PASSES = 3
        private const val MIN_ENCODED = 24
        private const val PRINTABLE_RATIO = 0.9

        private val BASE64 = Regex("(?<![\\w+/=<-])[A-Za-z0-9+/_-]{$MIN_ENCODED,}={0,2}(?![\\w+/=-])")
        private val HEX = Regex("(?<!\\w)(?:0x)?[0-9a-fA-F]{32,}(?!\\w)")
        private val PERCENT = Regex("(?:[A-Za-z0-9_.~+-]*%[0-9a-fA-F]{2})+[A-Za-z0-9_.~+-]*")
        private val HTML_ENTITY = Regex("&(?:#(\\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));")
        private val ESCAPE = Regex("\\\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))")
        private val NAMED_ENTITIES = mapOf("amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'", "nbsp" to " ")

        /** Removes characters that render as nothing: format controls (Cf), variation selectors and tag characters. */
        private fun stripHidden(text: String): String = buildString {
            var i = 0
            while (i < text.length) {
                val cp = text.codePointAt(i)
                val hidden = Character.getType(cp) == Character.FORMAT.toInt() || cp in 0xFE00..0xFE0F || cp in 0xE0100..0xE01EF
                if (!hidden) appendCodePoint(cp)
                i += Character.charCount(cp)
            }
        }

        /** Replaces transport-encoded segments by their text, repeating for nested encodings. */
        private fun decodeTransport(text: String): String {
            var current = text
            repeat(MAX_PASSES) {
                val next = current
                    .replace(HTML_ENTITY) { m -> htmlEntity(m) ?: m.value }
                    .replace(PERCENT) { m -> m.value.takeIf { '%' in it }?.let(::percent) ?: m.value }
                    .replace(HEX) { m -> hex(m.value) ?: m.value }
                    .replace(BASE64) { m -> base64(m.value) ?: m.value }
                if (next == current) return current
                current = stripHidden(Normalizer.normalize(next, Normalizer.Form.NFKC))
            }
            return current
        }

        private fun htmlEntity(m: MatchResult): String? {
            val (dec, hex, named) = m.destructured
            val cp = when {
                dec.isNotEmpty() -> dec.toIntOrNull()
                hex.isNotEmpty() -> hex.toIntOrNull(16)
                else -> return NAMED_ENTITIES[named.lowercase()]
            }
            return cp?.takeIf { Character.isValidCodePoint(it) }?.let { String(Character.toChars(it)) }
        }

        private fun percent(segment: String): String? = try {
            readable(URLDecoder.decode(segment.replace("+", "%2B"), Charsets.UTF_8), segment)
        } catch (error: IllegalArgumentException) { null }

        private fun hex(segment: String): String? {
            val bare = segment.removePrefix("0x").removePrefix("0X")
            // Addresses (40) and 32-byte words (64) are data, not text.
            if (bare.length % 2 != 0 || bare.length == 40 || bare.length == 64) return null
            return utf8(ByteArray(bare.length / 2) { bare.substring(it * 2, it * 2 + 2).toInt(16).toByte() })?.let { readable(it, segment) }
        }

        private fun base64(segment: String): String? {
            // Real base64 mixes cases; single-case runs are words, ids, slugs or hex.
            if (segment.none(Char::isLowerCase) || segment.none(Char::isUpperCase)) return null
            val body = segment.trimEnd('=')
            val bytes = try {
                Base64.getDecoder().decode(body.replace('-', '+').replace('_', '/') + "=".repeat((4 - body.length % 4) % 4))
            } catch (error: IllegalArgumentException) { return null }
            return utf8(bytes)?.let { readable(it, segment) }
        }

        private fun utf8(bytes: ByteArray): String? = try {
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes)).toString()
        } catch (error: CharacterCodingException) { null }

        /** [decoded] when it is text a person could read, else null (binary data that happened to fit the pattern). */
        private fun readable(decoded: String, original: String): String? = decoded.takeIf {
            it.isNotEmpty() && it != original &&
                it.count { c -> !Character.isISOControl(c) || c == '\n' || c == '\t' } >= PRINTABLE_RATIO * it.length
        }

        private fun unescape(text: String): String = text.replace(ESCAPE) { m ->
            val (u, x) = m.destructured
            val char = (u.ifEmpty { x }).toInt(16).toChar()
            if (Character.isISOControl(char) && char != '\n' && char != '\t') m.value else char.toString()
        }

        // ------------------------------------------------------------ ROT13

        /** Each run of letters and spaces is rotated when the rotation reads more like English than the original. */
        private fun rot13Runs(text: String): String = Regex("[A-Za-z]+(?:[ '-]+[A-Za-z]+){2,}").replace(text) { m ->
            val rotated = rot13(m.value)
            val score = englishness(rotated)
            if (score >= ENGLISH_FLOOR && score > englishness(m.value) + ROT13_MARGIN) rotated else m.value
        }

        private fun rot13(text: String) = text.map { c ->
            when (c) {
                in 'a'..'z' -> 'a' + (c - 'a' + 13) % 26
                in 'A'..'Z' -> 'A' + (c - 'A' + 13) % 26
                else -> c
            }
        }.joinToString("")

        /** English text scores about 1.7; its ROT13 about 0.9. A rotation must gain clearly and land near English. */
        private const val ROT13_MARGIN = 0.4
        private const val ENGLISH_FLOOR = 1.4

        /** Mean log-frequency of the letters in English text: higher reads more like English. */
        private fun englishness(text: String): Double {
            val letters = text.lowercase().filter { it in 'a'..'z' }
            if (letters.isEmpty()) return Double.NEGATIVE_INFINITY
            return letters.sumOf { Math.log(ENGLISH_LETTER_FREQUENCY[it - 'a']) } / letters.length
        }

        /** Relative frequency of a..z in English text (percent). */
        private val ENGLISH_LETTER_FREQUENCY = doubleArrayOf(
            8.2, 1.5, 2.8, 4.3, 12.7, 2.2, 2.0, 6.1, 7.0, 0.15, 0.77, 4.0, 2.4,
            6.7, 7.5, 1.9, 0.095, 6.0, 6.3, 9.1, 2.8, 0.98, 2.4, 0.15, 2.0, 0.074,
        )
    }
}
