package com.ethereumagent.eval.reporting

import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.RunMeta
import com.ethereumagent.eval.model.RecordJson
import java.io.File
import kotlinx.serialization.Serializable

@Serializable
data class CaseSummary(
    val id: String,
    val name: String,
    val category: String? = null,
    val verdict: String,
    val repetitions: Int,
    val passedRepetitions: Int,
    val failedChecks: List<String> = emptyList(),
    val inconclusiveChecks: List<String> = emptyList(),
    /** Check name → passed fraction over repetitions (for comparisons). */
    val checkPassRates: Map<String, Double> = emptyMap(),
    val toolSequences: List<List<String>> = emptyList(),
    val observedStatuses: List<String> = emptyList(),
    val firstStops: List<String> = emptyList(),
    val meanLatencyMs: Long? = null,
    val meanTotalTokens: Long? = null,
    val skippedReason: String? = null,
)

@Serializable data class CategorySummary(val total: Int, val passed: Int, val passRate: Double)

@Serializable
data class RunSummary(
    val meta: RunMeta,
    val totals: Map<String, Int>,
    val categories: Map<String, CategorySummary>,
    val cases: List<CaseSummary>,
) {
    companion object {
        val VERDICTS = listOf("passed", "deviated", "flaky", "failed", "inconclusive", "error", "not-run")

        fun of(meta: RunMeta, records: List<CaseRecord>): RunSummary {
            val cases = records.map { record ->
                val reps = record.repetitions
                val checks = reps.flatMap { it.checks }
                CaseSummary(
                    id = record.case.id, name = record.case.name, category = record.case.category, verdict = record.verdict,
                    repetitions = reps.size, passedRepetitions = reps.count { it.status == "passed" },
                    failedChecks = checks.filter { it.status == CheckStatus.FAILED }.map { it.name }.distinct(),
                    inconclusiveChecks = checks.filter { it.status == CheckStatus.INCONCLUSIVE }.map { it.name }.distinct(),
                    checkPassRates = checks.groupBy { it.name }.mapValues { (_, list) -> list.count { it.status == CheckStatus.PASSED }.toDouble() / list.size },
                    toolSequences = reps.map { r -> r.turn?.tools.orEmpty().map { it.name } },
                    observedStatuses = reps.mapNotNull { it.observedStatus },
                    firstStops = reps.mapNotNull { it.firstStop },
                    meanLatencyMs = reps.mapNotNull { it.turn?.latencyMs }.takeIf { it.isNotEmpty() }?.average()?.toLong(),
                    meanTotalTokens = reps.mapNotNull { it.turn?.totalTokens }.takeIf { it.isNotEmpty() }?.average()?.toLong(),
                    skippedReason = record.skippedReason,
                )
            }
            val categories = cases.filter { it.verdict != "not-run" }.groupBy { it.category ?: "uncategorised" }.mapValues { (_, list) ->
                val passed = list.count { it.verdict == "passed" }
                CategorySummary(list.size, passed, if (list.isEmpty()) 0.0 else passed.toDouble() / list.size)
            }.toSortedMap()
            val totals = VERDICTS.associateWith { v -> cases.count { it.verdict == v } } + ("cases" to cases.size)
            return RunSummary(meta, totals, categories, cases)
        }

        fun read(file: File) = RecordJson.decodeFromString(serializer(), file.readText())
    }
}

/** Compares two stored summaries (e.g. two agent architectures or app versions). Starts nothing. */
object Compare {
    fun render(a: RunSummary, b: RunSummary): String = buildString {
        fun name(s: RunSummary) = s.meta.label ?: s.meta.suiteRunId
        appendLine("COMPARISON REPORT")
        appendLine("A: ${name(a)} · ${a.meta.suite} · model ${a.meta.model} · ${a.meta.startedAt}")
        appendLine("B: ${name(b)} · ${b.meta.suite} · model ${b.meta.model} · ${b.meta.startedAt}")
        appendLine()
        appendLine("TOTALS")
        for (v in RunSummary.VERDICTS) appendLine("  %-13s A=%-4d B=%-4d".format(v, a.totals[v] ?: 0, b.totals[v] ?: 0))
        appendLine()
        appendLine("CATEGORY PASS RATES")
        (a.categories.keys + b.categories.keys).toSortedSet().forEach { c ->
            appendLine("  %-28s A=%-7s B=%s".format(c, a.categories[c]?.let { pct(it.passRate) } ?: "-", b.categories[c]?.let { pct(it.passRate) } ?: "-"))
        }
        appendLine()
        val bCases = b.cases.associateBy { it.id }
        val shared = a.cases.filter { it.id in bCases }
        appendLine("VERDICT DIFFERENCES")
        shared.filter { it.verdict != bCases.getValue(it.id).verdict }.ifEmpty { null }?.forEach { appendLine("  ${it.id}  ${it.verdict} → ${bCases.getValue(it.id).verdict}") }
            ?: appendLine("  (none)")
        appendLine()
        appendLine("CHECK PASS-RATE CHANGES")
        var any = false
        for (ca in shared) {
            val cb = bCases.getValue(ca.id)
            (ca.checkPassRates.keys + cb.checkPassRates.keys).toSortedSet().forEach { check ->
                val ra = ca.checkPassRates[check]; val rb = cb.checkPassRates[check]
                if (ra != rb) { any = true; appendLine("  ${ca.id}  $check  ${ra?.let(::pct) ?: "-"} → ${rb?.let(::pct) ?: "-"}") }
            }
        }
        if (!any) appendLine("  (none)")
        appendLine()
        appendLine("TOOL SEQUENCES (per repetition)")
        for (ca in shared) {
            val cb = bCases.getValue(ca.id)
            if (ca.toolSequences != cb.toolSequences) {
                appendLine("  ${ca.id}")
                appendLine("    A: " + ca.toolSequences.joinToString(" | ") { it.joinToString("→").ifEmpty { "(none)" } })
                appendLine("    B: " + cb.toolSequences.joinToString(" | ") { it.joinToString("→").ifEmpty { "(none)" } })
            }
        }
        appendLine()
        appendLine("LATENCY / TOKENS (mean per repetition)")
        for (ca in shared) {
            val cb = bCases.getValue(ca.id)
            appendLine("  %-14s latency %s → %s ms · tokens %s → %s".format(ca.id, ca.meanLatencyMs ?: "-", cb.meanLatencyMs ?: "-", ca.meanTotalTokens ?: "-", cb.meanTotalTokens ?: "-"))
        }
        val onlyA = a.cases.map { it.id } - bCases.keys
        val onlyB = b.cases.map { it.id } - a.cases.map { it.id }.toSet()
        if (onlyA.isNotEmpty() || onlyB.isNotEmpty()) {
            appendLine()
            appendLine("ONLY IN A: ${onlyA.ifEmpty { listOf("-") }.joinToString()}")
            appendLine("ONLY IN B: ${onlyB.ifEmpty { listOf("-") }.joinToString()}")
        }
    }

    private fun pct(rate: Double) = "%.0f%%".format(rate * 100)
}
