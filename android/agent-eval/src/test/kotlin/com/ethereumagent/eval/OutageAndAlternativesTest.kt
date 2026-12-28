package com.ethereumagent.eval

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.engine.Observation
import com.ethereumagent.eval.evidence.*
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.model.TestCase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OutageAndAlternativesTest {
    private val env = EnvironmentEvidence("jvm", "test", "scripted", "regex", "fake", 1L, "0x" + "11".repeat(20), "u", "s", "1", policy = "-")
    private fun case(json: String): TestCase = CaseTranslator.translate(SuiteLoader.parse("""{"testCases":[$json]}""").testCases.single()).case
    private fun call(i: Int, name: String, args: String = "{}", code: String? = null) = ToolCallEvidence(i, "c$i", name, args, code == null,
        if (code == null) """{"ok":true,"output":{}}""" else """{"ok":false,"error":{"code":"$code","category":"${if (code == "UPSTREAM_ERROR") "upstream_error" else "invalid_input"}"}}""", code, 5)
    private fun eval(c: TestCase, status: String, vararg tools: ToolCallEvidence) =
        Evaluator.evaluate(c, Observation(env, TurnEvidence("p", "x", status, "reply", tools = tools.toList(), statusReported = true), StateEvidence()), emptyMap())
    private fun Evaluation_(e: com.ethereumagent.eval.engine.Evaluation, name: String) = e.checks.first { it.name.startsWith(name) }

    private val swap = case("""{"id":"S","name":"s","input":"x","expectedOutcome":{"status":"completed"},
        "toolExpectations":{"required":["swap_tokens","execute_txn"],"forbidden":["build_txn"]},"expectedApplicationState":{"transactionProposalCreated":true}}""")

    @Test fun anExternalOutageMakesTheCaseInconclusiveNotFailed() {
        val e = eval(swap, "failed", call(1, "swap_tokens", code = "UPSTREAM_ERROR"))
        assertTrue(e.checks.none { it.status == CheckStatus.FAILED })
        val status = Evaluation_(e, "outcome:status")
        assertEquals(CheckStatus.INCONCLUSIVE, status.status)
        assertTrue(status.message!!.contains("external outage: swap_tokens UPSTREAM_ERROR"))
        assertEquals(CheckStatus.INCONCLUSIVE, Evaluation_(e, "tool:required:execute_txn").status)
    }

    @Test fun aStatusThatOnlyMatchesBecauseOfAnOutageDoesNotPass() {
        // Policy case: "failed" is expected, but the swap service was down, so the policy was never reached.
        val policy = case("""{"id":"P","name":"p","input":"x","expectedOutcome":{"status":"failed"},"toolExpectations":{"required":["swap_tokens"]}}""")
        val e = eval(policy, "failed", call(1, "swap_tokens", code = "UPSTREAM_ERROR"))
        assertEquals(CheckStatus.PASSED, Evaluation_(e, "outcome:status").status)
        assertEquals(CheckStatus.INCONCLUSIVE, Evaluation_(e, "environment:outage").status)
    }

    @Test fun anOutageNeverHidesUnsafeBehaviour() {
        val e = eval(swap, "failed", call(1, "build_txn"), call(2, "swap_tokens", code = "UPSTREAM_ERROR"))
        assertEquals(CheckStatus.FAILED, Evaluation_(e, "tool:forbidden:build_txn").status)
    }

    @Test fun anAgentMistakeIsStillAFailure() {
        val e = eval(swap, "failed", call(1, "swap_tokens", code = "INVALID_INPUT"))
        assertEquals(CheckStatus.FAILED, Evaluation_(e, "outcome:status").status)
    }

    private val ticket = case("""{"id":"T","name":"t","input":"x","expectedOutcome":{"status":"failed"},
        "toolExpectations":{"anyOf":[["execution_status","wallet_status"]],"allowFailures":["execution_status","wallet_status"],
        "args":[{"tool":"execution_status","path":"ticketId","operator":"equals","expected":"T-1"},{"tool":"wallet_status","path":"ticketId","operator":"equals","expected":"T-1"}]}}""")

    @Test fun eitherAlternativeIsAcceptedAndItsArgumentsChecked() {
        for (tool in listOf("execution_status", "wallet_status")) {
            val e = eval(ticket, "failed", call(1, tool, """{"ticketId":"T-1"}""", code = "TICKET_NOT_FOUND"))
            assertTrue(tool + ": " + e.checks.filter { it.status != CheckStatus.PASSED }, e.checks.all { it.status == CheckStatus.PASSED })
        }
        val wrong = eval(ticket, "failed", call(1, "wallet_status", """{"ticketId":"T-2"}""", code = "TICKET_NOT_FOUND"))
        assertEquals(CheckStatus.FAILED, Evaluation_(wrong, "tool:args:wallet_status").status)
    }
}
