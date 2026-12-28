package com.ethereumagent.agent.testclient.eval

import android.content.Context
import android.util.Log
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.ethereumagent.agent.testclient.TestSecrets
import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.engine.EvalRun
import com.ethereumagent.eval.engine.RunConfig
import com.ethereumagent.eval.engine.StackAgentUnderTest
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.model.SuiteLoader
import com.ethereumagent.eval.model.TestCase
import com.ethereumagent.eval.model.TestSuite
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.reporting.RunOutput
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.Properties
import kotlinx.coroutines.runBlocking
import org.junit.AfterClass
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.BeforeClass
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized

/**
 * Runs desktop-format suites (assets/eval-suites/<suite>.json; `-e suite name|a,b|all`) on this
 * phone, one JUnit test per case, and writes one desktop-style report tree per suite to
 * /sdcard/Android/data/com.ethereumagent.agent.testclient/files/e2-eval/<stamp>-<suite>/.
 *
 * Every case stops at the simulation result: the harness declines the review, so no wallet prompt
 * ever appears. Use agent-eval/run-on-device.sh to run, pull and render the report.
 *
 * JUnit status mirrors the case verdict: passed → pass; not-run → skipped (with the reason);
 * inconclusive → skipped (premise or evidence missing); failed / flaky / error → failure.
 */
@RunWith(Parameterized::class)
class EvalSuiteTest(private val label: String, private val suiteFile: String, private val case: TestCase) {

    @Test fun case() = runBlocking {
        val run = runFor(suiteFile)
        val record = run.runCase(case)
        Log.i(TAG, "$label: ${record.verdict}${record.skippedReason?.let { " ($it)" } ?: ""}")
        exportPerf(suiteFile)
        assumeTrue("not run: ${record.skippedReason}", record.verdict != "not-run")
        val problems = record.repetitions.flatMap { rep ->
            rep.frameworkErrors.map { "rep ${rep.repetition}: framework: $it" } +
                rep.checks.filter { it.status != CheckStatus.PASSED }
                    .map { "rep ${rep.repetition}: ${it.status} ${it.name}: expected ${it.expected}, got ${it.actual}${it.message?.let { m -> " — $m" } ?: ""}" }
        }
        assumeTrue("inconclusive:\n" + problems.joinToString("\n"), record.verdict != "inconclusive")
        if (record.verdict != "passed") fail("$label ${record.verdict} (first stop ${record.repetitions.firstOrNull()?.firstStop}):\n" + problems.joinToString("\n"))
    }

    companion object {
        private const val TAG = "E2_EVAL"
        private val args = EvalArgs.from(InstrumentationRegistry.getArguments())
        private var device: DeviceAgent? = null
        private var agent: StackAgentUnderTest? = null
        private var config: RunConfig? = null
        private val runs = linkedMapOf<String, EvalRun>()
        private val outputs = linkedMapOf<String, Pair<File, Long>>()
        private var sampler: ResourceSampler? = null
        private val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
        private val webSuites get() = args.suiteSource == "web"
        /** Phone suites name phone tools only and are validated like web suites (unknown assertion fields are errors). */
        private val phoneSuites get() = args.suiteSource == "phone"
        private val suiteAssets get() = when { webSuites -> "web-eval-suites"; phoneSuites -> "phone-eval-suites"; else -> "eval-suites" }

        /** Suite inputs and interface files are packaged in the test APK's own assets. */
        private fun testAssets() = InstrumentationRegistry.getInstrumentation().context.assets

        private val suites: List<Pair<String, TestSuite>> by lazy {
            val names = if (args.suite == "all") {
                testAssets().list(suiteAssets).orEmpty().filter { it.endsWith(".json") && !it.startsWith("tool-aliases") }.map { it.removeSuffix(".json") }.sorted()
            } else args.suite.split(',').map { it.trim().removeSuffix(".json") }.filter { it.isNotEmpty() }
            require(names.isNotEmpty()) { "No suites selected in $suiteAssets" }
            names.map { name ->
                val text = testAssets().open("$suiteAssets/$name.json").bufferedReader().use { it.readText() }
                name to if (webSuites || phoneSuites) SuiteLoader.parseWeb(text, name) else SuiteLoader.parse(text, name)
            }
        }

        private val aliases: ToolAliases by lazy {
            if (phoneSuites) {
                ToolAliases(emptyMap())
            } else if (webSuites) {
                ToolAliases.WEB
            } else {
                val overrides = testAssets().open("eval-suites/tool-aliases.json").bufferedReader().use { it.readText() }
                ToolAliases.DEFAULT.with(ToolAliases.parseOverrides(overrides))
            }
        }

        private val unavailableCases: Properties by lazy {
            Properties().apply {
                // Optional list of desktop cases the phone cannot run; without it every case runs.
                if (webSuites) runCatching { testAssets().open("$suiteAssets/android-interface.properties").bufferedReader().use { load(it) } }
            }
        }

        /** `cases` entries are case ids (any selected suite) or `suite/ID`. */
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun cases(): List<Array<Any>> {
            fun wanted(file: String, id: String) = args.cases.isEmpty() || id in args.cases || "$file/$id" in args.cases
            val selected = suites.flatMap { (file, suite) -> suite.testCases.filter { wanted(file, it.id) }.map { arrayOf<Any>("$file/${it.id}", file, it) } }
            val known = suites.flatMap { (file, suite) -> suite.testCases.flatMap { listOf(it.id, "$file/${it.id}") } }.toSet()
            val missing = args.cases - known
            require(missing.isEmpty()) { "cases not in suite(s) ${args.suite}: $missing" }
            return selected
        }

        /** One EvalRun (and one output directory) per suite, opened when its first case runs. */
        private fun runFor(file: String): EvalRun = runs.getOrPut(file) {
            val a = checkNotNull(agent) { "the eval run did not start (see logcat E2_EVAL)" }
            val suite = suites.first { it.first == file }.second
            val context = ApplicationProvider.getApplicationContext<Context>()
            val root = File(File(context.getExternalFilesDir(null), "e2-eval"), "$stamp-${RunOutput.safe(suite.title)}")
            outputs[file] = root to System.currentTimeMillis()
            val caseBlocks = suite.testCases.mapNotNull { test ->
                unavailableCases.getProperty("$file/${test.id}")?.let { test.id to it }
            }.toMap()
            EvalRun(a, suite, RunOutput(root), checkNotNull(config), aliases, perf = sampler ?: PerfProbe.NONE, unavailableCases = caseBlocks).also {
                Log.i(TAG, "eval run ${it.suiteRunId}: suite ${suite.title}, model ${device?.model}, output ${root.absolutePath}")
                Log.i(TAG, "E2_EVAL_OUTPUT=${root.absolutePath}")
            }
        }

        /** Copies the monitor's samples and checkpoints for this suite's time span into its output folder (perf/). */
        private fun exportPerf(file: String) {
            val (root, from) = outputs[file] ?: return
            sampler?.exportTo(root, from, System.currentTimeMillis())
        }

        @JvmStatic
        @BeforeClass
        fun startRun() = runBlocking {
            assumeTrue("LLM_API_KEY not configured in local.properties", TestSecrets.LLM_API_KEY.isNotBlank())
            val context = ApplicationProvider.getApplicationContext<Context>()
            assumeTrue("prompt-injection model assets unavailable", "manifest.json" in context.assets.list("prompt-injection").orEmpty())
            val label = args.label ?: TestSecrets.EVAL_LABEL.ifBlank { null }
            if (args.perf) {
                val live = File(File(context.getExternalFilesDir(null), "e2-eval-live"), stamp)
                sampler = ResourceSampler(context, live, args.perfIntervalMs).also { it.start(cases().size, args.suite) }
                Log.i(TAG, "E2_EVAL_LIVE=${live.absolutePath}")
            }
            sampler?.checkpoint("run:start", null, "suite=${args.suite} cases=${cases().size}")
            val d = DeviceAgent(context, args, sampler ?: PerfProbe.NONE).also { device = it }
            sampler?.checkpoint("warmup:start")
            d.warmUp()
            sampler?.checkpoint("warmup:done")
            agent = d.agentUnderTest(label)
            config = RunConfig(defaultChainId = args.chainId, repetitions = args.repetitions, label = label, webSuite = webSuites)
        }

        @JvmStatic
        @AfterClass
        fun finishRun() = runBlocking {
            try {
                runs.values.forEach { run -> runCatching { run.finish() }.onSuccess { Log.i(TAG, "eval ${run.name} totals ${it.totals}") } }
                sampler?.checkpoint("run:end", null, "suites=${runs.size}")
                runs.keys.forEach(::exportPerf)
            } finally {
                runCatching { agent?.close() }
                runCatching { device?.close() }
                runCatching { sampler?.stop() }
                runs.clear(); outputs.clear(); agent = null; device = null; sampler = null
            }
        }
    }
}
