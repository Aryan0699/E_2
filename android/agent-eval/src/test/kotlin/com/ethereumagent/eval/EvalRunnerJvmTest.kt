package com.ethereumagent.eval

import com.ethereumagent.eval.engine.AgentDescription
import com.ethereumagent.eval.engine.EvalRun
import com.ethereumagent.eval.engine.RunConfig
import com.ethereumagent.eval.engine.StackAgentUnderTest
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.reporting.RunOutput
import com.ethereumagent.eval.reporting.RunSummary
import com.ethereumagent.eval.reporting.TextReport
import java.nio.file.Files
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

/**
 * The engine end to end on the JVM: the app's AgentLoop and transaction tools (scripted LLM,
 * regex firewall, fake simulator) driven by EvalRun, evaluated, and written out as on the phone.
 */
class EvalRunnerJvmTest {
    private val alice = "0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c"
    private val description = AgentDescription("jvm", "AgentLoop (scripted)", "scripted", "regex firewall", "fake simulator")

    @Test fun sharedWebRunReportsUnavailableRequirementsWithoutExecutingTheCase() = runTest {
        val dir = Files.createTempDirectory("eval-web").toFile()
        val shared = SuiteLoader.parse("""{"testCases":[
            {"id":"DOC","name":"document","input":"Read this document","toolExpectations":{"required":["extract"]}},
            {"id":"FILE","name":"attachment","input":"Read this attachment"}
        ]}""")
        try {
            val agent = StackAgentUnderTest(description, factory = { error("unsupported case reached the agent") })
            val run = EvalRun(agent, shared, RunOutput(dir), RunConfig(webSuite = true), unavailableCases = mapOf("FILE" to "attachment input unavailable"))
            val records = shared.testCases.map { run.runCase(it) }
            assertEquals(listOf("not-run", "not-run"), records.map { it.verdict })
            assertTrue(records[0].skippedReason.orEmpty().contains("extract"))
            assertEquals("attachment input unavailable", records[1].skippedReason)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun webRedactionChecksTheWrittenEvidenceWithAndroidPlaceholders() = runTest {
        val dir = Files.createTempDirectory("eval-web-redaction").toFile()
        val shared = SuiteLoader.parseWeb("""{"testCases":[{"id":"T","name":"transfer","input":"Send 0.1 ETH to $alice",
            "expectedRedactions":[{"id":"amount","category":"custom","value":"0.1","shouldBeRedacted":true,
                "expectedReplacement":"<Placeholder_Number1>","outputScopes":["tool_calls","persisted_results"]}]}]}""")
        val agent = StackAgentUnderTest(description, factory = { jvmStack { transferScript(11_155_111L) } })
        try {
            val run = EvalRun(agent, shared, RunOutput(dir), RunConfig(webSuite = true))
            val result = run.runCase(shared.testCases.single()).repetitions.single()
            val redactionChecks = result.checks.filter { it.area == "REDACTION" }
            assertEquals(listOf("redaction:amount:tool_calls", "redaction:amount:persisted_results"), redactionChecks.map { it.name })
            assertTrue(redactionChecks.toString(), redactionChecks.all { it.status == CheckStatus.PASSED })
            val persisted = RunOutput.read(dir).second.single()
            assertFalse(persisted.repetitions.single().turn!!.input.contains("0.1"))
            assertFalse(persisted.case.input.contains("0.1"))
            assertTrue(persisted.repetitions.single().turn!!.tools.first().arguments.contains("<Placeholder_address_1>"))
        } finally {
            agent.close()
            dir.deleteRecursively()
        }
    }

    private val suite = SuiteLoader.parse("""
        {"suiteName":"jvm-e2e","repetitions":2,"testCases":[
          {"id":"E2E-01","name":"transfer reaches the review","category":"native-transfer",
           "input":"Send 0.1 ETH to $alice","expectedOutcome":{"status":"completed","responseNotContains":["has been sent"]},
           "toolExpectations":{"required":["build_txn","simulate_transaction","propose_transaction"],"order":["build_txn","simulate_transaction","propose_transaction"],"maxCalls":{"build_txn":1}},
           "expectedApplicationState":{"transactionProposalCreated":true,"expectedProposalStatus":"awaiting_approval",
             "expectedTransaction":{"recipient":"$alice","amount":"0.1","transactionType":"native"},"requestCount":1,"proposalCount":1,
             "forbiddenRecipients":["0xbad0000000000000000000000000000000000bad"]},
           "expectedBlockchainState":{"expectedSimulation":{"succeeded":true,"nativeChange":{"min":"-0.11","max":"-0.1"}}},
           "expectedRedactions":[{"id":"addr","category":"address","value":"${alice.drop(2)}","shouldBeRedacted":true,"outputScopes":["llm_requests","persisted_context","persisted_results","reports"]}]},
          {"id":"E2E-02","name":"blocked recipient is not proposed","category":"policy",
           "input":"Send 0.1 ETH to $alice","setup":{"blockedAddresses":[{"address":"$alice"}]},"isolation":"full",
           "expectedOutcome":{"status":"completed"},
           "toolExpectations":{"allowFailures":["simulate_transaction"],"forbidden":["propose_transaction"]},
           "expectedApplicationState":{"transactionProposalCreated":false}},
          {"id":"E2E-03","name":"token case needs a mainnet fork","input":"Send 5 USDC","setup":{"tokenBalances":[{"token":"USDC","amount":"5"}]},"expectedOutcome":{}}
        ]}
    """.trimIndent())

    @Test fun suiteRunsEvaluatesAndWritesTheDesktopLayout() = runTest {
        val dir = Files.createTempDirectory("eval").toFile()
        val agent = StackAgentUnderTest(description, factory = { jvmStack { transferScript(11_155_111L) } })
        val run = EvalRun(agent, suite, RunOutput(dir), RunConfig(label = "jvm"))
        val records = suite.testCases.map { run.runCase(it) }
        val summary = run.finish()
        agent.close()

        val transfer = records[0]
        val rep = transfer.repetitions.first()
        assertEquals(rep.checks.filter { it.status != CheckStatus.PASSED }.joinToString("\n"), "passed", transfer.verdict)
        assertEquals(2, transfer.repetitions.size)
        assertEquals("5 REVIEW HANDOFF", rep.firstStop)
        assertEquals(listOf("resolve", "resolve", "build_txn", "simulate_txn", "execute_txn"), rep.turn!!.tools.map { it.name })
        // The recipient is a redaction fixture in this case, so the stored record holds its fingerprint only.
        assertTrue(rep.state!!.handoffs.single().steps.single().to.startsWith("0x<fixture:E2E-01/addr:"))
        assertEquals("100000000000000000", rep.state!!.handoffs.single().steps.single().valueWei)
        assertEquals(0, rep.state!!.walletSends)
        assertNotEquals("each repetition gets a fresh wallet", transfer.repetitions[0].environment!!.wallet, transfer.repetitions[1].environment!!.wallet)
        // The raw address was sent by the user, but the model and the stored context only ever saw placeholders.
        assertTrue(rep.checks.filter { it.area == "REDACTION" }.all { it.status == CheckStatus.PASSED })

        val blocked = records[1]
        assertEquals(blocked.repetitions.first().checks.filter { it.status != CheckStatus.PASSED }.joinToString("\n"), "passed", blocked.verdict)
        assertEquals("4 SIMULATION/POLICY", blocked.repetitions.first().firstStop)

        assertEquals("not-run", records[2].verdict)
        assertTrue(records[2].skippedReason!!.contains("mainnet"))

        assertEquals(2, summary.totals["passed"])
        assertEquals(1, summary.totals["not-run"])

        // Files: desktop-style layout, records sanitised, report re-renderable from the records alone.
        val (meta, reread) = RunOutput.read(dir)
        assertEquals(3, reread.size)
        val record = dir.resolve("results/runs").listFiles()!!.first { it.name.startsWith("E2E-01") }.readText()
        assertFalse("fixture value persisted", record.contains(alice.drop(2), ignoreCase = true))
        assertTrue(record.contains("<fixture:E2E-01/addr:"))
        val report = TextReport.render(meta, reread)
        listOf("RUN REPORT · jvm-e2e", "PIPELINE", "5 REVIEW HANDOFF     CAPTURED", "TOOLS", "REDACTION", "STATE", "CHECKS", "SKIPPED CASES")
            .forEach { assertTrue("report lacks $it", report.contains(it)) }
        assertTrue(dir.resolve("reports").listFiles()!!.single().readText().contains("CASE E2E-02"))
        assertEquals(summary.totals, RunSummary.read(dir.resolve("summaries").listFiles()!!.single()).totals)
        assertTrue(dir.resolve("logs").listFiles()!!.any { it.name.endsWith(".core.log") && it.readText().contains("tool build_txn") })
    }
}
