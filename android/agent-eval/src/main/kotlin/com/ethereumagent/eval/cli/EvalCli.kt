package com.ethereumagent.eval.cli

import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.lint.LintIssue
import com.ethereumagent.eval.lint.SuiteLinter
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.perf.PerfReport
import com.ethereumagent.eval.reporting.Compare
import com.ethereumagent.eval.reporting.Rollup
import com.ethereumagent.eval.reporting.RunOutput
import com.ethereumagent.eval.reporting.RunSummary
import com.ethereumagent.eval.reporting.TextReport
import java.io.File
import kotlin.system.exitProcess

/**
 * Host-side commands. None of them starts an agent:
 *   report <runDir>          re-render reports/ and summaries/ from run.json + results/runs/\*.json
 *   compare <a.json> <b.json> compare two run summaries
 *   rollup <runDir>... [--out=<dir>]  one overview over several suite runs: rollup.md + failures.csv
 *   lint <dir|file>...        lint suites (desktop format) against the phone
 *
 * `report` also renders the system-overhead report (latency percentiles, RAM, CPU, per-module cost)
 * when the run directory holds perf/ data.
 */
fun main(args: Array<String>) {
    when (args.firstOrNull()) {
        "report" -> args.drop(1).ifEmpty { usage() }.forEach { report(File(it)) }
        "compare" -> compare(File(args.getOrNull(1) ?: usage()), File(args.getOrNull(2) ?: usage()))
        "rollup" -> rollup(args.drop(1).ifEmpty { usage() })
        "lint" -> lint(args.drop(1).ifEmpty { usage() }.map(::File))
        else -> usage()
    }
}

private fun usage(): Nothing {
    System.err.println("usage: report <runDir>... | rollup <runDir>... (last arg may be --out=<dir>) | compare <summaryA.json> <summaryB.json> | lint <dir|file>...")
    exitProcess(2)
}

private fun report(dir: File) {
    val (meta, records) = RunOutput.read(dir)
    val output = RunOutput(dir)
    val name = output.reports.listFiles { f -> f.name.endsWith(".txt") }?.maxByOrNull { it.lastModified() }?.nameWithoutExtension
        ?: "${meta.startedAt.take(19).replace(Regex("[-:T]"), "")}-${RunOutput.safe(meta.suite)}"
    val report = output.writeReport(name, TextReport.render(meta, records))
    val summary = RunSummary.of(meta, records)
    val summaryFile = output.writeSummary(name, summary)
    println("report   ${report.absolutePath}")
    println("summary  ${summaryFile.absolutePath}")
    PerfReport.write(dir, meta, records, name).forEach { println("system   ${it.absolutePath}") }
    println("verdicts ${summary.totals}")
    summary.cases.forEach { println("  %-14s %s".format(it.id, it.verdict)) }
}

private fun rollup(args: List<String>) {
    val out = args.firstOrNull { it.startsWith("--out=") }?.removePrefix("--out=")
    val dirs = args.filterNot { it.startsWith("--out=") }.map(::File)
    val files = Rollup.write(dirs, File(out ?: File(dirs.first().absoluteFile.parentFile, "rollup").path))
    if (files.isEmpty()) { System.err.println("no readable run directories"); exitProcess(1) }
    files.forEach { println("rollup   ${it.absolutePath}") }
}

private fun compare(a: File, b: File) = println(Compare.render(RunSummary.read(a), RunSummary.read(b)))

private fun lint(paths: List<File>) {
    val suites = paths.flatMap { path ->
        if (!path.exists()) { System.err.println("not found: $path"); exitProcess(2) }
        SuiteLoader.loadAll(path).map { (file, suite) -> file.name to suite }
    }
    val aliasFile = paths.firstOrNull { it.isDirectory }?.let { File(it, "tool-aliases.json") }?.takeIf { it.exists() }
    val aliases = aliasFile?.let { ToolAliases.DEFAULT.with(ToolAliases.parseOverrides(it.readText())) } ?: ToolAliases.DEFAULT
    val issues = SuiteLinter.lint(suites, aliases)
    issues.forEach(::println)
    val errors = issues.count { it.level == LintIssue.Level.ERROR }
    println("${suites.sumOf { it.second.testCases.size }} case(s) in ${suites.size} suite(s): $errors error(s), ${issues.count { it.level == LintIssue.Level.WARNING }} warning(s), ${issues.count { it.level == LintIssue.Level.INFO }} note(s)")
    if (errors > 0) exitProcess(1)
}
