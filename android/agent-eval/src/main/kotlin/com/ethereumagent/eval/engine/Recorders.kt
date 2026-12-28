package com.ethereumagent.eval.engine

import com.ethereumagent.agent.core.AgentLogger
import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.agent.core.LlmClient
import com.ethereumagent.agent.core.LlmMessage
import com.ethereumagent.agent.core.LlmResponse
import com.ethereumagent.agent.core.LlmToolSpec
import com.ethereumagent.eval.perf.ModuleTiming
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.perf.ResourcePoint
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.firewall.contract.RevealResponse
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulationReplay
import com.ethereumagent.simulator.contract.SimulationReport
import com.ethereumagent.simulator.contract.SimulationSession
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.ConnectedAccount
import com.ethereumagent.tools.core.ConnectedAccountPort
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.NamedAddress
import com.ethereumagent.tools.core.ReplaySimulationPort
import com.ethereumagent.tools.core.SimulationPort
import com.ethereumagent.tools.core.StepOutcome
import com.ethereumagent.tools.core.TransactionExecutionPort
import com.ethereumagent.tools.core.WalletSnapshot
import com.ethereumagent.tools.core.WalletStatePort
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Everything the wrappers around the agent stack observe. Per-turn buffers are reset by
 * [beginTurn]; per-repetition buffers (redaction scopes) by [beginRepetition].
 */
class EvalRecorder(val perf: PerfProbe = PerfProbe.NONE) {
    private val lock = Any()
    private val repetitionLlm = StringBuilder()
    private val turnLlm = StringBuilder()
    private val repetitionCore = StringBuilder()
    private val firewall = mutableMapOf<String, FirewallResponse>()
    private val turnHandoffs = mutableListOf<Pair<ExecutionPlan, Boolean>>()
    private val faults = mutableListOf<String>()
    private var llmCalls = 0
    private var prompt = 0L
    private var completion = 0L
    private var total = 0L
    private var usageSeen = false
    private var sends = 0
    private var simulatorRuns = 0
    private val timings = mutableListOf<ModuleTiming>()

    fun beginRepetition() = synchronized(lock) { repetitionLlm.clear(); repetitionCore.clear(); firewall.clear(); faults.clear() }

    fun beginTurn() = synchronized(lock) {
        turnLlm.clear(); turnHandoffs.clear(); llmCalls = 0; prompt = 0; completion = 0; total = 0; usageSeen = false; sends = 0; simulatorRuns = 0; timings.clear()
    }

    fun llmRequest(messages: List<LlmMessage>) = synchronized(lock) {
        llmCalls++
        // The system message is the app's fixed prompt (plus the wallet reference): not user data, and full
        // of small numbers ("chain_id 1", "0.5%") that would collide with amount redaction checks.
        val text = messages.filter { it.role != AgentRoles.SYSTEM }.joinToString("\n") { "${it.role}: ${it.content} ${it.toolCalls}" }
        turnLlm.append(text).append('\n'); repetitionLlm.append(text).append('\n')
    }

    /** Times (wall, process CPU, heap growth) one call into a module, recording it even when it throws. */
    suspend fun <T> measure(module: String, name: String? = null, block: suspend () -> T): T {
        val begin = perf.point()
        var ok = false
        try {
            return block().also { ok = true }
        } finally {
            record(module, name, begin, perf.point(), ok)
        }
    }

    fun record(module: String, name: String?, begin: ResourcePoint, end: ResourcePoint, ok: Boolean) = synchronized(lock) {
        timings += ModuleTiming(module, name, begin.atMs, end.atMs - begin.atMs, end.cpuMs - begin.cpuMs, end.javaKb - begin.javaKb, end.nativeKb - begin.nativeKb, ok)
    }

    /** The agent loop's wait before retrying a rate-limited / failed LLM request: provider throttling, not app work. */
    fun backoff(waitMs: Long, reason: String) = synchronized(lock) {
        timings += ModuleTiming("llm-backoff", reason, System.currentTimeMillis(), waitMs, 0, 0, 0, true)
    }

    fun usage(promptTokens: Long, completionTokens: Long, totalTokens: Long) = synchronized(lock) {
        usageSeen = true; prompt += promptTokens; completion += completionTokens; total += totalTokens
    }

    fun firewall(requestId: String, response: FirewallResponse) = synchronized(lock) { firewall[requestId] = response }
    fun handoff(plan: ExecutionPlan, revertingSwap: Boolean) = synchronized(lock) { turnHandoffs += plan to revertingSwap }
    fun walletSend() = synchronized(lock) { sends++ }
    fun simulatorRun() = synchronized(lock) { simulatorRuns++ }
    fun fault(message: String) = synchronized(lock) { faults += message; core("FAULT", message) }

    fun core(level: String, message: String) = synchronized(lock) {
        repetitionCore.append(Instant.now()).append(' ').append(level).append(' ').append(message).append('\n')
    }

    data class TurnSnapshot(
        val llmCalls: Int, val promptTokens: Long?, val completionTokens: Long?, val totalTokens: Long?,
        val handoffs: List<Pair<ExecutionPlan, Boolean>>, val walletSends: Int, val simulatorRuns: Int,
        val modules: List<ModuleTiming> = emptyList(),
    )

    fun turn(): TurnSnapshot = synchronized(lock) {
        TurnSnapshot(llmCalls, prompt.takeIf { usageSeen }, completion.takeIf { usageSeen }, total.takeIf { usageSeen }, turnHandoffs.toList(), sends, simulatorRuns, timings.toList())
    }

    fun firewallResponse(requestId: String): FirewallResponse? = synchronized(lock) { firewall[requestId] }
    fun llmTranscript(): String = synchronized(lock) { repetitionLlm.toString() }
    fun coreLog(): String = synchronized(lock) { repetitionCore.toString() }
    fun faults(): List<String> = synchronized(lock) { faults.toList() }
}

/** Records exactly what goes to the provider, then delegates to the real client. */
class RecordingLlm(private val inner: LlmClient, private val recorder: EvalRecorder) : LlmClient {
    override suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse {
        recorder.llmRequest(messages)
        return recorder.measure("llm") { inner.complete(messages, tools) }
    }
}

/** Keeps every firewall response (placeholders, categories, detector sources) by request id (= prompt id). */
class RecordingFirewall(private val inner: FirewallClient, private val recorder: EvalRecorder) : FirewallClient {
    override suspend fun process(request: FirewallRequest): FirewallResponse =
        recorder.measure("firewall", "process") { inner.process(request) }.also { recorder.firewall(request.requestId, it) }

    override suspend fun reveal(request: RevealRequest): RevealResponse = recorder.measure("firewall", "reveal") { inner.reveal(request) }
    override fun close() = inner.close()
}

/** Writes the agent's redacted diagnostics to the repetition's core log, and optionally elsewhere (logcat). */
class RecordingLogger(private val recorder: EvalRecorder, private val delegate: AgentLogger = AgentLogger.NONE) : AgentLogger {
    override fun log(level: AgentLogger.Level, message: String, error: Throwable?) {
        recorder.core(level.name, message + (error?.let { " ${it.javaClass.simpleName}: ${it.message}" } ?: ""))
        RETRY.find(message)?.let { recorder.backoff(it.groupValues[1].toLong(), "http${it.groupValues[2]}") }
        delegate.log(level, message, error)
    }
}

private val RETRY = Regex("llm retry \\d+ in (\\d+)ms .*?http=(\\w+)")

/**
 * Stop at the simulation result. The in-app review receives the simulated [ExecutionPlan]; the
 * harness records it and DECLINES, so the wallet is never asked and the phone user never sees a
 * permission prompt. A send can therefore never happen; if one does, it is a framework fault.
 */
class EvalExecutionPort(
    private val recorder: EvalRecorder,
    private val chainOf: (sessionId: String) -> Long?,
) : TransactionExecutionPort {
    override suspend fun ensureChain(sessionId: String, chainId: Long): Boolean = chainOf(sessionId) == chainId
    override suspend fun review(plan: ExecutionPlan): Boolean { recorder.handoff(plan, revertingSwap = false); return false }
    override suspend fun reviewRevertingSwap(plan: ExecutionPlan): Boolean { recorder.handoff(plan, revertingSwap = true); return false }
    override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome {
        recorder.walletSend()
        recorder.fault("wallet send reached for ticket ${plan.ticketId} step ${step.stepIndex}; the review was declined, this must not happen")
        return StepOutcome.Failed("EVAL_NO_WALLET")
    }
}

/**
 * Counts and times simulator runs; keeps the replay capability the policy path, swap and contract tools use.
 * `simulator:open` is the snapshot fetch + engine session (RPC reads, network-bound); `simulator:runStep` is
 * the REVM execution (CPU-bound). `simulator:simulate` is the one-shot path used when no policy is saved.
 */
fun recordingSimulation(inner: SimulationPort, recorder: EvalRecorder): SimulationPort =
    if (inner is ReplaySimulationPort) object : ReplaySimulationPort {
        override suspend fun simulate(intent: ExecutionIntent): SimulationReport {
            recorder.simulatorRun()
            return recorder.measure("simulator", "simulate") { inner.simulate(intent) }
        }

        override fun replay(chainId: Long): SimulationReplay {
            val replay = inner.replay(chainId)
            return SimulationReplay { intent ->
                recorder.simulatorRun()
                MeasuredSession(recorder.measure("simulator", "open") { replay.open(intent) }, recorder)
            }
        }
    } else SimulationPort { intent -> recorder.simulatorRun(); recorder.measure("simulator", "simulate") { inner.simulate(intent) } }

private class MeasuredSession(private val inner: SimulationSession, private val recorder: EvalRecorder) : SimulationSession by inner {
    override suspend fun runStep(stepIndex: Int): SimulationReport = recorder.measure("simulator", "runStep") { inner.runStep(stepIndex) }
}

/** The "connected wallet" of each chat: a fresh address per repetition, reported to the agent. */
class EvalAccounts : ConnectedAccountPort, WalletStatePort {
    private val accounts = ConcurrentHashMap<String, ConnectedAccount>()
    @Volatile private var latest: ConnectedAccount? = null

    fun register(sessionId: String, account: ConnectedAccount) { accounts[sessionId] = account; latest = account }
    fun chainOf(sessionId: String): Long? = accounts[sessionId]?.chainId

    override suspend fun account(context: ToolCallContext): ConnectedAccount? = accounts[context.chatSessionId]
    override suspend fun snapshot(): WalletSnapshot = WalletSnapshot(available = true, connected = latest != null, chainId = latest?.chainId)
}

/** Phonebook contacts per user, behind the app's PhonebookResolutionProvider. */
class EvalDirectory {
    private val records = ConcurrentHashMap<String, List<NamedAddress>>()
    fun set(userId: String, contacts: List<Pair<String, String>>) { records[userId] = contacts.map { NamedAddress(userId, it.first, it.second) } }
    fun all(): List<NamedAddress> = records.values.flatten()
}
