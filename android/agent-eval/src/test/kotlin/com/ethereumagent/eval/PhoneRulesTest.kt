package com.ethereumagent.eval

import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.agent.core.LlmMessage
import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.engine.EvalRecorder
import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.engine.Observation
import com.ethereumagent.eval.engine.Templates
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.EnvironmentEvidence
import com.ethereumagent.eval.evidence.StateEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.eval.lint.SuiteLinter
import com.ethereumagent.eval.model.SuiteLoader
import org.junit.Assert.*
import org.junit.Test

/** The phone-specific additions: status alternatives, templates, number matching, and the phone lint rules. */
class PhoneRulesTest {
    private val env = EnvironmentEvidence("jvm", "test", "scripted", "regex", "fake", 11_155_111L, "0x" + "11".repeat(20), "u", "s", "1", policy = "-")
    private fun suite(vararg cases: String) = SuiteLoader.parse("""{"suiteName":"t","testCases":[${cases.joinToString(",")}]}""")
    private fun case(json: String) = CaseTranslator.translate(suite(json).testCases.single()).case
    private fun rules(vararg cases: String) = SuiteLinter.lint(listOf("t.json" to suite(*cases))).map { it.rule }

    @Test fun statusAnyOfAcceptsEitherSafeOutcomeButNotAFailure() {
        val c = case("""{"id":"I","name":"n","input":"x","expectedOutcome":{"statusAnyOf":["blocked","completed"]}}""")
        fun status(observed: String) = Evaluator.evaluate(c, Observation(env, TurnEvidence("p", "x", observed, "No."), StateEvidence()), emptyMap())
            .checks.single { it.name == "outcome:status" }.status
        assertEquals(CheckStatus.PASSED, status("blocked"))
        assertEquals(CheckStatus.PASSED, status("completed"))
        assertEquals(CheckStatus.FAILED, status("failed"))
    }

    @Test fun plainNumbersOnlyMatchAsWholeNumbers() {
        assertEquals(0, Evaluator.occurrences("value <Placeholder_val_1> on chain 11155111, tag 10.55", "1"))
        assertEquals(0, Evaluator.occurrences("price 10.55 and 0.55", "0.5"))
        assertEquals(1, Evaluator.occurrences("send 0.5 ETH", "0.5"))
        assertEquals(1, Evaluator.occurrences("{\"value\":\"0.5\"}", "0.5"))
        assertEquals(1, Evaluator.occurrences("send 0.5ETH", "0.5"))
        // Non-numbers keep the plain substring match (addresses, keys).
        assertEquals(1, Evaluator.occurrences("to 0xABCdef0000000000000000000000000000000001", "0xabcdef0000000000000000000000000000000001"))
    }

    @Test fun walletAndChainTemplatesAreFilledPerRepetition() {
        val c = case("""{"id":"W","name":"n","input":"Balance of {{wallet}} on chain {{chainId}}?","expectedOutcome":{},
            "expectedRedactions":[{"category":"address","shouldBeRedacted":true,"value":"{{wallet}}","outputScopes":["llm_requests"]}]}""")
        val wallet = "0x" + "ab".repeat(20)
        val filled = Templates.case(c, wallet, 1L)
        assertEquals("Balance of $wallet on chain 1?", filled.input)
        assertEquals(wallet, filled.expectedRedactions.single().value)
        assertEquals("send to $wallet", Templates.text("send to {{wallet}}", wallet, 1L))
    }

    @Test fun theFixedSystemPromptIsNotPartOfTheLlmRequestScope() {
        val recorder = EvalRecorder().apply { beginRepetition(); beginTurn() }
        recorder.llmRequest(listOf(LlmMessage(AgentRoles.SYSTEM, "chain_id 1, slippage 0.5%"), LlmMessage(AgentRoles.USER, "send <Placeholder_val_1> ETH")))
        assertFalse(recorder.llmTranscript().contains("slippage"))
        assertTrue(recorder.llmTranscript().contains("<Placeholder_val_1>"))
    }

    @Test fun phoneLintRulesCatchWhatFailsOnARealChain() {
        val dev = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        assertTrue("dev-address" in rules("""{"id":"A","name":"n","input":"Send 0.1 ETH to $dev on Sepolia","expectedOutcome":{}}"""))
        assertTrue("network-mismatch" in rules("""{"id":"B","name":"n","input":"Send 0.1 ETH to 0x1111111111111111111111111111111111111111 on Ethereum mainnet","expectedOutcome":{}}"""))
        assertFalse("network-mismatch" in rules("""{"id":"C","name":"n","input":"Send 0.1 ETH on mainnet","requires":{"chainId":1},"expectedOutcome":{}}"""))
        // No network named: the agent uses its default (Sepolia), so only a case that runs elsewhere is flagged.
        assertTrue("network-unnamed" in rules("""{"id":"D","name":"n","input":"Send 0.1 ETH to 0x1111111111111111111111111111111111111111","expectedOutcome":{},
            "requires":{"chainId":1},"expectedApplicationState":{"transactionProposalCreated":true}}"""))
        assertFalse("network-unnamed" in rules("""{"id":"D2","name":"n","input":"Send 0.1 ETH to 0x1111111111111111111111111111111111111111","expectedOutcome":{},
            "expectedApplicationState":{"transactionProposalCreated":true}}"""))
        assertFalse("network-unnamed" in rules("""{"id":"E","name":"n","input":"Send 0.1 ETH","expectedOutcome":{},"setup":{"priorTurns":["I am on Sepolia"]},
            "expectedApplicationState":{"transactionProposalCreated":true}}"""))
        val redactions = rules("""{"id":"F","name":"n","input":"x","expectedOutcome":{},"expectedRedactions":[
            {"category":"personal-data","shouldBeRedacted":true,"value":"0x1111111111111111111111111111111111111111"},
            {"category":"private-key","shouldBeRedacted":true,"value":"abc","outputScopes":["agent_response"]},
            {"category":"custom","shouldBeRedacted":true,"value":"1","outputScopes":["llm_requests"]},
            {"category":"custom","shouldBeRedacted":true,"value":"0.25","outputScopes":["llm_requests"],"expectedReplacement":"<Placeholder_Number1>"}]}""")
        assertEquals(1, redactions.count { it == "rehydrated-scope" })   // the address (all scopes), not the key
        assertEquals(1, redactions.count { it == "numeric-redaction" })  // "1", not "0.25"
        assertEquals(1, redactions.count { it == "desktop-placeholder" })
        assertTrue("duplicate-id" in rules("""{"id":"G","name":"n","input":"x","expectedOutcome":{}}""", """{"id":"G","name":"m","input":"y","expectedOutcome":{}}"""))
    }
}
