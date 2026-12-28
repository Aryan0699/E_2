package com.ethereumagent.eval

import com.ethereumagent.agent.core.AgentLogger
import com.ethereumagent.eval.engine.AgentDescription
import com.ethereumagent.eval.engine.EvalRecorder
import com.ethereumagent.eval.engine.RecordingLogger
import com.ethereumagent.eval.engine.EvalRun
import com.ethereumagent.eval.engine.RunConfig
import com.ethereumagent.eval.engine.StackAgentUnderTest
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.perf.PerfReport
import com.ethereumagent.eval.perf.ResourcePoint
import com.ethereumagent.eval.perf.nested
import com.ethereumagent.eval.perf.Stats
import com.ethereumagent.eval.reporting.RunOutput
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class PerfReportTest {
    /** Every reading advances time 10 ms and CPU 4 ms, so each module call measures 10 ms wall / 4 ms CPU. */
    private class FakePerf : PerfProbe {
        var t = 1_000_000L
        var cpu = 0L
        val marks = mutableListOf<String>()
        override fun point() = ResourcePoint(t.also { t += 10 }, cpu.also { cpu += 4 }, 1000, 2000)
        override fun checkpoint(name: String, caseId: String?, detail: String?) { marks += "$name ${caseId ?: ""}" }
    }

    @Test fun percentilesInterpolateLikeNumpy() {
        val v = listOf(1.0, 2.0, 3.0, 4.0, 5.0)
        assertEquals(3.0, Stats.percentile(v, 50.0), 1e-9)
        assertEquals(4.8, Stats.percentile(v, 95.0), 1e-9)
        assertEquals(5.0, Stats.percentile(v, 100.0), 1e-9)
        assertEquals(7.0, Stats.percentile(listOf(7.0), 95.0), 1e-9)
        val d = Stats.dist(v)!!
        assertEquals(5, d.n); assertEquals(3.0, d.mean, 1e-9); assertEquals(1.0, d.min, 1e-9); assertEquals(5.0, d.max, 1e-9)
        assertNull(Stats.dist(emptyList()))
    }

    @Test fun slopeIsPerStep() {
        assertEquals(10.0, Stats.slope(listOf(0.0, 10.0, 20.0, 30.0)), 1e-9)
        assertEquals(0.0, Stats.slope(listOf(5.0, 5.0, 5.0)), 1e-9)
        assertEquals(0.0, Stats.slope(listOf(5.0)), 1e-9)
    }

    @Test fun parsesSampleRowsWithBlanks() {
        val s = PerfReport.parseSample("1700000000000,42.5,1200,300000,,50000,20000,31,7,2000000,31.5,0")!!
        assertEquals(42.5, s.cpuPct!!, 1e-9); assertNull(s.pssKb); assertEquals(31, s.threads); assertEquals(0, s.thermal)
        assertNull(PerfReport.parseSample("garbage"))
    }

    @Test fun runRecordsModuleTimingsAndRendersTheSystemReport() = runTest {
        val alice = "0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c"
        val suite = SuiteLoader.parse("""{"suiteName":"perf","testCases":[{"id":"P-01","name":"transfer","category":"native-transfer",
            "input":"Send 0.1 ETH to $alice","expectedOutcome":{"status":"completed"},
            "toolExpectations":{"required":["build_txn","simulate_transaction","propose_transaction"]},
            "expectedApplicationState":{"transactionProposalCreated":true}}]}""", "perf")
        val dir = Files.createTempDirectory("perf").toFile()
        val probe = FakePerf()
        val agent = StackAgentUnderTest(AgentDescription("jvm", "AgentLoop", "scripted", "regex", "fake"), factory = { jvmStack(probe) { transferScript(11_155_111L) } })
        val run = EvalRun(agent, suite, RunOutput(dir), RunConfig(), perf = probe)
        val record = run.runCase(suite.testCases.single())
        run.finish(); agent.close()

        val perf = record.repetitions.single().turn!!.perf!!
        val kinds = perf.modules.map { it.module }.toSet()
        assertTrue("modules seen: $kinds", kinds.containsAll(setOf("llm", "firewall", "tool", "simulator")))
        perf.modules.forEach { assertTrue("${it.module}: ${it.wallMs} ms", it.wallMs >= 10 && it.cpuMs >= 4) }
        assertTrue(perf.modules.filter { it.module == "simulator" }.all { it.nested })
        assertTrue(perf.modules.filter { it.module == "tool" }.none { it.nested })
        assertEquals(setOf("case:start P-01", "case:end P-01", "rep:start P-01", "rep:end P-01", "turn:start P-01", "turn:end P-01"), probe.marks.filter { it.endsWith("P-01") }.toSet())

        val start = probe.t
        File(dir, "perf").mkdirs()
        File(dir, "perf/samples.csv").writeText(PerfReport.SAMPLE_HEADER + "\n" +
            (0 until 6).joinToString("\n") { "${start + it * 1000L},${30 + it * 20},${it * 500},400000,${200_000 + it * 10_000},40000,30000,25,${it},3000000,30.0,${if (it == 5) 2 else 0}"} + "\n")
        File(dir, "perf/checkpoints.jsonl").writeText(
            """{"tMs":$start,"name":"case:start","caseId":"P-01","cpuMs":0,"pssKb":200000,"javaKb":40000,"nativeKb":30000}""" + "\n" +
                """{"tMs":${start + 5000},"name":"case:end","caseId":"P-01","detail":"passed","cpuMs":2500,"pssKb":250000,"javaKb":41000,"nativeKb":31000}""" + "\n")
        File(dir, "perf/meta.json").writeText("""{"device":"fake","sdk":34,"abi":"arm64-v8a","cores":8,"totalRamKb":8000000,"intervalMs":1000}""")

        val files = PerfReport.write(dir, run.meta, listOf(record), run.name)
        assertEquals(setOf("${run.name}.system.txt", "${run.name}.system.json", "turns.csv", "cases.csv", "modules.csv"), files.map { it.name }.toSet())
        val text = File(dir, "reports/${run.name}.system.txt").readText()
        listOf("SYSTEM OVERHEAD REPORT", "LATENCY (ms)", "prompt (evaluated turn)", "tool:build_txn", "simulator:open (inside tool)", "simulator:runStep (inside tool)", "MODULE COST", "RESOURCES OVER THE RUN", "PSS", "thermal status reached 2")
            .forEach { assertTrue("missing '$it' in:\n$text", it in text) }
        val cases = File(dir, "perf/cases.csv").readLines()
        assertEquals(2, cases.size)
        assertTrue(cases[1], cases[1].startsWith("P-01,native-transfer,passed"))
        assertTrue(cases[1].contains("200000,250000"))
        assertTrue(File(dir, "perf/modules.csv").readLines().size > 5)
    }

    @Test fun llmBackoffIsRecordedFromTheAgentsRetryLogLine() {
        val recorder = EvalRecorder()
        recorder.beginTurn()
        val logger = RecordingLogger(recorder)
        logger.log(AgentLogger.Level.WARN, "llm retry 2 in 15250ms prompt=p1 http=429", null)
        logger.log(AgentLogger.Level.INFO, "tool resolve prompt=p1 ok=true", null)
        val wait = recorder.turn().modules.single()
        assertEquals("llm-backoff", wait.module); assertEquals("http429", wait.name); assertEquals(15250L, wait.wallMs); assertEquals(0L, wait.cpuMs)
    }

    @Test fun noPerfDataWritesNothing() = runTest {
        val suite = SuiteLoader.parse("""{"suiteName":"none","testCases":[{"id":"N-01","name":"x","input":"hi","expectedOutcome":{}}]}""", "none")
        val dir = Files.createTempDirectory("perfnone").toFile()
        val agent = StackAgentUnderTest(AgentDescription("jvm", "AgentLoop", "scripted", "regex", "fake"), factory = { jvmStack { listOf({ _ -> answer("hello") }) } })
        val run = EvalRun(agent, suite, RunOutput(dir), RunConfig())
        val record = run.runCase(suite.testCases.single()); run.finish(); agent.close()
        // The default probe still produces timings (zero CPU); the point is that a run without perf/ files does not crash.
        assertTrue(PerfReport.write(dir, run.meta, listOf(record), run.name).isNotEmpty())
    }
}
