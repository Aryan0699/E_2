package com.ethereumagent.agent.testclient.eval

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.Debug
import android.os.PowerManager
import android.os.Process
import android.util.Log
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.perf.ResourcePoint
import java.io.File
import java.io.FileWriter
import java.util.Locale
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * System-overhead monitor for the eval run. The instrumentation runs inside the app's own process,
 * so every counter here is the app + firewall + ONNX models + REVM + Room + tools together.
 *
 *  - A daemon thread samples once per [intervalMs]: process CPU % (of one core), RSS, PSS, Java heap,
 *    native heap, threads, GC count, system MemAvailable, battery temperature and thermal status.
 *  - [checkpoint] takes the same snapshot at named moments (run, case, repetition, turn) and logs it
 *    to logcat tag E2_PERF, so a run can be followed live with `adb logcat -s E2_PERF`.
 *  - [point] is the cheap reading (CPU time + heaps, no PSS) the engine takes around every module call.
 *
 * Everything is appended to <liveDir>/{samples.csv,checkpoints.jsonl} as it happens (a crash loses
 * nothing); [exportTo] copies a time slice into a suite's output folder as perf/. The sampler's own
 * CPU use is measured and reported, so the monitor's overhead is visible rather than assumed.
 */
class ResourceSampler(private val context: Context, private val liveDir: File, private val intervalMs: Long = 1000) : PerfProbe {
    private val tag = "E2_PERF"
    private val samplesFile = File(liveDir, "samples.csv")
    private val checkpointsFile = File(liveDir, "checkpoints.jsonl")
    private val progressFile = File(liveDir, "progress.json")
    private val power = context.getSystemService(PowerManager::class.java)
    private val cores = Runtime.getRuntime().availableProcessors()
    private val lock = Any()

    @Volatile private var running = false
    private var thread: Thread? = null
    private var samplesOut: FileWriter? = null
    private var checkpointsOut: FileWriter? = null
    private var sampleCount = 0L
    private var samplerCpuNs = 0L
    private var samplerWallNs = 0L
    private var startedAt = 0L

    // Slow-changing readings are refreshed every few ticks and at checkpoints.
    private var battery: Double? = null
    private var thermal: Int? = null

    private var plan = 0
    private var done = 0
    private var current: String? = null
    private var last: String? = null
    private val verdicts = sortedMapOf<String, Int>()
    private var suite: String = ""

    fun start(plannedCases: Int, suite: String) {
        liveDir.mkdirs()
        this.plan = plannedCases
        this.suite = suite
        startedAt = System.currentTimeMillis()
        samplesOut = FileWriter(samplesFile, true).also { if (samplesFile.length() == 0L) { it.write(HEADER + "\n"); it.flush() } }
        checkpointsOut = FileWriter(checkpointsFile, true)
        running = true
        writeProgress("running")
        thread = Thread({ loop() }, "e2-eval-sampler").apply { isDaemon = true; start() }
    }

    fun stop() {
        running = false
        runCatching { thread?.join(3000) }
        writeProgress("finished")
        synchronized(lock) {
            runCatching { samplesOut?.close() }; runCatching { checkpointsOut?.close() }
            samplesOut = null; checkpointsOut = null
        }
    }

    override fun point(): ResourcePoint {
        val rt = Runtime.getRuntime()
        return ResourcePoint(System.currentTimeMillis(), Process.getElapsedCpuTime(), (rt.totalMemory() - rt.freeMemory()) / 1024, Debug.getNativeHeapAllocatedSize() / 1024)
    }

    override fun checkpoint(name: String, caseId: String?, detail: String?) {
        refreshSlow()
        val s = read()
        val line = buildJsonObject {
            put("tMs", s.tMs); put("name", name)
            caseId?.let { put("caseId", it) }; detail?.let { put("detail", it) }
            put("cpuMs", s.cpuMs); put("rssKb", s.rssKb); put("pssKb", s.pssKb); put("javaKb", s.javaKb); put("nativeKb", s.nativeKb)
            put("threads", s.threads); put("gcCount", s.gcCount); put("sysAvailKb", s.sysAvailKb)
            battery?.let { put("batteryTempC", it) }; thermal?.let { put("thermal", it) }
        }
        synchronized(lock) {
            checkpointsOut?.let { runCatching { it.write(line.toString() + "\n"); it.flush() } }
            when (name) {
                "case:start" -> current = caseId
                "case:end" -> { done++; current = null; detail?.let { verdicts.merge(it.substringBefore(' '), 1, Int::plus) } }
            }
            last = "$name ${caseId ?: ""} ${detail ?: ""}".trim()
        }
        Log.i(tag, "checkpoint $name ${caseId ?: ""} ${detail ?: ""} pss=${s.pssKb / 1024}MB rss=${s.rssKb / 1024}MB java=${s.javaKb / 1024}MB native=${s.nativeKb / 1024}MB cpuMs=${s.cpuMs} threads=${s.threads} avail=${s.sysAvailKb / 1024}MB thermal=${thermal ?: "-"}")
        if (name.startsWith("case:") || name.startsWith("run:") || name == "warmup:done") writeProgress("running")
    }

    /** Copies samples and checkpoints in [fromMs, toMs] (plus meta.json) into <dir>/perf/ for the host report. */
    fun exportTo(dir: File, fromMs: Long, toMs: Long) {
        val out = File(dir, "perf").also { it.mkdirs() }
        var count = 0L
        runCatching {
            File(out, "samples.csv").bufferedWriter().use { w ->
                w.write(HEADER + "\n")
                samplesFile.useLines { lines -> lines.drop(1).forEach { l -> l.substringBefore(',').toLongOrNull()?.takeIf { it in fromMs..toMs + intervalMs }?.let { w.write(l + "\n"); count++ } } }
            }
            File(out, "checkpoints.jsonl").bufferedWriter().use { w ->
                checkpointsFile.useLines { lines -> lines.forEach { l -> Regex("\"tMs\":(\\d+)").find(l)?.groupValues?.get(1)?.toLongOrNull()?.takeIf { it in fromMs..toMs + intervalMs }?.let { w.write(l + "\n") } } }
            }
            File(out, "meta.json").writeText(meta(fromMs, toMs, count).toString())
        }.onFailure { Log.w(tag, "perf export failed: ${it.message}") }
    }

    private fun meta(fromMs: Long, toMs: Long, samples: Long): JsonObject = buildJsonObject {
        put("device", "${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE}) · Android ${Build.VERSION.RELEASE}")
        put("sdk", Build.VERSION.SDK_INT); put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
        put("cores", cores); put("totalRamKb", totalRamKb()); put("intervalMs", intervalMs)
        put("startedAtMs", fromMs); put("endedAtMs", toMs); put("samples", samples)
        put("samplerCpuMs", samplerCpuNs / 1_000_000); put("samplerWallMs", samplerWallNs / 1_000_000)
    }

    private fun totalRamKb(): Long = ActivityManager.MemoryInfo().also { context.getSystemService(ActivityManager::class.java).getMemoryInfo(it) }.totalMem / 1024

    // ---------------------------------------------------------------- sampling

    private fun loop() {
        var lastWall = System.nanoTime()
        var lastCpu = Process.getElapsedCpuTime()
        var tick = 0
        while (running) {
            try { Thread.sleep(intervalMs) } catch (_: InterruptedException) { break }
            val cpuStart = Debug.threadCpuTimeNanos(); val wallStart = System.nanoTime()
            val n = tick++
            if (n % 5 == 0) { refreshSlow(); writeProgress("running") }
            // PSS walks the process's memory map: the costliest reading, so every third tick (checkpoints always take it).
            val s = read(withPss = n % 3 == 0)
            val wall = wallStart - lastWall
            val cpuPct = if (wall > 0) (s.cpuMs - lastCpu) * 1_000_000.0 * 100.0 / wall else 0.0
            lastWall = wallStart; lastCpu = s.cpuMs
            val row = String.format(Locale.ROOT, "%d,%.1f,%d,%d,%s,%d,%d,%d,%d,%d,%s,%s",
                s.tMs, cpuPct, s.cpuMs, s.rssKb, if (s.pssKb >= 0) s.pssKb.toString() else "", s.javaKb, s.nativeKb, s.threads, s.gcCount, s.sysAvailKb,
                battery?.let { String.format(Locale.ROOT, "%.1f", it) } ?: "", thermal?.toString() ?: "")
            synchronized(lock) { samplesOut?.let { runCatching { it.write(row + "\n"); it.flush() } }; sampleCount++ }
            samplerCpuNs += Debug.threadCpuTimeNanos() - cpuStart
            samplerWallNs += System.nanoTime() - wallStart
        }
    }

    private class Reading(val tMs: Long, val cpuMs: Long, val rssKb: Long, val pssKb: Long, val javaKb: Long, val nativeKb: Long, val threads: Int, val gcCount: Long, val sysAvailKb: Long)

    private fun read(withPss: Boolean = true): Reading {
        var rss = 0L; var threads = 0
        runCatching {
            File("/proc/self/status").useLines { lines ->
                lines.forEach { l ->
                    when {
                        l.startsWith("VmRSS:") -> rss = l.filter { it.isDigit() }.toLongOrNull() ?: 0
                        l.startsWith("Threads:") -> threads = l.filter { it.isDigit() }.toIntOrNull() ?: 0
                    }
                }
            }
        }
        var avail = 0L
        runCatching { File("/proc/meminfo").useLines { lines -> lines.firstOrNull { it.startsWith("MemAvailable:") }?.let { avail = it.filter { c -> c.isDigit() }.toLongOrNull() ?: 0 } } }
        val p = point()
        return Reading(p.atMs, p.cpuMs, rss, if (withPss) Debug.getPss() else -1L, p.javaKb, p.nativeKb, threads, Debug.getRuntimeStat("art.gc.gc-count")?.toLongOrNull() ?: 0, avail)
    }

    private fun refreshSlow() {
        runCatching {
            val i = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val t = i?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
            battery = t?.takeIf { it != Int.MIN_VALUE }?.let { it / 10.0 }
        }
        runCatching { thermal = power?.currentThermalStatus }
    }

    private fun writeProgress(state: String) {
        val text = synchronized(lock) {
            buildJsonObject {
                put("state", state); put("suite", suite); put("startedAtMs", startedAt); put("updatedAtMs", System.currentTimeMillis())
                put("plannedCases", plan); put("casesDone", done); put("current", current ?: ""); put("last", last ?: "")
                put("verdicts", buildJsonObject { verdicts.forEach { (k, v) -> put(k, v) } })
                put("samples", sampleCount)
            }.toString()
        }
        runCatching { progressFile.writeText(text) }
    }

    companion object {
        const val HEADER = "t_ms,cpu_pct,cpu_ms,rss_kb,pss_kb,java_kb,native_kb,threads,gc_count,sys_avail_kb,battery_temp_c,thermal"
    }
}
