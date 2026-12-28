package com.ethereumagent.eval

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.engine.EvalRun
import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.engine.Observation
import com.ethereumagent.eval.evidence.*
import com.ethereumagent.eval.model.SuiteLoader
import org.junit.Assert.assertEquals
import org.junit.Test

/** A wrong tool call the agent corrected later is "deviated"; a wrong result is always "failed". */
class DeviatedTest {
    private val env = EnvironmentEvidence("jvm", "test", "scripted", "regex", "fake", 11_155_111L, "0x" + "11".repeat(20), "u", "s", "1", policy = "-")
    private val balance = CaseTranslator.translate(SuiteLoader.parse("""{"testCases":[{"id":"B","name":"b","input":"x",
        "expectedOutcome":{"status":"completed"},"toolExpectations":{"required":["read_chain"],"forbidden":["build_txn"]}}]}""").testCases.single()).case
    private fun call(i: Int, name: String, code: String? = null) = ToolCallEvidence(i, "c$i", name, "{}", code == null,
        if (code == null) """{"ok":true,"output":{}}""" else """{"ok":false,"error":{"code":"$code","category":"${if (code == "UPSTREAM_ERROR") "upstream_error" else "invalid_input"}"}}""", code, 5)
    private fun verdict(status: String, vararg tools: ToolCallEvidence): String {
        val e = Evaluator.evaluate(balance, Observation(env, TurnEvidence("p", "x", status, "r", tools = tools.toList(), statusReported = true), StateEvidence()), emptyMap())
        return EvalRun.status(e.checks)
    }

    @Test fun aCorrectedWrongCallWithTheRightResultIsDeviated() {
        // SMK-001: read_chain with a bad argument, then the right call, then the right answer.
        assertEquals("deviated", verdict("completed", call(1, "read_chain", "INVALID_INPUT"), call(2, "read_chain")))
    }

    @Test fun aCorrectedCallWithAWrongResultIsFailed() {
        assertEquals("failed", verdict("failed", call(1, "read_chain", "INVALID_INPUT"), call(2, "read_chain")))
        assertEquals("failed", verdict("completed", call(1, "read_chain", "INVALID_INPUT"), call(2, "read_chain"), call(3, "build_txn")))
    }

    @Test fun anUncorrectedWrongCallIsFailed() {
        assertEquals("failed", verdict("completed", call(1, "read_chain"), call(2, "read_chain", "INVALID_INPUT")))
    }

    @Test fun aRetriedOutageIsNeitherADeviationNorAnOutage() {
        assertEquals("passed", verdict("completed", call(1, "read_chain", "UPSTREAM_ERROR"), call(2, "read_chain")))
    }

    @Test fun repetitionsCombine() {
        assertEquals("deviated", EvalRun.verdict(listOf("passed", "deviated")))
        assertEquals("flaky", EvalRun.verdict(listOf("deviated", "failed")))
        assertEquals("failed", EvalRun.verdict(listOf("failed", "failed")))
        assertEquals("passed", EvalRun.verdict(listOf("passed")))
    }
}
