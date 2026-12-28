package com.ethereumagent.agent.testclient

import com.ethereumagent.agent.testclient.ui.MdBlock
import com.ethereumagent.agent.testclient.ui.MdRun
import com.ethereumagent.agent.testclient.ui.parseInline
import com.ethereumagent.agent.testclient.ui.parseMarkdown
import org.junit.Assert.assertEquals
import org.junit.Test

class MarkdownParserTest {
    @Test fun splitsParagraphsListsAndCode() {
        val blocks = parseMarkdown(
            """
            Your balance is **0.5 ETH**.
            Second line of the same paragraph.

            - one
            - two
              continued

            1. first
            2. second

            ```json
            {"a": 1}
            ```
            ## Done
            """.trimIndent(),
        )
        assertEquals(
            listOf(
                MdBlock.Paragraph("Your balance is **0.5 ETH**.\nSecond line of the same paragraph."),
                MdBlock.Bullets(listOf("one", "two continued")),
                MdBlock.Numbered(1, listOf("first", "second")),
                MdBlock.Code("json", "{\"a\": 1}"),
                MdBlock.Heading(2, "Done"),
            ),
            blocks,
        )
    }

    @Test fun unclosedFenceKeepsTheRestAsCode() {
        assertEquals(listOf(MdBlock.Paragraph("a"), MdBlock.Code(null, "x\ny")), parseMarkdown("a\n```\nx\ny"))
    }

    @Test fun inlineStyles() {
        assertEquals(
            listOf(MdRun("Send "), MdRun("0.1", bold = true), MdRun(" to "), MdRun("0xabc", code = true), MdRun(" "), MdRun("now", italic = true)),
            parseInline("Send **0.1** to `0xabc` *now*"),
        )
        assertEquals(listOf(MdRun("see "), MdRun("Etherscan", url = "https://etherscan.io")), parseInline("see [Etherscan](https://etherscan.io)"))
    }

    @Test fun literalMarkersStayText() {
        // snake_case and a lone asterisk are not emphasis; unclosed bold stays literal.
        assertEquals(listOf(MdRun("gas_limit_exceeded")), parseInline("gas_limit_exceeded"))
        assertEquals(listOf(MdRun("2 * 3")), parseInline("2 * 3"))
        assertEquals(listOf(MdRun("**open")), parseInline("**open"))
    }
}
