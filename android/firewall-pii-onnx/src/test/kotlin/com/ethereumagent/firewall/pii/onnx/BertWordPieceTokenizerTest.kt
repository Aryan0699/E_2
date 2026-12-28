package com.ethereumagent.firewall.pii.onnx

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class BertWordPieceTokenizerTest {
    @Test fun `keeps source offsets and creates overlapping windows`() {
        val vocab = File.createTempFile("vocab", ".txt").apply {
            writeText("[PAD]\n[UNK]\n[CLS]\n[SEP]\nsend\neth\nhello\n##s\n")
            deleteOnExit()
        }
        val tokenizer = BertWordPieceTokenizer.fromFile(vocab, maxLength = 5, overlapTokens = 1, maxWindows = 4)
        val windows = tokenizer.encodeWindows("Hello sends eth")

        assertEquals(2, windows.size)
        assertEquals(TokenOffset(0, 5), windows.first().offsets[1])
        assertEquals(TokenOffset(6, 10), windows.first().offsets[2])
        assertEquals(TokenOffset(10, 11), windows.first().offsets[3])
        assertTrue(windows.all { it.inputIds.size <= 5 })
    }

    @Test(expected = IllegalStateException::class)
    fun `fails closed instead of silently truncating excessive input`() {
        val vocab = File.createTempFile("vocab", ".txt").apply {
            writeText("[PAD]\n[UNK]\n[CLS]\n[SEP]\nhello\n")
            deleteOnExit()
        }
        BertWordPieceTokenizer.fromFile(vocab, maxLength = 4, overlapTokens = 0, maxWindows = 1)
            .encodeWindows("hello hello hello")
    }
}
