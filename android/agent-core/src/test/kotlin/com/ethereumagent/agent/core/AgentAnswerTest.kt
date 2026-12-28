package com.ethereumagent.agent.core

import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue

class AgentAnswerTest {
    @Test fun readsTheReportedStatusAndText() {
        val a = AgentAnswer.parse("""{"status":"waiting","text":"Which network, Ethereum mainnet or Sepolia?"}""")
        assertEquals(AgentTurnStatus.WAITING, a.status)
        assertEquals("Which network, Ethereum mainnet or Sepolia?", a.text)
        assertTrue(a.structured)
    }

    @Test fun eachModelStatusMaps() {
        assertEquals(AgentTurnStatus.COMPLETED, AgentAnswer.parse("""{"status":"completed","text":"done"}""").status)
        assertEquals(AgentTurnStatus.FAILED, AgentAnswer.parse("""{"status":"FAILED","text":"no"}""").status)
    }

    @Test fun codeFencesAndMarkdownTextAreAccepted() {
        val a = AgentAnswer.parse("```json\n{\"status\":\"completed\",\"text\":\"**Balance:** <Resolved1>\\n- line\"}\n```")
        assertEquals(AgentTurnStatus.COMPLETED, a.status)
        assertEquals("**Balance:** <Resolved1>\n- line", a.text)
    }

    @Test fun theModelCannotClaimBlockedOrCancelled() {
        for (s in listOf("blocked", "cancelled", "nonsense")) {
            val a = AgentAnswer.parse("""{"status":"$s","text":"x"}""")
            assertEquals(AgentTurnStatus.COMPLETED, a.status)
            assertFalse(a.structured)
        }
    }

    @Test fun plainTextKeepsTheOldBehaviour() {
        val a = AgentAnswer.parse("  The balance is <Resolved1>.  ")
        assertEquals(AgentTurnStatus.COMPLETED, a.status)
        assertEquals("The balance is <Resolved1>.", a.text)
        assertFalse(a.structured)
        // JSON-looking text that is not an answer object stays text.
        assertEquals("{not json}", AgentAnswer.parse("{not json}").text)
    }

    @Test fun theSystemPromptAsksForTheFormat() {
        val prompt = SystemPrompt.build(listOf("resolve"))
        assertTrue(prompt.contains("RESPONSE FORMAT") && prompt.contains("\"waiting\""))
    }

    @Test fun proseFollowedByTheStatusObjectUsesTheObject() {
        // DC-10's real reply: prose, then the JSON object.
        val raw = "The fetched WETH ABI doesn’t include `deposit()`, so I can’t safely build this call. I haven’t prepared or sent anything.\n" +
            "{\"status\":\"failed\",\"text\":\"The WETH ABI has no {deposit} entry. Nothing was prepared or sent.\"}"
        val a = AgentAnswer.parse(raw)
        assertEquals(AgentTurnStatus.FAILED, a.status)
        assertEquals("The WETH ABI has no {deposit} entry. Nothing was prepared or sent.", a.text)
        assertTrue(a.structured)
        // A brace in prose with no status object stays plain text.
        assertFalse(AgentAnswer.parse("Use the tuple {a, b}").structured)
    }
}
