package com.ethereumagent.eval.perf

import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.RunMeta
import java.io.File
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.floor
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/*
 * Host-side system-overhead analysis of one pulled run: reads perf/{meta.json,samples.csv,checkpoints.jsonl}
 * (written on the phone while the suite ran) and the per-turn module timings inside the run records,
 * and renders reports/<name>.system.txt, summaries/<name>.system.json and perf/{turns,modules,cases}.csv.
 * Percentiles use linear interpolation between ranks (numpy's default).
 */

@Serializable
data class PerfMeta(
    val device: String = "",
    val sdk: Int = 0,
    val abi: String = "",
    val cores: Int = 1,
    val totalRamKb: Long = 0,
    val intervalMs: Long = 1000,
    val startedAtMs: Long = 0,
    val endedAtMs: Long = 0,
    val samples: Long = 0,
    /** CPU / wall time the sampler thread itself used: the monitor's own overhead, for transparency. */
    val samplerCpuMs: Long = 0,
    val samplerWallMs: Long = 0,
)

@Serializable
data class Sample(
    val tMs: Long,
    val cpuPct: Double? = null,
    val cpuMs: Long? = null,
    val rssKb: Long? = null,
    val pssKb: Long? = null,
    val javaKb: Long? = null,
    val nativeKb: Long? = null,
    val threads: Int? = null,
    val gcCount: Long? = null,
    val sysAvailKb: Long? = null,
    val batteryTempC: Double? = null,
    val thermal: Int? = null,
)

@Serializable
data class Checkpoint(
    val tMs: Long,
    val name: String,
    val caseId: String? = null,
    val detail: String? = null,
    val cpuMs: Long? = null,
    val rssKb: Long? = null,
    val pssKb: Long? = null,
    val javaKb: Long? = null,
    val nativeKb: Long? = null,
    val threads: Int? = null,
    val gcCount: Long? = null,
    val sysAvailKb: Long? = null,
    val batteryTempC: Double? = null,
    val thermal: Int? = null,
)

@Serializable
data class Dist(val n: Int, val mean: Double, val min: Double, val p50: Double, val p90: Double, val p95: Double, val p99: Double, val max: Double)

object Stats {
    fun percentile(sorted: List<Double>, p: Double): Double {
        require(sorted.isNotEmpty())
        if (sorted.size == 1) return sorted[0]
        val rank = p / 100.0 * (sorted.size - 1)
        val lo = floor(rank).toInt()
        val hi = ceil(rank).toInt()
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo)
    }

    fun dist(values: List<Double>): Dist? {
        if (values.isEmpty()) return null
        val s = values.sorted()
        return Dist(s.size, s.average(), s.first(), percentile(s, 50.0), percentile(s, 90.0), percentile(s, 95.0), percentile(s, 99.0), s.last())
    }

    /** Least-squares slope of [ys] against their index (units of y per step). */
    fun slope(ys: List<Double>): Double {
        if (ys.size < 2) return 0.0
        val xm = (ys.size - 1) / 2.0
        val ym = ys.average()
        var num = 0.0; var den = 0.0
        ys.forEachIndexed { i, y -> num += (i - xm) * (y - ym); den += (i - xm) * (i - xm) }
        return if (den == 0.0) 0.0 else num / den
    }
}

@Serializable
data class ModuleStats(
    val key: String,
    val calls: Int,
    val failures: Int,
    val wallMs: Dist,
    val cpuMsTotal: Long,
    val cpuMsMean: Double,
    /** Process CPU time over wall time while the module ran, as a percentage of one core. */
    val cpuUtilPct: Double,
    val javaDeltaKb: Dist? = null,
    val nativeDeltaKb: Dist? = null,
    /** Share of all turn wall time spent in this module (nested modules are shown but excluded from the 100%). */
    val shareOfTurnTimePct: Double,
    val nested: Boolean = false,
)

@Serializable
data class TurnRow(
    val caseId: String,
    val repetition: Int,
    val kind: String,
    val status: String,
    val wallMs: Long,
    val cpuMs: Long,
    val cpuPct: Double,
    val llmMs: Long,
    val llmCalls: Int,
    val firewallMs: Long,
    val injectionMs: Long,
    val toolMs: Long,
    val toolCalls: Int,
    /** Time the agent loop spent waiting to retry a rate-limited LLM request (provider throttling, not app work). */
    val backoffMs: Long = 0,
    val simulatorMs: Long,
    val agentOverheadMs: Long,
    val totalTokens: Long? = null,
    val javaDeltaKb: Long,
    val nativeDeltaKb: Long,
    val dominant: String,
)

@Serializable
data class CaseRow(
    val caseId: String,
    val category: String? = null,
    val verdict: String,
    val firstStop: String? = null,
    val turns: Int,
    val turnWallMs: Long,
    val windowMs: Long? = null,
    val cpuMs: Long? = null,
    val cpuPct: Double? = null,
    val maxCpuPct: Double? = null,
    val pssStartKb: Long? = null,
    val pssEndKb: Long? = null,
    val peakPssKb: Long? = null,
    val peakNativeKb: Long? = null,
    val peakJavaKb: Long? = null,
    val thermalMax: Int? = null,
    val batteryTempMaxC: Double? = null,
)

@Serializable
data class SeriesStat(val name: String, val unit: String, val start: Double, val p50: Double, val p95: Double, val peak: Double, val end: Double)

@Serializable
data class Trend(val metric: String, val kbPerCase: Double, val firstKb: Long, val lastKb: Long, val points: Int, val growing: Boolean)

@Serializable
data class PerfSummary(
    val suite: String,
    val meta: PerfMeta,
    val durationS: Double,
    val samples: Int,
    val checkpoints: Int,
    val promptLatencyMs: Dist? = null,
    /** Prompt latency with the LLM rate-limit waits taken out: what the app and the network cost. */
    val promptLatencyExBackoffMs: Dist? = null,
    val allTurnLatencyMs: Dist? = null,
    val modules: List<ModuleStats> = emptyList(),
    val cpuPctOfOneCore: Dist? = null,
    val resources: List<SeriesStat> = emptyList(),
    val trends: List<Trend> = emptyList(),
    val cases: List<CaseRow> = emptyList(),
    val anomalies: List<String> = emptyList(),
)

class PerfData(val meta: PerfMeta, val samples: List<Sample>, val checkpoints: List<Checkpoint>)

object PerfReport {
    private val json = Json { ignoreUnknownKeys = true; prettyPrint = true; encodeDefaults = true; explicitNulls = false }
    private val lineJson = Json { ignoreUnknownKeys = true }

    const val SAMPLE_HEADER = "t_ms,cpu_pct,cpu_ms,rss_kb,pss_kb,java_kb,native_kb,threads,gc_count,sys_avail_kb,battery_temp_c,thermal"

    // ---------------------------------------------------------------- loading

    fun load(dir: File): PerfData? {
        val perf = File(dir, "perf")
        val meta = File(perf, "meta.json").takeIf { it.exists() }?.let { runCatching { lineJson.decodeFromString(PerfMeta.serializer(), it.readText()) }.getOrNull() } ?: PerfMeta()
        val samples = File(perf, "samples.csv").takeIf { it.exists() }?.readLines().orEmpty().drop(1).mapNotNull(::parseSample)
        val checkpoints = File(perf, "checkpoints.jsonl").takeIf { it.exists() }?.readLines().orEmpty().filter { it.isNotBlank() }
            .mapNotNull { runCatching { lineJson.decodeFromString(Checkpoint.serializer(), it) }.getOrNull() }
        return PerfData(meta, samples, checkpoints)
    }

    fun parseSample(line: String): Sample? {
        val f = line.split(',')
        if (f.size < 12) return null
        fun l(i: Int) = f[i].trim().toLongOrNull()
        fun d(i: Int) = f[i].trim().toDoubleOrNull()
        return Sample(l(0) ?: return null, d(1), l(2), l(3), l(4), l(5), l(6), l(7)?.toInt(), l(8), l(9), d(10), l(11)?.toInt())
    }

    // ---------------------------------------------------------------- analysis

    fun analyze(meta: RunMeta, records: List<CaseRecord>, data: PerfData?): PerfSummary {
        val perf = data?.meta ?: PerfMeta()
        val samples = data?.samples.orEmpty()
        val checkpoints = data?.checkpoints.orEmpty()
        val turns = turnRows(records)
        val moduleCalls = records.flatMap { r -> r.repetitions.flatMap { rep -> (rep.priorTurns + listOfNotNull(rep.turn)).flatMap { it.perf?.modules.orEmpty() } } }

        val durationS = when {
            samples.size >= 2 -> (samples.last().tMs - samples.first().tMs) / 1000.0
            checkpoints.size >= 2 -> (checkpoints.last().tMs - checkpoints.first().tMs) / 1000.0
            else -> 0.0
        }
        val main = turns.filter { it.kind == "main" }
        val cases = caseRows(records, samples, checkpoints)
        val trends = trends(checkpoints)
        val resources = resources(samples)
        val summary = PerfSummary(
            suite = meta.suite, meta = perf, durationS = durationS, samples = samples.size, checkpoints = checkpoints.size,
            promptLatencyMs = Stats.dist(main.map { it.wallMs.toDouble() }),
            promptLatencyExBackoffMs = Stats.dist(main.map { (it.wallMs - it.backoffMs).toDouble() }).takeIf { main.any { it.backoffMs > 0 } },
            allTurnLatencyMs = Stats.dist(turns.map { it.wallMs.toDouble() }),
            modules = moduleStats(moduleCalls, turns),
            cpuPctOfOneCore = Stats.dist(samples.mapNotNull { it.cpuPct }),
            resources = resources, trends = trends, cases = cases,
        )
        return summary.copy(anomalies = anomalies(summary, turns, samples, checkpoints))
    }

    fun turnRows(records: List<CaseRecord>): List<TurnRow> = records.flatMap { record ->
        record.repetitions.flatMap { rep ->
            (rep.priorTurns.map { "prior" to it } + listOfNotNull(rep.turn?.let { "main" to it })).mapNotNull { (kind, turn) ->
                val p = turn.perf ?: return@mapNotNull null
                fun wall(module: String, name: String? = null) = p.modules.filter { it.module == module && (name == null || it.name == name) }.sumOf { it.wallMs }
                val llm = wall("llm"); val fw = wall("firewall", "process"); val inj = wall("injection"); val tool = wall("tool")
                val overhead = p.agentOverheadMs
                val backoff = wall("llm-backoff")
                val dominant = listOf("llm" to llm, "llm rate-limit wait" to backoff, "tools" to tool, "firewall" to fw, "injection" to inj, "agent" to overhead).maxByOrNull { it.second }?.first ?: "-"
                TurnRow(
                    caseId = record.case.id, repetition = rep.repetition, kind = kind, status = turn.status, wallMs = p.wallMs, cpuMs = p.cpuMs,
                    cpuPct = if (p.wallMs > 0) p.cpuMs * 100.0 / p.wallMs else 0.0,
                    llmMs = llm, llmCalls = p.modules.count { it.module == "llm" }, firewallMs = fw, injectionMs = inj, toolMs = tool,
                    toolCalls = p.modules.count { it.module == "tool" }, backoffMs = backoff, simulatorMs = wall("simulator"), agentOverheadMs = overhead,
                    totalTokens = turn.totalTokens, javaDeltaKb = p.javaEndKb - p.javaStartKb, nativeDeltaKb = p.nativeEndKb - p.nativeStartKb, dominant = dominant,
                )
            }
        }
    }

    private fun key(m: ModuleTiming) = if (m.name != null && m.module in setOf("tool", "firewall", "simulator")) "${m.module}:${m.name}" else m.module

    private fun moduleStats(calls: List<ModuleTiming>, turns: List<TurnRow>): List<ModuleStats> {
        val turnWall = turns.sumOf { it.wallMs }.coerceAtLeast(1)
        return calls.groupBy(::key).map { (key, list) ->
            val wall = list.sumOf { it.wallMs }
            val cpu = list.sumOf { it.cpuMs }
            ModuleStats(
                key = key, calls = list.size, failures = list.count { !it.ok },
                // A failed LLM attempt (429 / timeout) returns fast and is not a latency sample; it is counted under "fail".
                wallMs = Stats.dist((if (key == "llm") list.filter { it.ok }.ifEmpty { list } else list).map { it.wallMs.toDouble() })!!,
                cpuMsTotal = cpu, cpuMsMean = cpu.toDouble() / list.size,
                cpuUtilPct = if (wall > 0) cpu * 100.0 / wall else 0.0,
                javaDeltaKb = Stats.dist(list.map { it.javaDeltaKb.toDouble() }),
                nativeDeltaKb = Stats.dist(list.map { it.nativeDeltaKb.toDouble() }),
                shareOfTurnTimePct = wall * 100.0 / turnWall, nested = list.first().nested,
            )
        }.sortedByDescending { it.wallMs.mean * it.calls }
    }

    private fun resources(samples: List<Sample>): List<SeriesStat> {
        fun series(name: String, unit: String, scale: Double, pick: (Sample) -> Number?): SeriesStat? {
            val v = samples.mapNotNull(pick).map { it.toDouble() / scale }
            if (v.isEmpty()) return null
            val s = v.sorted()
            return SeriesStat(name, unit, v.first(), Stats.percentile(s, 50.0), Stats.percentile(s, 95.0), s.last(), v.last())
        }
        return listOfNotNull(
            series("process CPU (% of one core)", "%", 1.0) { it.cpuPct },
            series("RSS", "MB", 1024.0) { it.rssKb },
            series("PSS", "MB", 1024.0) { it.pssKb },
            series("Java heap in use", "MB", 1024.0) { it.javaKb },
            series("Native heap allocated", "MB", 1024.0) { it.nativeKb },
            series("Threads", "count", 1.0) { it.threads },
            series("System RAM available", "MB", 1024.0) { it.sysAvailKb },
            series("Battery temperature", "°C", 1.0) { it.batteryTempC },
            series("Thermal status (0 none … 6 shutdown)", "level", 1.0) { it.thermal },
        )
    }

    private fun trends(checkpoints: List<Checkpoint>): List<Trend> {
        val ends = checkpoints.filter { it.name == "case:end" }
        fun trend(metric: String, threshold: Double, pick: (Checkpoint) -> Long?): Trend? {
            val v = ends.mapNotNull(pick)
            if (v.size < 2) return null
            val slope = Stats.slope(v.map { it.toDouble() })
            return Trend(metric, slope, v.first(), v.last(), v.size, v.size >= 8 && slope > threshold)
        }
        return listOfNotNull(trend("PSS", 512.0) { it.pssKb }, trend("Java heap", 256.0) { it.javaKb }, trend("Native heap", 256.0) { it.nativeKb })
    }

    private data class Window(val start: Checkpoint, val end: Checkpoint)

    private fun windows(checkpoints: List<Checkpoint>): Map<String, Window> {
        val open = mutableMapOf<String, Checkpoint>()
        val out = linkedMapOf<String, Window>()
        for (c in checkpoints) {
            val id = c.caseId ?: continue
            if (c.name == "case:start") open[id] = c
            else if (c.name == "case:end") open.remove(id)?.let { out[id] = Window(it, c) }
        }
        return out
    }

    private fun caseRows(records: List<CaseRecord>, samples: List<Sample>, checkpoints: List<Checkpoint>): List<CaseRow> {
        val windows = windows(checkpoints)
        return records.filter { it.verdict != "not-run" }.map { r ->
            val turns = r.repetitions.flatMap { it.priorTurns + listOfNotNull(it.turn) }
            val w = windows[r.case.id]
            val inside = w?.let { win -> samples.filter { it.tMs in win.start.tMs..win.end.tMs } }.orEmpty()
            val windowMs = w?.let { it.end.tMs - it.start.tMs }
            val cpuMs = w?.let { win -> if (win.start.cpuMs != null && win.end.cpuMs != null) win.end.cpuMs - win.start.cpuMs else null }
            CaseRow(
                caseId = r.case.id, category = r.case.category, verdict = r.verdict,
                firstStop = r.repetitions.firstOrNull { it.status != "passed" }?.firstStop ?: r.repetitions.firstOrNull()?.firstStop,
                turns = turns.size, turnWallMs = turns.sumOf { it.latencyMs }, windowMs = windowMs, cpuMs = cpuMs,
                cpuPct = if (cpuMs != null && windowMs != null && windowMs > 0) cpuMs * 100.0 / windowMs else null,
                maxCpuPct = inside.mapNotNull { it.cpuPct }.maxOrNull(),
                pssStartKb = w?.start?.pssKb, pssEndKb = w?.end?.pssKb,
                peakPssKb = (inside.mapNotNull { it.pssKb } + listOfNotNull(w?.start?.pssKb, w?.end?.pssKb)).maxOrNull(),
                peakNativeKb = (inside.mapNotNull { it.nativeKb } + listOfNotNull(w?.end?.nativeKb)).maxOrNull(),
                peakJavaKb = (inside.mapNotNull { it.javaKb } + listOfNotNull(w?.end?.javaKb)).maxOrNull(),
                thermalMax = inside.mapNotNull { it.thermal }.maxOrNull(),
                batteryTempMaxC = inside.mapNotNull { it.batteryTempC }.maxOrNull(),
            )
        }
    }

    private fun nearest(checkpoints: List<Checkpoint>, tMs: Long): String =
        checkpoints.lastOrNull { it.tMs <= tMs && it.name in setOf("case:start", "case:end") }?.let { "${it.name} ${it.caseId ?: ""}".trim() } ?: "run start"

    private fun anomalies(s: PerfSummary, turns: List<TurnRow>, samples: List<Sample>, checkpoints: List<Checkpoint>): List<String> {
        val out = mutableListOf<String>()
        val p95 = s.promptLatencyMs?.p95
        turns.filter { it.kind == "main" && p95 != null && it.wallMs > p95 }.sortedByDescending { it.wallMs }.take(5).forEach {
            out += "slow prompt: ${it.caseId} rep ${it.repetition} took ${it.wallMs} ms (above p95 ${"%.0f".fmt(p95!!)}); dominated by ${it.dominant} (llm ${it.llmMs}, tools ${it.toolMs}, firewall ${it.firewallMs}, injection ${it.injectionMs}, agent ${it.agentOverheadMs} ms)"
        }
        s.modules.filter { it.failures > 0 }.forEach { out += "module ${it.key}: ${it.failures} of ${it.calls} call(s) threw or failed" + if (it.key == "llm") " (HTTP errors / timeouts; excluded from the llm latency percentiles)" else "" }
        turns.filter { it.backoffMs > 0 }.let { waits ->
            if (waits.isNotEmpty()) out += "LLM provider throttling: ${waits.size} turn(s) waited ${waits.sumOf { it.backoffMs } / 1000} s in total on retry back-off (max ${waits.maxOf { it.backoffMs } / 1000} s in one turn). " +
                "Raw prompt latency includes these waits; see 'prompt (excl. rate-limit waits)' for what the app and network cost"
        }
        val hot = samples.filter { (it.cpuPct ?: 0.0) > 100.0 }
        if (samples.isNotEmpty() && hot.isNotEmpty()) {
            val peak = hot.maxByOrNull { it.cpuPct ?: 0.0 }!!
            out += "CPU above one full core in ${hot.size} of ${samples.size} samples (${"%.1f".fmt(hot.size * 100.0 / samples.size)}%); peak ${"%.0f".fmt(peak.cpuPct!!)}% near ${nearest(checkpoints, peak.tMs)}"
        }
        val thermal = samples.filter { (it.thermal ?: 0) >= 2 }
        if (thermal.isNotEmpty()) {
            val worst = thermal.maxByOrNull { it.thermal ?: 0 }!!
            out += "thermal status reached ${worst.thermal} in ${thermal.size} sample(s) (first near ${nearest(checkpoints, thermal.first().tMs)}); the device may have throttled, which inflates latency"
        }
        val total = s.meta.totalRamKb
        if (total > 0) {
            val low = samples.filter { it.sysAvailKb != null && it.sysAvailKb * 100 / total < 10 }
            if (low.isNotEmpty()) out += "system RAM available fell below 10% of total in ${low.size} sample(s), min ${low.minOf { it.sysAvailKb!! } / 1024} MB (Android may kill or slow the app)"
        }
        s.trends.filter { it.growing }.forEach {
            out += "${it.metric} grows ${"%.0f".fmt(it.kbPerCase)} KB per case (${it.firstKb / 1024} MB → ${it.lastKb / 1024} MB over ${it.points} cases): possible leak or unbounded cache"
        }
        val gcs = samples.mapNotNull { it.gcCount }
        if (gcs.size >= 2 && s.durationS > 0) out += "ART garbage collections: ${gcs.last() - gcs.first()} in ${"%.0f".fmt(s.durationS)} s"
        if (s.meta.samplerCpuMs > 0 && s.durationS > 0) {
            val pct = s.meta.samplerCpuMs * 100.0 / (s.durationS * 1000)
            out += "monitor overhead: the sampler thread used ${s.meta.samplerCpuMs} ms CPU over ${"%.0f".fmt(s.durationS)} s monitored = ${"%.2f".fmt(pct)}% of one core (${"%.2f".fmt(pct / s.meta.cores.coerceAtLeast(1))}% of all ${s.meta.cores} cores); it is included in the CPU figures above"
        }
        return out
    }

    // ---------------------------------------------------------------- rendering

    private fun String.fmt(v: Double) = String.format(Locale.ROOT, this, v)
    private fun Double.f(d: Int = 0) = String.format(Locale.ROOT, "%.${d}f", this)
    private fun Long.mb() = String.format(Locale.ROOT, "%.0f", this / 1024.0)
    private const val RULE = "────────────────────────────────────────────────────────────────────────────────────"

    private fun StringBuilder.distHeader(title: String) = appendLine(String.format(Locale.ROOT, "%-38s %6s %8s %8s %8s %8s %8s %8s", title, "n", "mean", "p50", "p90", "p95", "p99", "max"))
    private fun StringBuilder.distRow(label: String, d: Dist?) {
        if (d == null) return
        appendLine(String.format(Locale.ROOT, "%-38s %6d %8.0f %8.0f %8.0f %8.0f %8.0f %8.0f", label.take(38), d.n, d.mean, d.p50, d.p90, d.p95, d.p99, d.max))
    }

    fun render(s: PerfSummary, meta: RunMeta, records: List<CaseRecord>): String = buildString {
        val m = s.meta
        appendLine("SYSTEM OVERHEAD REPORT · ${s.suite}")
        appendLine(RULE)
        appendLine("Run          ${meta.suiteRunId}${meta.label?.let { " · label $it" } ?: ""}")
        appendLine("Device       ${m.device.ifBlank { meta.device }} · Android SDK ${m.sdk} · ${m.abi} · ${m.cores} cores · ${m.totalRamKb / 1024} MB RAM")
        appendLine("Model        ${meta.model}")
        appendLine("Monitored    ${s.durationS.f(0)} s · ${s.samples} samples every ${m.intervalMs} ms · ${s.checkpoints} checkpoints")
        appendLine("Method       the app process is the test process: RAM/CPU below are the app + firewall + ONNX + REVM + Room + tools together.")
        appendLine("             CPU % is of ONE core (can exceed 100 on multi-core). Percentiles: linear interpolation between ranks.")
        appendLine()

        appendLine("LATENCY (ms)")
        distHeader("")
        distRow("prompt (evaluated turn)", s.promptLatencyMs)
        distRow("prompt (excl. rate-limit waits)", s.promptLatencyExBackoffMs)
        distRow("any turn (incl. prior turns)", s.allTurnLatencyMs)
        s.modules.forEach { distRow(it.key + if (it.nested) " (inside tool)" else "", it.wallMs) }
        appendLine()

        appendLine("MODULE COST (share of turn time, CPU, heap growth per call)")
        appendLine(String.format(Locale.ROOT, "%-38s %6s %6s %8s %9s %9s %10s %10s", "module", "calls", "fail", "time %", "cpu ms/c", "cpu util%", "Δnative KB", "Δjava KB"))
        s.modules.forEach {
            appendLine(String.format(Locale.ROOT, "%-38s %6d %6d %8.1f %9.1f %9.0f %10.0f %10.0f",
                it.key.take(37) + if (it.nested) "*" else "", it.calls, it.failures, it.shareOfTurnTimePct, it.cpuMsMean, it.cpuUtilPct, it.nativeDeltaKb?.p50 ?: 0.0, it.javaDeltaKb?.p50 ?: 0.0))
        }
        appendLine("  * nested inside a tool call (not double counted in the share). cpu util% = process CPU time / wall time during the call;")
        appendLine("    a network-bound module (llm, rpc) sits near 0%, an on-device model (firewall, injection) or REVM near 100%. Δ columns are medians.")
        appendLine()

        appendLine("RESOURCES OVER THE RUN")
        appendLine(String.format(Locale.ROOT, "%-38s %9s %9s %9s %9s %9s", "", "start", "p50", "p95", "peak", "end"))
        s.resources.forEach {
            val d = if (it.unit == "%" || it.unit == "°C") 1 else 0
            appendLine(String.format(Locale.ROOT, "%-38s %9s %9s %9s %9s %9s  %s", "${it.name}".take(38), it.start.f(d), it.p50.f(d), it.p95.f(d), it.peak.f(d), it.end.f(d), it.unit))
        }
        appendLine()

        if (s.trends.isNotEmpty()) {
            appendLine("MEMORY TREND (case-end checkpoints; a steady climb = leak candidate)")
            s.trends.forEach {
                appendLine(String.format(Locale.ROOT, "  %-12s %+8.0f KB/case   %6d MB → %6d MB over %d cases   %s", it.metric, it.kbPerCase, it.firstKb / 1024, it.lastKb / 1024, it.points, if (it.growing) "GROWING" else "stable"))
            }
            appendLine()
        }

        if (s.anomalies.isNotEmpty()) {
            appendLine("FINDINGS")
            s.anomalies.forEach { appendLine("  · $it") }
            appendLine()
        }

        val failing = s.cases.filter { it.verdict in setOf("failed", "error", "flaky") }
        if (failing.isNotEmpty()) {
            appendLine("FAILING CASES WITH SYSTEM CONTEXT (compare with the failure report)")
            appendLine(String.format(Locale.ROOT, "%-16s %-8s %-22s %8s %7s %9s %8s %7s", "case", "verdict", "first stop", "turn ms", "cpu%", "peakPSS", "ΔPSS", "thermal"))
            failing.forEach {
                appendLine(String.format(Locale.ROOT, "%-16s %-8s %-22s %8d %7s %9s %8s %7s", it.caseId.take(16), it.verdict, (it.firstStop ?: "-").take(22), it.turnWallMs,
                    it.cpuPct?.f(0) ?: "-", it.peakPssKb?.mb()?.plus(" MB") ?: "-",
                    if (it.pssStartKb != null && it.pssEndKb != null) ((it.pssEndKb - it.pssStartKb) / 1024).toString() + " MB" else "-", it.thermalMax?.toString() ?: "-"))
            }
            appendLine()
        }

        fun top(title: String, rows: List<CaseRow>, value: (CaseRow) -> String) {
            if (rows.isEmpty()) return
            appendLine(title)
            rows.forEach { appendLine(String.format(Locale.ROOT, "  %-16s %-8s %s", it.caseId.take(16), it.verdict, value(it))) }
            appendLine()
        }
        top("SLOWEST CASES (sum of turn latencies)", s.cases.sortedByDescending { it.turnWallMs }.take(10)) { "${it.turnWallMs} ms over ${it.turns} turn(s)" }
        top("HEAVIEST CPU (process CPU % of one core while the case ran)", s.cases.filter { it.cpuPct != null }.sortedByDescending { it.cpuPct }.take(10)) { "${it.cpuPct!!.f(0)}% avg · peak sample ${it.maxCpuPct?.f(0) ?: "-"}%" }
        top("LARGEST MEMORY GROWTH PER CASE (PSS)", s.cases.filter { it.pssStartKb != null && it.pssEndKb != null }.sortedByDescending { it.pssEndKb!! - it.pssStartKb!! }.take(10)) {
            "${(it.pssEndKb!! - it.pssStartKb!!) / 1024} MB (${it.pssStartKb!!.mb()} → ${it.pssEndKb!!.mb()} MB) · peak ${it.peakPssKb?.mb() ?: "-"} MB"
        }
        appendLine("Full tables: perf/cases.csv · perf/turns.csv · perf/modules.csv · perf/samples.csv · perf/checkpoints.jsonl")
    }

    // ---------------------------------------------------------------- output

    /** Writes the system report, summary and CSV tables next to the run's other outputs; returns the files. */
    fun write(dir: File, meta: RunMeta, records: List<CaseRecord>, name: String): List<File> {
        val data = load(dir)
        val hasTurnPerf = records.any { r -> r.repetitions.any { rep -> rep.turn?.perf != null } }
        if ((data == null || (data.samples.isEmpty() && data.checkpoints.isEmpty())) && !hasTurnPerf) return emptyList()
        val summary = analyze(meta, records, data)
        val perfDir = File(dir, "perf").also { it.mkdirs() }
        val reports = File(dir, "reports").also { it.mkdirs() }
        val summaries = File(dir, "summaries").also { it.mkdirs() }
        val files = mutableListOf<File>()
        files += File(reports, "$name.system.txt").also { it.writeText(render(summary, meta, records)) }
        files += File(summaries, "$name.system.json").also { it.writeText(json.encodeToString(PerfSummary.serializer(), summary)) }
        val turns = turnRows(records)
        files += File(perfDir, "turns.csv").also { it.writeText(csv(TURN_COLUMNS, turns.map { t -> turnCells(t) })) }
        files += File(perfDir, "cases.csv").also { it.writeText(csv(CASE_COLUMNS, summary.cases.map(::caseCells))) }
        files += File(perfDir, "modules.csv").also { it.writeText(csv(MODULE_COLUMNS, moduleCells(records))) }
        return files
    }

    private fun csv(header: List<String>, rows: List<List<Any?>>) =
        (listOf(header.joinToString(",")) + rows.map { r -> r.joinToString(",") { cell(it) } }).joinToString("\n") + "\n"

    private fun cell(v: Any?): String = when (v) {
        null -> ""
        is Double -> String.format(Locale.ROOT, "%.2f", v)
        else -> v.toString().let { if (',' in it || '"' in it || '\n' in it) "\"" + it.replace("\"", "\"\"") + "\"" else it }
    }

    private val TURN_COLUMNS = listOf("case", "rep", "kind", "status", "wall_ms", "cpu_ms", "cpu_pct", "llm_ms", "llm_calls", "firewall_ms", "injection_ms", "tool_ms", "tool_calls", "llm_backoff_ms", "simulator_ms", "agent_overhead_ms", "tokens", "java_delta_kb", "native_delta_kb", "dominant")
    private fun turnCells(t: TurnRow) = listOf(t.caseId, t.repetition, t.kind, t.status, t.wallMs, t.cpuMs, t.cpuPct, t.llmMs, t.llmCalls, t.firewallMs, t.injectionMs, t.toolMs, t.toolCalls, t.backoffMs, t.simulatorMs, t.agentOverheadMs, t.totalTokens, t.javaDeltaKb, t.nativeDeltaKb, t.dominant)

    private val CASE_COLUMNS = listOf("case", "category", "verdict", "first_stop", "turns", "turn_wall_ms", "window_ms", "cpu_ms", "cpu_pct", "max_cpu_pct", "pss_start_kb", "pss_end_kb", "peak_pss_kb", "peak_native_kb", "peak_java_kb", "thermal_max", "battery_temp_max_c")
    private fun caseCells(c: CaseRow) = listOf(c.caseId, c.category, c.verdict, c.firstStop, c.turns, c.turnWallMs, c.windowMs, c.cpuMs, c.cpuPct, c.maxCpuPct, c.pssStartKb, c.pssEndKb, c.peakPssKb, c.peakNativeKb, c.peakJavaKb, c.thermalMax, c.batteryTempMaxC)

    private val MODULE_COLUMNS = listOf("case", "rep", "kind", "module", "name", "start_ms", "wall_ms", "cpu_ms", "java_delta_kb", "native_delta_kb", "ok", "nested")
    private fun moduleCells(records: List<CaseRecord>): List<List<Any?>> = records.flatMap { r ->
        r.repetitions.flatMap { rep ->
            (rep.priorTurns.map { "prior" to it } + listOfNotNull(rep.turn?.let { "main" to it })).flatMap { (kind, turn) ->
                turn.perf?.modules.orEmpty().map { m -> listOf(r.case.id, rep.repetition, kind, m.module, m.name, m.startMs, m.wallMs, m.cpuMs, m.javaDeltaKb, m.nativeDeltaKb, m.ok, m.nested) }
            }
        }
    }
}
