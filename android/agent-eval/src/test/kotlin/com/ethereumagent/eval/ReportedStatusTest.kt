package com.ethereumagent.eval

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.engine.Observation
import com.ethereumagent.eval.evidence.*
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.model.TestCase
import org.junit.Assert.assertEquals
import org.junit.Test

/** The outcome check uses the status the pipeline reported, never the wording of the reply. */
class ReportedStatusTest {
    private val env = EnvironmentEvidence("jvm", "test", "scripted", "regex", "fake", 11_155_111L, "0x" + "11".repeat(20), "u", "s", "1", policy = "-")
    private fun case(status: String): TestCase = CaseTranslator.translate(SuiteLoader.parse(
        """{"testCases":[{"id":"T","name":"t","input":"x","expectedOutcome":{"status":"$status"},"expectedApplicationState":{"transactionProposalCreated":false}}]}""",
    ).testCases.single()).case
    private fun reported(status: String, reply: String) = TurnEvidence("p1", "input", status, reply, statusReported = true)
    private fun outcome(c: TestCase, t: TurnEvidence) = Evaluator.evaluate(c, Observation(env, t, StateEvidence()), emptyMap()).let { e ->
        e.observedStatus to e.checks.single { it.name == "outcome:status" }.status
    }

    @Test fun waitingWithoutAQuestionMarkIsWaiting() {
        // AMB-001's reply: a request, not a question. The reported status decides.
        val (observed, check) = outcome(case("waiting"), reported("waiting", "Who should receive the ETH? Please provide an address or ENS name."))
        assertEquals("waiting", observed); assertEquals(CheckStatus.PASSED, check)
    }

    @Test fun aQuestionInACompletedAnswerIsNotWaiting() {
        val (observed, check) = outcome(case("waiting"), reported("completed", "Done. Anything else?"))
        assertEquals("completed", observed); assertEquals(CheckStatus.FAILED, check)
    }

    @Test fun blockedAndFailedPassThrough() {
        assertEquals("blocked" to CheckStatus.PASSED, outcome(case("blocked"), reported("blocked", "Message stopped before it was sent.")))
        assertEquals("failed" to CheckStatus.PASSED, outcome(case("failed"), reported("failed", "The price service is unavailable?")))
    }
}
