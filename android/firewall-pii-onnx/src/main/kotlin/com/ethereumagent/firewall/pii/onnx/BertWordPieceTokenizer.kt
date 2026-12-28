package com.ethereumagent.firewall.pii.onnx

import java.io.File
import java.text.Normalizer

data class TokenOffset(val start: Int, val endExclusive: Int)

data class EncodedInput(
    val inputIds: LongArray,
    val attentionMask: LongArray,
    val offsets: List<TokenOffset?>,
)

class BertWordPieceTokenizer private constructor(
    private val vocabulary: Map<String, Int>,
    private val maxLength: Int = 256,
    private val overlapTokens: Int = 32,
    private val maxWindows: Int = 128,
) {
    fun encode(text: String): EncodedInput = encodeWindows(text).first()

    fun encodeWindows(text: String): List<EncodedInput> {
        val pieces = mutableListOf<Piece>()
        for (token in basicTokens(text)) {
            pieces += wordPieces(token)
        }
        val contentLength = maxLength - 2
        val step = contentLength - overlapTokens
        require(contentLength > 0 && step > 0) { "Invalid tokenizer window configuration" }
        val starts = if (pieces.isEmpty()) listOf(0) else generateSequence(0) { previous ->
            (previous + step).takeIf { it < pieces.size }
        }.toList()
        check(starts.size <= maxWindows) { "INPUT_TOKEN_LIMIT_EXCEEDED" }
        return starts.map { start -> encodePieces(pieces.subList(start, minOf(start + contentLength, pieces.size))) }
    }

    private fun encodePieces(selected: List<Piece>): EncodedInput {
        return EncodedInput(
            inputIds = longArrayOf(requireId("[CLS]")) + selected.map { it.id.toLong() } + longArrayOf(requireId("[SEP]")),
            attentionMask = LongArray(selected.size + 2) { 1L },
            offsets = listOf(null) + selected.map { it.offset } + listOf(null),
        )
    }

    private fun basicTokens(text: String): List<BasicToken> {
        val output = mutableListOf<BasicToken>()
        var current = mutableListOf<NormalizedChar>()

        fun flush() {
            if (current.isNotEmpty()) output += BasicToken(current.toList())
            current = mutableListOf()
        }

        text.forEachIndexed { index, original ->
            when {
                original.isWhitespace() -> flush()
                original.isCjk() || original.isPunctuation() -> {
                    flush()
                    output += BasicToken(normalizeChar(original, index))
                }
                else -> current += normalizeChar(original, index)
            }
        }
        flush()
        return output.filter { it.chars.isNotEmpty() }
    }

    private fun normalizeChar(char: Char, originalIndex: Int): List<NormalizedChar> =
        Normalizer.normalize(char.lowercase(), Normalizer.Form.NFD)
            .filterNot { Character.getType(it) == Character.NON_SPACING_MARK.toInt() }
            .map { NormalizedChar(it, originalIndex) }

    private fun wordPieces(token: BasicToken): List<Piece> {
        val value = token.chars.joinToString("") { it.value.toString() }
        if (value.length > 100) return listOf(unknown(token))
        val output = mutableListOf<Piece>()
        var start = 0
        while (start < value.length) {
            var end = value.length
            var found: Pair<Int, Int>? = null
            while (start < end) {
                val candidate = (if (start == 0) "" else "##") + value.substring(start, end)
                val id = vocabulary[candidate]
                if (id != null) {
                    found = id to end
                    break
                }
                end--
            }
            if (found == null) return listOf(unknown(token))
            val (id, pieceEnd) = found
            output += Piece(
                id,
                TokenOffset(token.chars[start].originalIndex, token.chars[pieceEnd - 1].originalIndex + 1),
            )
            start = pieceEnd
        }
        return output
    }

    private fun unknown(token: BasicToken) = Piece(
        requireId("[UNK]").toInt(),
        TokenOffset(token.chars.first().originalIndex, token.chars.last().originalIndex + 1),
    )

    private fun requireId(token: String): Long = requireNotNull(vocabulary[token]) { "Missing $token in vocabulary" }.toLong()

    private data class NormalizedChar(val value: Char, val originalIndex: Int)
    private data class BasicToken(val chars: List<NormalizedChar>)
    private data class Piece(val id: Int, val offset: TokenOffset)

    companion object {
        fun fromFile(
            vocabFile: File,
            maxLength: Int = 256,
            overlapTokens: Int = 32,
            maxWindows: Int = 128,
        ): BertWordPieceTokenizer {
            val vocabulary = vocabFile.useLines { lines ->
                lines.mapIndexed { index, token -> token to index }.toMap()
            }
            return BertWordPieceTokenizer(vocabulary, maxLength, overlapTokens, maxWindows)
        }
    }
}

private fun Char.isPunctuation(): Boolean = when (Character.getType(this)) {
    Character.CONNECTOR_PUNCTUATION.toInt(), Character.DASH_PUNCTUATION.toInt(),
    Character.START_PUNCTUATION.toInt(), Character.END_PUNCTUATION.toInt(),
    Character.INITIAL_QUOTE_PUNCTUATION.toInt(), Character.FINAL_QUOTE_PUNCTUATION.toInt(),
    Character.OTHER_PUNCTUATION.toInt() -> true
    else -> this.code in 33..47 || this.code in 58..64 || this.code in 91..96 || this.code in 123..126
}

private fun Char.isCjk(): Boolean = code in 0x4E00..0x9FFF || code in 0x3400..0x4DBF
