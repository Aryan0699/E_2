package com.ethereumagent.eval.reporting

import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.RunMeta
import com.ethereumagent.eval.perf.PerfReport
import com.ethereumagent.eval.perf.PerfSummary
import com.ethereumagent.eval.perf.Stats
import java.io.File
import java.util.Locale

/**
 * One overview over every suite of an instrumentation session (what `--suite all` produces):
 * rollup.md for reading, failures.csv for filtering failures with their system context.
 */
object Rollup {
    private class SuiteRun(val dir: File, val meta: RunMeta, val records: List<CaseRecord>, val summary: RunSummary, val perf: PerfSummary)

    fun write(dirs: List<File>, out: File): List<File> {
        out.mkdirs()
        val runs = dirs.mapNotNull { dir ->
            runCatching {
                val (meta, records) = RunOutput.read(dir)
                SuiteRun(dir, meta, records, RunSummary.of(meta, records), PerfReport.analyze(meta, records, PerfReport.load(dir)))
            }.getOrNull()
        }.sortedBy { it.meta.suite.lowercase() }
        if (runs.isEmpty()) return emptyList()
        return listOf(File(out, "rollup.md").also { it.writeText(markdown(runs)) }, File(out, "failures.csv").also { it.writeText(failuresCsv(runs)) })
    }

    private fun f(v: Double?, d: Int = 0) = v?.let { String.format(Locale.ROOT, "%.${d}f", it) } ?: "-"

    private fun markdown(runs: List<SuiteRun>): String = buildString {
        val first = runs.first().meta
        val totals = com.ethereumagent.eval.reporting.RunSummary.VERDICTS.associateWith { v -> runs.sumOf { it.summary.totals[v] ?: 0 } }
        val cases = runs.sumOf { it.summary.totals["cases"] ?: 0 }
        val ran = cases - (totals["not-run"] ?: 0)
        appendLine("# Eval roll-up")
        appendLine()
        appendLine("- Device: ${first.device}")
        appendLine("- Model: ${first.model} · ${first.agent}")
        appendLine("- Suites: ${runs.size} · cases: $cases (ran $ran)")
        appendLine("- Verdicts: " + totals.entries.joinToString(" · ") { "${it.key} ${it.value}" })
        if (ran > 0) appendLine("- Pass rate of cases that ran: ${f((totals["passed"] ?: 0) * 100.0 / ran, 1)}%")
        appendLine()

        val mainLatency = Stats.dist(runs.flatMap { r -> PerfReport.turnRows(r.records).filter { it.kind == "main" }.map { it.wallMs.toDouble() } })
        mainLatency?.let {
            appendLine("**Prompt latency across all suites** (n=${it.n}): p50 ${f(it.p50)} ms · p90 ${f(it.p90)} ms · p95 ${f(it.p95)} ms · p99 ${f(it.p99)} ms · max ${f(it.max)} ms")
            appendLine()
        }

        appendLine("## Suites")
        appendLine()
        appendLine("| suite | cases | passed | deviated | flaky | failed | inconclusive | error | not-run | prompt p50 ms | prompt p95 ms | cpu p95 % (1 core) | peak PSS MB | PSS trend KB/case | monitored s |")
        appendLine("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        runs.forEach { r ->
            val t = r.summary.totals
            val pss = r.perf.resources.firstOrNull { it.name == "PSS" }
            val trend = r.perf.trends.firstOrNull { it.metric == "PSS" }
            appendLine("| ${r.meta.suite} | ${t["cases"]} | ${t["passed"]} | ${t["deviated"] ?: 0} | ${t["flaky"]} | ${t["failed"]} | ${t["inconclusive"]} | ${t["error"]} | ${t["not-run"]} | " +
                "${f(r.perf.promptLatencyMs?.p50)} | ${f(r.perf.promptLatencyMs?.p95)} | ${f(r.perf.cpuPctOfOneCore?.p95)} | ${f(pss?.peak)} | ${trend?.let { f(it.kbPerCase) } ?: "-"} | ${f(r.perf.durationS)} |")
        }
        appendLine()

        val failing = runs.flatMap { r -> r.records.filter { it.verdict in setOf("failed", "error", "flaky") }.map { r to it } }
        appendLine("## Failures by first stop")
        appendLine()
        if (failing.isEmpty()) appendLine("None.") else {
            failing.groupBy { (_, c) -> c.repetitions.firstOrNull { it.status != "passed" }?.firstStop ?: "-" }.toSortedMap().forEach { (stop, list) ->
                appendLine("- **$stop**: ${list.size} case(s) — " + list.take(12).joinToString(", ") { (r, c) -> "${r.meta.suite}/${c.case.id}" } + if (list.size > 12) ", …" else "")
            }
        }
        appendLine()

        val slow = runs.flatMap { r -> PerfReport.turnRows(r.records).filter { it.kind == "main" }.map { r.meta.suite to it } }.sortedByDescending { it.second.wallMs }.take(10)
        if (slow.isNotEmpty()) {
            appendLine("## Ten slowest prompts")
            appendLine()
            appendLine("| case | wall ms | dominated by | llm ms | rate-limit wait ms | tools ms | firewall ms | injection ms | agent ms | tokens |")
            appendLine("|---|---:|---|---:|---:|---:|---:|---:|---:|---:|")
            slow.forEach { (suite, t) -> appendLine("| $suite/${t.caseId} | ${t.wallMs} | ${t.dominant} | ${t.llmMs} | ${t.backoffMs} | ${t.toolMs} | ${t.firewallMs} | ${t.injectionMs} | ${t.agentOverheadMs} | ${t.totalTokens ?: "-"} |") }
            appendLine()
        }

        val findings = runs.flatMap { r -> r.perf.anomalies.filterNot { it.startsWith("slow prompt") }.map { "${r.meta.suite}: $it" } }
        if (findings.isNotEmpty()) {
            appendLine("## System findings")
            appendLine()
            findings.forEach { appendLine("- $it") }
            appendLine()
        }
        appendLine("Per-suite detail: `<suite dir>/reports/*.txt` (failures), `*.system.txt` (system overhead), `perf/*.csv` (flat tables).")
    }

    private fun failuresCsv(runs: List<SuiteRun>): String {
        val header = listOf("suite", "case", "category", "verdict", "first_stop", "first_stop_detail", "failed_checks", "observed_status", "tools", "turn_ms", "model_calls", "tokens", "peak_pss_mb", "cpu_pct", "thermal_max")
        val rows = runs.flatMap { r ->
            val perfByCase = r.perf.cases.associateBy { it.caseId }
            r.records.filter { it.verdict in setOf("failed", "error", "flaky", "inconclusive", "deviated") }.map { c ->
                val rep = c.repetitions.firstOrNull { it.status != "passed" } ?: c.repetitions.firstOrNull()
                val perf = perfByCase[c.case.id]
                listOf(
                    r.meta.suite, c.case.id, c.case.category, c.verdict, rep?.firstStop, rep?.firstStopDetail,
                    rep?.checks?.filter { it.status == CheckStatus.FAILED || it.status == CheckStatus.DEVIATED }?.joinToString("; ") { it.name }, rep?.observedStatus,
                    rep?.turn?.tools?.joinToString("→") { it.name }, rep?.turn?.latencyMs, rep?.turn?.modelCalls, rep?.turn?.totalTokens,
                    perf?.peakPssKb?.let { it / 1024 }, perf?.cpuPct?.let { String.format(Locale.ROOT, "%.0f", it) }, perf?.thermalMax,
                )
            }
        }
        fun cell(v: Any?): String = (v?.toString() ?: "").let { if (',' in it || '"' in it || '\n' in it) "\"" + it.replace("\"", "\"\"") + "\"" else it }
        return (listOf(header.joinToString(",")) + rows.map { row -> row.joinToString(",", transform = ::cell) }).joinToString("\n") + "\n"
    }
}
