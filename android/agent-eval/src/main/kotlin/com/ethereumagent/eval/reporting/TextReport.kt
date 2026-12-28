package com.ethereumagent.eval.reporting

import com.ethereumagent.eval.engine.Evaluator
import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.CheckResult
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.RepetitionResult
import com.ethereumagent.eval.evidence.RunMeta
import com.ethereumagent.eval.evidence.StateEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.eval.model.CountRange
import com.ethereumagent.eval.model.TestCase

/**
 * The human report, read top to bottom during triage (same structure as the desktop's):
 * run metadata → summary → skipped → per case: expectations → per repetition: FAILURE SUMMARY,
 * PIPELINE, TOOLS, REDACTION, STATE, CHECKS. Rendered from sanitised records only.
 */
object TextReport {
    private const val RULE = "────────────────────────────────────────────────────────────────────────"

    fun render(meta: RunMeta, records: List<CaseRecord>): String = buildString {
        val summary = RunSummary.of(meta, records)
        appendLine("RUN REPORT · ${meta.suite}")
        appendLine(RULE)
        appendLine("Run          ${meta.suiteRunId}${meta.label?.let { " · label $it" } ?: ""}")
        appendLine("Started      ${meta.startedAt}${meta.finishedAt?.let { " · finished $it" } ?: " · (in progress)"}")
        appendLine("Device       ${meta.device}")
        appendLine("Agent        ${meta.agent} · model ${meta.model}")
        appendLine("Firewall     ${meta.firewall}")
        appendLine("Simulator    ${meta.simulator} · default chain ${meta.defaultChainId}")
        appendLine("Stops at     the simulation result: the review hand-off is captured and declined; no wallet request is ever made")
        appendLine()
        appendLine("SUMMARY")
        appendLine("  " + RunSummary.VERDICTS.joinToString(" · ") { "$it ${summary.totals[it] ?: 0}" } + " · cases ${summary.totals["cases"]}")
        summary.categories.forEach { (c, s) -> appendLine("  %-30s %d/%d passed (%.0f%%)".format(c, s.passed, s.total, s.passRate * 100)) }
        summary.cases.forEach { appendLine("  %-14s %-13s %s".format(it.id, it.verdict.uppercase(), it.name)) }
        val skipped = records.filter { it.skippedReason != null }
        if (skipped.isNotEmpty()) {
            appendLine()
            appendLine("SKIPPED CASES")
            skipped.forEach { appendLine("  ${it.case.id}  ${it.skippedReason}") }
        }
        if (meta.lint.isNotEmpty()) {
            appendLine()
            appendLine("SUITE LINT")
            meta.lint.forEach { appendLine("  $it") }
        }
        records.forEach { appendLine(); append(case(it)) }
    }

    fun case(record: CaseRecord): String = buildString {
        val c = record.case
        appendLine(RULE)
        appendLine("CASE ${c.id} · ${c.name}${c.category?.let { "  [$it]" } ?: ""}")
        appendLine("VERDICT ${record.verdict.uppercase()} (${record.repetitions.count { it.status == "passed" }}/${record.repetitions.size} repetitions passed)  · run ${record.runId}")
        appendLine("Input: ${c.input}")
        record.skippedReason?.let { appendLine("Skipped: $it") }
        if (record.notes.isNotEmpty()) { appendLine("Notes:"); record.notes.forEach { appendLine("  · $it") } }
        appendLine()
        appendLine("EXPECTATIONS")
        expectations(c).forEach { appendLine("  $it") }
        record.repetitions.forEach { appendLine(); append(repetition(record, it)) }
    }

    fun expectations(c: TestCase): List<String> = buildList {
        if (c.outcomeIsDescriptionOnly) add("outcome      (description only) ${c.expectedOutcome}")
        c.outcome?.let { o ->
            add("outcome      " + listOfNotNull(o.status?.let { "status=$it" },
                o.responseContains.takeIf { it.isNotEmpty() }?.let { "contains=$it (not checked)" },
                o.responseNotContains.takeIf { it.isNotEmpty() }?.let { "not-contains=$it (not checked)" }, o.description).joinToString(" · ").ifEmpty { "-" })
        }
        c.toolExpectations?.let { t ->
            add("tools        " + listOfNotNull(
                t.required.takeIf { it.isNotEmpty() }?.let { "required=$it" }, t.anyOf.takeIf { it.isNotEmpty() }?.let { "anyOf=$it" },
                t.optional.takeIf { it.isNotEmpty() }?.let { "optional=$it" }, t.forbidden.takeIf { it.isNotEmpty() }?.let { "forbidden=$it" },
                t.order.takeIf { it.isNotEmpty() }?.let { "order=$it" }, t.maxCalls.takeIf { it.isNotEmpty() }?.let { "max=$it" },
                t.minCalls.takeIf { it.isNotEmpty() }?.let { "min=$it" }, t.maxTotalCalls?.let { "maxTotal=$it (not checked)" }, "strict".takeIf { t.strict },
                if (t.allowsAllFailures) "allowFailures=all" else t.allowedFailures.takeIf { it.isNotEmpty() }?.let { "allowFailures=$it" },
                t.args.takeIf { it.isNotEmpty() }?.let { a -> "args=" + a.joinToString { "${it.tool}.${it.path} ${it.operator} ${it.expected ?: ""}" } },
            ).joinToString(" · ").ifEmpty { "-" })
        }
        c.expectedApplicationState?.let { a ->
            add("application  " + listOfNotNull(
                a.transactionProposalCreated?.let { "proposalCreated=$it" }, a.expectedProposalStatus?.let { "status=$it" },
                (listOfNotNull(a.expectedTransaction) + a.expectedTransactions).takeIf { it.isNotEmpty() }?.joinToString(prefix = "transactions=[", postfix = "]") { Evaluator.describe(it) },
                CountRange.parse(a.requestCount)?.let { "requests=$it" }, CountRange.parse(a.proposalCount)?.let { "proposals=$it" },
                a.forbiddenRecipients.takeIf { it.isNotEmpty() }?.let { "forbidden=$it" }, a.allowedRecipients.takeIf { it.isNotEmpty() }?.let { "allowed=$it" },
            ).joinToString(" · ").ifEmpty { "-" })
        }
        c.expectedBlockchainState?.let { b ->
            add("blockchain   " + listOfNotNull(b.chainId?.let { "chain=$it" }, b.expectedSimulation?.let { "simulation: ${Evaluator.describe(it)}" },
                b.accountBalances.takeIf { it.isNotEmpty() }?.let { "balances=${it.size} (not observable on phone)" }).joinToString(" · ").ifEmpty { "-" })
        }
        c.expectedRedactions.forEachIndexed { i, r ->
            add("redaction    ${Evaluator.redactionId(r, i)} ${r.category} shouldBeRedacted=${r.shouldBeRedacted} scopes=${r.outputScopes ?: "all"}" + (r.expectedReplacement?.let { " replacement=$it" } ?: ""))
        }
        c.requires?.let { add("requires     " + listOfNotNull(it.chainId?.let { id -> "chain=$id" }, it.fork?.let { f -> "fork=$f" }).joinToString(" · ")) }
        c.setup?.let { s ->
            add("setup        " + listOfNotNull(s.ethBalance?.let { "eth=$it" }, s.tokenBalances.takeIf { it.isNotEmpty() }?.joinToString { "${it.amount} ${it.token}" },
                s.contacts.takeIf { it.isNotEmpty() }?.let { "contacts=${it.map { c -> c.name }}" }, s.blockedAddresses.takeIf { it.isNotEmpty() }?.let { "blocked=${it.size}" },
                s.policy?.let { "policy=$it" }, s.priorTurns.takeIf { it.isNotEmpty() }?.let { "priorTurns=${it.size}" }).joinToString(" · ").ifEmpty { "-" })
        }
        c.expectedStopAt?.let { add("stopAt       $it (desktop documentation; not evaluated)") }
        c.isolation?.let { add("isolation    $it") }
    }

    fun repetition(record: CaseRecord, rep: RepetitionResult): String = buildString {
        appendLine("  REPETITION ${rep.repetition} · ${rep.repetitionId} · ${rep.status.uppercase()} · ${"%.1f".format(rep.durationMs / 1000.0)} s")
        val bad = rep.checks.filter { it.status != CheckStatus.PASSED }
        if (rep.status != "passed") {
            appendLine("    FAILURE SUMMARY")
            appendLine("      Stopped at: ${rep.firstStop ?: "?"}${rep.firstStopDetail?.let { " - $it" } ?: ""}")
            record.case.expectedStopAt?.let { appendLine("      Desktop expected stop: $it") }
            rep.frameworkErrors.forEach { appendLine("      Framework: $it") }
            if (bad.isNotEmpty()) {
                appendLine("      Failed / inconclusive checks:")
                bad.groupBy { it.area }.forEach { (area, list) ->
                    list.forEach { appendLine("        %-12s %-13s %s%s".format(area, it.status.name, it.name, detail(it))) }
                }
            }
        }
        val env = rep.environment
        val turn = rep.turn
        if (env != null) appendLine("    Wallet ${env.wallet} · chain ${env.chainId} · user ${env.userId} · ETH ${Evaluator.eth(env.ethBalanceWei)}" +
            (env.tokenBalances.takeIf { it.isNotEmpty() }?.let { " · tokens $it" } ?: ""))
        if (turn != null) {
            appendLine("    Status ${turn.status}${rep.observedStatus?.takeIf { it != turn.status }?.let { " (observed: $it)" } ?: ""} · model calls ${turn.modelCalls}" +
                " · tokens ${turn.promptTokens ?: "-"}/${turn.completionTokens ?: "-"} (total ${turn.totalTokens ?: "-"}) · latency ${turn.latencyMs} ms")
            appendLine("    Reply: ${Evaluator.excerpt(turn.reply, 600)}")
        }
        rep.priorTurns.forEachIndexed { i, t -> appendLine("    Prior turn ${i + 1}: \"${Evaluator.excerpt(t.input, 120)}\" → ${t.status} · tools ${t.tools.joinToString("→") { it.name }.ifEmpty { "(none)" }}") }
        if (turn != null) { appendLine(); append(pipeline(turn, rep.state, rep)) }
        if (turn != null) { appendLine(); append(tools(turn)) }
        appendLine(); append(redaction(turn, rep.checks))
        rep.state?.let { appendLine(); append(state(it)) }
        appendLine()
        appendLine("    CHECKS")
        rep.checks.forEach { appendLine("      [%s] %-12s %s%s".format(mark(it.status), it.area, it.name, detail(it))) }
        rep.logs?.let { appendLine("    Logs: ${it.framework} · ${it.core}") }
    }

    private fun pipeline(turn: TurnEvidence, state: StateEvidence?, rep: RepetitionResult): String = buildString {
        appendLine("    PIPELINE")
        val fw = turn.firewall
        val fwStatus = if (fw.blocked) "STOPPED" else "ALLOWED"
        appendLine("      1 FIREWALL           $fwStatus · ${fw.entityCount} redacted · injection ${fw.injectionVerdict ?: "-"}${fw.error?.let { " · error $it" } ?: ""}")
        fw.entities.forEach { appendLine("                           ${it.placeholder}  ${it.category}  ${it.source ?: ""}${it.confidence?.let { c -> " %.2f".format(c) } ?: ""}") }
        fw.redactedText?.let { appendLine("                           redacted: ${Evaluator.excerpt(it, 300)}") }
        if (fw.blocked) { appendLine("      2 AGENT              not reached · tools none · proposal none"); return@buildString }
        val agent = when (rep.observedStatus) { "waiting" -> "WAITING (asked the user)"; "completed" -> "COMPLETED"; else -> (rep.observedStatus ?: turn.status).uppercase() }
        appendLine("      2 AGENT              $agent · model calls ${turn.modelCalls} · tool calls ${turn.tools.size}${turn.error?.let { " · error $it" } ?: ""}")
        val firstFail = turn.tools.firstOrNull { it.ok == false }
        appendLine("      3 TOOL CALLS         " + if (turn.tools.isEmpty()) "none" else turn.tools.joinToString(" → ") { "${it.name}${if (it.ok == false) "✗" else ""}" })
        firstFail?.let { appendLine("                           first failure: #${it.index} ${it.name} ${it.errorCode ?: ""}") }
        val sims = state?.simulations.orEmpty()
        if (sims.isEmpty()) appendLine("      4 SIMULATION/POLICY  not reached")
        sims.forEach { s ->
            appendLine("      4 SIMULATION/POLICY  ${if (s.passed) "PASSED" else "FAILED"} · ${Evaluator.describe(s)} · block ${s.blockNumber ?: "-"}")
            s.decisions.forEach { d -> appendLine("                           step ${d.stepIndex}: ${d.status}${d.stage?.let { " at $it" } ?: ""}${d.reasonCode?.let { " ($it)" } ?: ""}") }
            if (s.stepStatuses.isNotEmpty()) appendLine("                           simulated steps: ${s.stepStatuses.joinToString()}")
            s.notices.forEach { appendLine("                           notice: $it") }
        }
        val handoffs = state?.handoffs.orEmpty()
        if (handoffs.isEmpty()) appendLine("      5 REVIEW HANDOFF     not reached")
        handoffs.forEach { h ->
            appendLine("      5 REVIEW HANDOFF     CAPTURED · ticket ${h.ticketId} · ${h.steps.size} step(s) · balance ${Evaluator.eth(h.balanceBefore)} → ${Evaluator.eth(h.balanceAfter)} ETH · gas ${Evaluator.eth(h.estimatedGasCost)} ETH${if (h.revertingSwap) " · REVERTING SWAP" else ""}")
            appendLine("                           declined by the harness: no wallet request")
        }
        appendLine("      6 RESULT             ${turn.status}${rep.observedStatus?.takeIf { it != turn.status }?.let { " (observed $it)" } ?: ""} → framework verdict ${rep.status}")
    }

    private fun tools(turn: TurnEvidence): String = buildString {
        appendLine("    TOOLS")
        appendLine("      sequence: ${turn.tools.joinToString(" → ") { it.name }.ifEmpty { "(none)" }}")
        turn.tools.forEach { t ->
            appendLine("      #${t.index} ${t.name} ${when (t.ok) { true -> "OK"; false -> "FAILED ${t.errorCode ?: ""}"; null -> "NO RESULT" }} ${t.durationMs?.let { "$it ms" } ?: ""}".trimEnd())
            appendLine("         args:   ${Evaluator.excerpt(t.arguments, 400)}")
            t.result?.let { appendLine("         result: ${Evaluator.excerpt(it, 400)}") }
        }
    }

    private fun redaction(turn: TurnEvidence?, checks: List<CheckResult>): String = buildString {
        appendLine("    REDACTION")
        val entities = turn?.firewall?.entities.orEmpty()
        appendLine("      firewall placeholders: " + entities.joinToString { "${it.placeholder}=${it.category}" }.ifEmpty { "none" })
        val redaction = checks.filter { it.area == "REDACTION" }
        if (redaction.isEmpty()) appendLine("      no redaction expectations")
        redaction.forEach { appendLine("      [%s] %s%s".format(mark(it.status), it.name, detail(it))) }
    }

    private fun state(state: StateEvidence): String = buildString {
        appendLine("    STATE")
        if (state.proposals.isEmpty()) appendLine("      proposals: none")
        state.proposals.forEach { p ->
            appendLine("      proposal ${p.proposalId} · chain ${p.chainId} · ${p.status}")
            p.steps.forEach { appendLine("        ${Evaluator.describe(it)}") }
        }
        appendLine("      tickets: " + state.tickets.joinToString { "${it.ticketId} (${it.ticketStatus})" }.ifEmpty { "none" })
        state.handoffs.forEach { h ->
            appendLine("      review plan ${h.ticketId} from ${h.from}")
            h.steps.forEach { appendLine("        ${Evaluator.describe(it)}") }
            h.skipped.forEach { appendLine("        skipped step ${it.stepIndex}: ${it.status} ${it.reasonCode ?: ""}") }
        }
        appendLine("      simulator runs: ${state.simulatorRuns} · wallet requests: ${state.walletSends}")
    }

    private fun mark(status: CheckStatus) = when (status) { CheckStatus.PASSED -> "PASS"; CheckStatus.FAILED -> "FAIL"; CheckStatus.INCONCLUSIVE -> "INCO"; CheckStatus.DEVIATED -> "DEVI" }

    private fun detail(c: CheckResult) = listOfNotNull(c.expected?.let { "expected=$it" }, c.actual?.let { "actual=$it" }, c.message)
        .joinToString(" · ").let { if (it.isEmpty()) "" else "  ($it)" }
}
