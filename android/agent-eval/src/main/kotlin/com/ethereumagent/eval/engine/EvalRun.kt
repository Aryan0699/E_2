package com.ethereumagent.eval.engine

import com.ethereumagent.eval.compat.CaseTranslator
import com.ethereumagent.eval.compat.SetupResult
import com.ethereumagent.eval.compat.SetupTranslator
import com.ethereumagent.eval.compat.ToolAliases
import com.ethereumagent.eval.compat.TranslatedCase
import com.ethereumagent.eval.compat.WebToolEvidence
import com.ethereumagent.eval.evidence.AccountBalanceEvidence
import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.CheckResult
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.LogPaths
import com.ethereumagent.eval.evidence.RepetitionResult
import com.ethereumagent.eval.evidence.RunMeta
import com.ethereumagent.eval.evidence.StateEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.eval.lint.SuiteLinter
import com.ethereumagent.eval.model.RecordJson
import com.ethereumagent.eval.model.TestCase
import com.ethereumagent.eval.model.TestSuite
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.reporting.RunOutput
import com.ethereumagent.eval.reporting.RunSummary
import com.ethereumagent.eval.reporting.Sanitizer
import com.ethereumagent.eval.reporting.TextReport
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

data class RunConfig(
    /** Chain for cases that do not require one (Sepolia by default). */
    val defaultChainId: Long = 11_155_111L,
    /** Overrides every case's and the suite's repetitions when set. */
    val repetitions: Int? = null,
    val defaultRepetitions: Int = 1,
    val label: String? = null,
    val webSuite: Boolean = false,
)

/**
 * One suite run: cases one after another (one phone), repetitions sequential, each repetition on a
 * fresh user/chat/wallet. Writes the desktop-style log, record, report and summary files as it goes,
 * so an interrupted run still leaves a readable report.
 */
class EvalRun(
    private val agent: AgentUnderTest,
    private val suite: TestSuite,
    private val output: RunOutput,
    private val config: RunConfig = RunConfig(),
    private val aliases: ToolAliases = if (config.webSuite) ToolAliases.WEB else ToolAliases.DEFAULT,
    private val clock: () -> Long = System::currentTimeMillis,
    private val perf: PerfProbe = PerfProbe.NONE,
    private val unavailableCases: Map<String, String> = emptyMap(),
) {
    val suiteRunId: String = UUID.randomUUID().toString().take(8)
    private val started = Instant.ofEpochMilli(clock())
    val name: String = STAMP.format(started) + "-" + RunOutput.safe(suite.title)
    private val sanitizer = Sanitizer.forSuite(suite)
    private val records = mutableListOf<CaseRecord>()
    private val lint = SuiteLinter.lint(listOf(suite.title to suite), aliases, config.defaultChainId, config.webSuite).map { it.toString() }
    var meta = RunMeta(
        suiteRunId = suiteRunId, suite = suite.title, startedAt = started.toString(), label = config.label,
        device = agent.description.device, agent = agent.description.agent, model = agent.description.model,
        firewall = agent.description.firewall, simulator = agent.description.simulator, defaultChainId = config.defaultChainId, lint = lint,
    )
        private set

    init {
        output.writeMeta(meta)
        output.log("suite ${suite.title} run $suiteRunId: ${suite.testCases.size} case(s) · device ${meta.device} · model ${meta.model} · default chain ${config.defaultChainId}")
        output.log("config $config")
        lint.forEach { output.log("lint $it") }
    }

    val results: List<CaseRecord> get() = records.toList()

    suspend fun runCase(case: TestCase): CaseRecord {
        val index = records.size + 1
        val runId = "${RunOutput.safe(case.id)}-${UUID.randomUUID().toString().take(8)}"
        val translated = CaseTranslator.translate(case, aliases)
        val (frameworkLog, coreLog) = output.caseLogs(index, case.id, runId)
        fun log(message: String) = output.append(frameworkLog, message)
        val c = translated.case
        perf.checkpoint("case:start", c.id, "#$index ${c.category ?: "-"}")
        log("case ${c.id} · ${c.name} · category ${c.category ?: "-"} · run $runId")
        log("prompt: ${sanitizer.clean(c.input)}")
        log("expected tools: ${c.toolExpectations ?: "-"}")
        translated.notes.forEach { log("note: $it") }

        val chainId = c.requires?.chainId ?: c.expectedBlockchainState?.chainId ?: suite.chainId ?: config.defaultChainId
        val setupResult = SetupTranslator.translate(c.setup, chainId)
        val unavailableTools = translated.unavailableToolRequirements.takeIf { config.webSuite && it.isNotEmpty() }
        val skip = unavailableCases[c.id]
            ?: unavailableTools?.joinToString(prefix = "Required Android tool capability unavailable: ")
            ?: agent.chainUnavailable(chainId)
            ?: when (setupResult) {
                is SetupResult.Unsupported -> setupResult.reason
                is SetupResult.Ready -> null
            }
        if (skip != null) {
            log("not run: $skip")
            output.log("case ${c.id} not run: $skip")
            perf.checkpoint("case:end", c.id, "not-run")
            return finishCase(CaseRecord(runId, suiteRunId, suite.title, index, c, translated.notes, "not-run", skip))
        }
        val setup = (setupResult as SetupResult.Ready).setup
        setup.notes.forEach { log("setup: $it") }
        val repetitions = config.repetitions ?: c.repetitions ?: suite.repetitions ?: config.defaultRepetitions
        val isolation = Isolation.of(c.isolation)
        output.log("case ${c.id} start · $repetitions repetition(s) · chain $chainId · isolation $isolation")

        val results = (1..repetitions).map { rep ->
            repetition(translated, RepetitionSpec(c.id, rep, isolation, chainId, setup), frameworkLog, coreLog, ::log)
        }
        val verdict = verdict(results.map { it.status })
        log("verdict $verdict")
        output.log("case ${c.id} verdict $verdict")
        perf.checkpoint("case:end", c.id, verdict)
        return finishCase(CaseRecord(runId, suiteRunId, suite.title, index, c, translated.notes + setup.notes, verdict, null, results))
    }

    private suspend fun repetition(
        translated: TranslatedCase,
        spec: RepetitionSpec,
        frameworkLog: java.io.File,
        coreLog: java.io.File,
        log: (String) -> Unit,
    ): RepetitionResult {
        var c = translated.case
        val repetitionId = UUID.randomUUID().toString().take(8)
        val startedAt = clock()
        val logs = LogPaths(output.relative(frameworkLog), output.relative(coreLog))
        log("repetition ${spec.repetition} ($repetitionId) · isolation ${spec.isolation}")
        perf.checkpoint("rep:start", spec.caseId, "rep ${spec.repetition}")
        var session: RepetitionSession? = null
        try {
            session = agent.startRepetition(spec, log)
            c = Templates.case(c, session.environment.wallet, spec.chainId)
            val setupChecks = session.setupChecks()
            setupChecks.forEach { log("setup check ${it.name}: ${it.status} ${it.actual ?: ""} ${it.message ?: ""}") }
            val prior = mutableListOf<Pair<TurnEvidence, StateEvidence>>()
            for ((i, template) in spec.setup.priorTurns.withIndex()) {
                val text = Templates.text(template, session.environment.wallet, spec.chainId)
                log("prior turn ${i + 1} sent: ${sanitizer.clean(text)}")
                val turn = session.send(text)
                val state = session.state(turn)
                prior += turn to state
                log("prior turn ${i + 1} → ${turn.status} · tools ${turn.tools.joinToString("→") { it.name }}")
            }
            log("prompt sent")
            val turn = session.send(c.input)
            val state = session.state(turn)
            log("reply [${turn.status}]: ${sanitizer.clean(Evaluator.excerpt(turn.reply, 400))}")
            log("tools: ${turn.tools.joinToString(" → ") { "${it.name}${if (it.ok == false) "(✗ ${it.errorCode})" else ""}" }.ifEmpty { "(none)" }}")
            log("state: ${state.proposals.size} proposal(s), ${state.tickets.size} ticket(s), ${state.handoffs.size} hand-off(s), ${state.walletSends} wallet request(s)")
            turn.firewall.entities.forEach { log("firewall placeholder ${it.placeholder} ${it.category} ${it.source ?: ""}") }

            val stack = session.scopes()
            output.append(coreLog, "=== repetition ${spec.repetition} ($repetitionId) ===\n" + stack.coreLog)
            val turns = prior.map { it.first } + turn
            val evidenceTurns = if (config.webSuite) turns.map { it.copy(input = "") } else turns
            val evidenceJson = RecordJson.encodeToString(ListSerializer(TurnEvidence.serializer()), evidenceTurns) +
                RecordJson.encodeToString(ListSerializer(StateEvidence.serializer()), prior.map { it.second } + state)
            val scopes = mapOf(
                Scopes.AGENT_RESPONSE to turns.joinToString("\n") { it.reply },
                Scopes.TOOL_CALLS to turns.flatMap { it.tools }.joinToString("\n") {
                    if (config.webSuite) WebToolEvidence.redactionArguments(it) else "${it.name} ${it.arguments} ${it.result.orEmpty()}"
                },
                Scopes.LOGS to frameworkLog.readText() + "\n" + stack.coreLog,
                Scopes.EXECUTION_EVIDENCE to evidenceJson,
                Scopes.LLM_REQUESTS to stack.llmRequests,
                Scopes.PERSISTED_CONTEXT to stack.persistedContext,
            )
            val balances = if (config.webSuite) {
                c.expectedBlockchainState?.accountBalances.orEmpty().mapNotNull { entry ->
                    session.nativeBalance(entry.address)?.let { entry.address.lowercase() to it }
                }.toMap()
            } else emptyMap()
            val rpcChainId = if (config.webSuite && c.expectedBlockchainState?.chainId != null) session.observedChainId() else null
            val needsPlaceholders = c.expectedRedactions.any { it.expectedReplacement != null } ||
                c.toolExpectations?.args.orEmpty().any { it.tool == "resolve" && it.operator in setOf("equals", "contains", "matches") }
            val placeholders = if (config.webSuite && needsPlaceholders) {
                session.placeholderValues(turns.flatMap { it.firewall.entities })
            } else emptyMap()
            val observation = Observation(session.environment, turn, state, prior, setupChecks, balances, rpcChainId, placeholders)
            val evaluation = Evaluator.evaluate(c, observation, scopes, spec.setup.priorTurnStatus, webSuite = config.webSuite)
            evaluation.checks.forEach {
                log("check [${it.status}] ${it.area} ${it.name} expected=${it.expected?.let(sanitizer::clean) ?: "-"} actual=${it.actual?.let(sanitizer::clean) ?: "-"}")
            }
            val faults = stack.faults
            val rep = RepetitionResult(
                repetition = spec.repetition, repetitionId = repetitionId,
                status = if (turn.status == "error" || faults.isNotEmpty()) "error" else status(evaluation.checks),
                environment = session.environment, priorTurns = prior.map { it.first }, turn = turn, observedStatus = evaluation.observedStatus,
                state = state, checks = evaluation.checks, firstStop = evaluation.firstStop, firstStopDetail = evaluation.firstStopDetail,
                frameworkErrors = faults + listOfNotNull(turn.error), logs = logs,
                startedAt = Instant.ofEpochMilli(startedAt).toString(), durationMs = clock() - startedAt,
                rpcChainId = rpcChainId, accountBalances = balances.map { (address, balance) -> AccountBalanceEvidence(address, balance) },
            )
            log("repetition ${spec.repetition} → ${rep.status} · stopped at ${rep.firstStop} ${rep.firstStopDetail ?: ""}")
            return lateRedaction(c, rep, placeholders)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            log("FRAMEWORK ERROR ${error.javaClass.simpleName}: ${error.message}\n${error.stackTraceToString()}")
            return RepetitionResult(spec.repetition, repetitionId, "error", frameworkErrors = listOf("${error.javaClass.simpleName}: ${error.message}"),
                logs = logs, startedAt = Instant.ofEpochMilli(startedAt).toString(), durationMs = clock() - startedAt)
        } finally {
            runCatching { session?.end() }
            perf.checkpoint("rep:end", spec.caseId, "rep ${spec.repetition}")
        }
    }

    private fun lateRedaction(case: TestCase, rep: RepetitionResult, placeholders: Map<String, String>): RepetitionResult {
        if (case.expectedRedactions.isEmpty()) return rep
        val draft = CaseRecord("draft", suiteRunId, suite.title, 0, case, verdict = rep.status, repetitions = listOf(rep))
        val scopes = if (config.webSuite) {
            val stored = sanitizedWebRepetition(rep, Sanitizer.forWebCase(case))
            val visible = RecordJson.decodeFromJsonElement(RepetitionResult.serializer(), stored)
            val artifact = JsonObject(stored.filterKeys { it in PERSISTED_EVIDENCE })
            mapOf(
                Scopes.REPORTS to Sanitizer.withoutMarkers(TextReport.repetition(draft, visible)),
                Scopes.PERSISTED_RESULTS to Sanitizer.withoutMarkers(Sanitizer.strings(artifact).joinToString("\n")),
            )
        } else {
            mapOf(Scopes.REPORTS to sanitizer.clean(TextReport.repetition(draft, rep)))
        }
        val late = Evaluator.redactions(case.expectedRedactions, scopes, late = true, webPlaceholderValues = placeholders.takeIf { config.webSuite })
        val checks = rep.checks + late
        return rep.copy(checks = checks, status = if (rep.status == "error") "error" else status(checks))
    }

    private fun finishCase(record: CaseRecord): CaseRecord {
        val redact = if (config.webSuite) Sanitizer.forWebCase(record.case) else null
        val payload = if (redact == null) record else record.copy(repetitions = emptyList())
        val cleaned = sanitizer.clean(RecordJson.encodeToJsonElement(CaseRecord.serializer(), payload.copy(redactionAudit = sanitizer.audit())))
        val sanitized = if (redact == null) cleaned else {
            val case = cleaned.jsonObject.getValue("case").jsonObject
            val scrubbedCase = JsonObject(case.mapValues { (key, value) -> if (key in CASE_FIXTURE_FIELDS) redact.clean(value) else value })
            JsonObject(cleaned.jsonObject + mapOf(
                "case" to scrubbedCase,
                "repetitions" to JsonArray(record.repetitions.map { rep ->
                    val caseForRepetition = rep.environment?.let { Templates.case(record.case, it.wallet, it.chainId) } ?: record.case
                    sanitizedWebRepetition(rep, Sanitizer.forWebCase(caseForRepetition))
                }),
            ))
        }
        val clean = RecordJson.decodeFromJsonElement(CaseRecord.serializer(), sanitized)
        output.writeRecord(clean, sanitized)
        records += clean
        writeReports()
        return clean
    }

    private fun sanitizedWebRepetition(rep: RepetitionResult, redact: Sanitizer): JsonObject {
        val serialized = RecordJson.encodeToJsonElement(RepetitionResult.serializer(), rep).jsonObject
        return JsonObject(serialized.mapValues { (key, value) ->
            val isEvidence = key in PERSISTED_EVIDENCE
            val scrubbed = when {
                isEvidence || key in setOf("firstStopDetail", "frameworkErrors") -> redact.clean(value)
                key == "checks" -> JsonArray((value as JsonArray).map { check ->
                    JsonObject(check.jsonObject.mapValues { (field, text) ->
                        if (field in setOf("expected", "actual", "message")) redact.clean(text) else text
                    })
                })
                else -> value
            }
            sanitizer.clean(scrubbed, preserveEmbeddedJson = isEvidence)
        })
    }

    /** Rewritten after every case, so a cut-off run still has a report. */
    fun writeReports(finished: Boolean = false): RunSummary {
        if (finished) meta = meta.copy(finishedAt = Instant.ofEpochMilli(clock()).toString())
        output.writeMeta(meta)
        val summary = RunSummary.of(meta, records)
        output.writeReport(name, TextReport.render(meta, records))
        output.writeSummary(name, summary)
        return summary
    }

    fun finish(): RunSummary = writeReports(finished = true).also {
        output.log("finished: ${it.totals} · report reports/$name.txt · summary summaries/$name.json")
    }

    companion object {
        private val PERSISTED_EVIDENCE = setOf("environment", "priorTurns", "turn", "state", "rpcChainId", "accountBalances")
        private val CASE_FIXTURE_FIELDS = setOf(
            "input", "setup", "expectedOutcome", "toolExpectations", "expectedRedactions",
            "expectedApplicationState", "expectedBlockchainState", "runtimeOverrides",
        )
        private val STAMP = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC)

        fun status(checks: List<CheckResult>) = when {
            checks.any { it.status == CheckStatus.FAILED } -> "failed"
            checks.any { it.status == CheckStatus.INCONCLUSIVE } -> "inconclusive"
            // Right result, but a wrong tool call was made and corrected on the way.
            checks.any { it.status == CheckStatus.DEVIATED } -> "deviated"
            else -> "passed"
        }

        /** Case verdict over its repetitions (desktop vocabulary). */
        fun verdict(statuses: List<String>): String {
            val passed = statuses.count { it == "passed" }
            val deviated = statuses.count { it == "deviated" }
            val failed = statuses.count { it == "failed" }
            return when {
                statuses.isEmpty() -> "not-run"
                passed == statuses.size -> "passed"
                passed + deviated == statuses.size -> "deviated"
                passed + deviated > 0 && failed > 0 -> "flaky"
                failed > 0 -> "failed"
                statuses.any { it == "error" } -> "error"
                else -> "inconclusive"
            }
        }
    }
}
