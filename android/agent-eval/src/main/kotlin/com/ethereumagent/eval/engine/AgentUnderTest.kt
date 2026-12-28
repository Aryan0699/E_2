package com.ethereumagent.eval.engine

import com.ethereumagent.agent.core.AgentEvent
import com.ethereumagent.agent.core.AgentLoop
import com.ethereumagent.agent.core.AgentMemoryStore
import com.ethereumagent.eval.compat.PhoneSetup
import com.ethereumagent.eval.evidence.CheckResult
import com.ethereumagent.eval.evidence.CheckStatus
import com.ethereumagent.eval.evidence.EntityEvidence
import com.ethereumagent.eval.evidence.EnvironmentEvidence
import com.ethereumagent.eval.evidence.FirewallEvidence
import com.ethereumagent.eval.evidence.StateEvidence
import com.ethereumagent.eval.evidence.ToolCallEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.eval.perf.ResourcePoint
import com.ethereumagent.eval.perf.TurnPerf
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.tools.core.ConnectedAccount
import com.ethereumagent.tools.core.PolicyScope
import com.ethereumagent.tools.core.TransactionStore
import com.ethereumagent.tools.core.TransferPolicy
import java.math.BigInteger
import java.security.SecureRandom
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

enum class Isolation { SESSION, FULL;
    companion object { fun of(value: String?) = if (value.equals("full", ignoreCase = true)) FULL else SESSION }
}

data class RepetitionSpec(
    val caseId: String,
    val repetition: Int,
    val isolation: Isolation,
    val chainId: Long,
    val setup: PhoneSetup,
)

/** What the runner drives: the phone stack on a device, or a scripted stack in JVM tests. */
interface AgentUnderTest {
    val description: AgentDescription

    /** Null when [chainId] can be simulated here; otherwise why not (the case is skipped, not failed). */
    fun chainUnavailable(chainId: Long): String?

    suspend fun startRepetition(spec: RepetitionSpec, log: (String) -> Unit): RepetitionSession
    suspend fun close()
}

data class AgentDescription(val device: String, val agent: String, val model: String, val firewall: String, val simulator: String)

interface RepetitionSession {
    val environment: EnvironmentEvidence
    suspend fun send(text: String): TurnEvidence
    suspend fun state(turn: TurnEvidence): StateEvidence
    suspend fun setupChecks(): List<CheckResult>
    suspend fun nativeBalance(address: String): String? = null
    suspend fun observedChainId(): Long? = null
    suspend fun placeholderValues(entities: List<EntityEvidence>): Map<String, String> = emptyMap()
    /** Redaction scopes that only the stack can see. */
    suspend fun scopes(): StackScopes
    suspend fun end()
}

data class StackScopes(val llmRequests: String, val persistedContext: String, val coreLog: String, val faults: List<String>)

fun interface PolicyWriter { suspend fun write(scope: PolicyScope, rules: TransferPolicy) }

/** Reads state back through one path (RPC reads or the simulator's fork) to prove an override took effect. */
interface StateProbe {
    val name: String
    suspend fun chainId(configuredChainId: Long): Long? = null
    suspend fun nativeBalance(chainId: Long, address: String): BigInteger
    suspend fun tokenBalance(chainId: Long, token: String, holder: String): BigInteger
}

/** One assembled agent stack: the app's own loop and tools, wrapped by the recorders. */
class AgentStack(
    val loop: AgentLoop,
    val store: TransactionStore,
    val memory: AgentMemoryStore,
    val recorder: EvalRecorder,
    val accounts: EvalAccounts,
    val overrides: StateOverrides,
    val directory: EvalDirectory,
    val policy: PolicyWriter,
    val probes: List<StateProbe> = emptyList(),
    val close: suspend () -> Unit = {},
    val firewall: FirewallClient? = null,
)

/**
 * Runs repetitions on stacks made by [factory]. Session isolation reuses one stack (new user, chat
 * and wallet per repetition); full isolation closes it and builds a fresh one (new database and
 * firewall vault) before the repetition.
 */
class StackAgentUnderTest(
    override val description: AgentDescription,
    private val factory: suspend () -> AgentStack,
    private val chains: (Long) -> String? = { null },
    private val label: String? = null,
    private val clock: () -> Long = System::currentTimeMillis,
) : AgentUnderTest {
    private var stack: AgentStack? = null
    private val random = SecureRandom()

    override fun chainUnavailable(chainId: Long) = chains(chainId)

    override suspend fun startRepetition(spec: RepetitionSpec, log: (String) -> Unit): RepetitionSession {
        if (spec.isolation == Isolation.FULL && stack != null) {
            log("full isolation: closing the stack (database, firewall vault) before repetition ${spec.repetition}")
            stack?.close?.invoke(); stack = null
        }
        val current = stack ?: factory().also { stack = it; log("stack ready") }
        val userId = "eval-" + UUID.randomUUID().toString().take(8)
        val sessionId = current.loop.newSessionId()
        val wallet = "0x" + ByteArray(20).also(random::nextBytes).joinToString("") { "%02x".format(it) }
        current.accounts.register(sessionId, ConnectedAccount("eoa", wallet, spec.chainId))
        current.overrides.set(wallet, spec.setup.ethBalanceWei, spec.setup.tokenBalances)
        current.directory.set(userId, spec.setup.contacts)
        current.policy.write(PolicyScope(userId, wallet, spec.chainId), spec.setup.policy)
        current.recorder.beginRepetition()
        log("repetition ${spec.repetition}: user=$userId session=$sessionId wallet=$wallet chain=${spec.chainId} eth=${spec.setup.ethBalanceWei} wei")
        spec.setup.tokenBalances.forEach { log("  token override ${it.token.symbol}=${it.raw} (slot ${it.token.balanceSlot})") }
        if (spec.setup.contacts.isNotEmpty()) log("  contacts ${spec.setup.contacts.map { it.first }}")
        log("  policy ${spec.setup.policy}")
        val environment = EnvironmentEvidence(
            device = description.device, agent = description.agent, model = description.model, firewall = description.firewall,
            simulator = description.simulator, chainId = spec.chainId, wallet = wallet, userId = userId, sessionId = sessionId,
            ethBalanceWei = spec.setup.ethBalanceWei.toString(),
            tokenBalances = spec.setup.tokenBalances.associate { it.token.symbol to it.raw.toString() },
            policy = spec.setup.policy.toString(), label = label,
        )
        return LoopRepetitionSession(current, environment, spec, clock)
    }

    override suspend fun close() { stack?.close?.invoke(); stack = null }
}

/** Drives the real [AgentLoop] for one repetition and turns its events and stores into evidence. */
class LoopRepetitionSession(
    private val stack: AgentStack,
    override val environment: EnvironmentEvidence,
    private val spec: RepetitionSpec,
    private val clock: () -> Long,
) : RepetitionSession {
    private val userId = environment.userId
    private val sessionId = environment.sessionId

    override suspend fun send(text: String): TurnEvidence {
        stack.recorder.beginTurn()
        val started = clock()
        val perf = stack.recorder.perf
        val begin = perf.point()
        perf.checkpoint("turn:start", spec.caseId, "rep ${spec.repetition}")
        val tools = mutableListOf<ToolCallEvidence>()
        val toolStarts = mutableMapOf<String, Pair<Int, Long>>()
        val toolPoints = mutableMapOf<String, ResourcePoint>()
        var redacted: AgentEvent.FirewallChecked? = null
        var verdict: String? = null
        var promptId: String? = null
        val result = try {
            stack.loop.send(userId, sessionId, text) { event ->
                promptId = event.promptId
                when (event) {
                    is AgentEvent.FirewallChecked -> redacted = event
                    is AgentEvent.PromptInjectionChecked -> verdict = event.verdict.name
                    is AgentEvent.ToolStarted -> {
                        toolStarts[event.callId] = tools.size to clock()
                        toolPoints[event.callId] = perf.point()
                        tools += ToolCallEvidence(tools.size + 1, event.callId, event.name, event.arguments)
                    }
                    is AgentEvent.ToolFinished -> toolStarts[event.callId]?.let { (i, at) ->
                        tools[i] = tools[i].copy(ok = event.ok, result = event.result, errorCode = if (event.ok) null else errorCode(event.result), durationMs = clock() - at)
                        toolPoints.remove(event.callId)?.let { stack.recorder.record("tool", event.name, it, perf.point(), event.ok) }
                    }
                    else -> Unit
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            stack.recorder.fault("agent turn threw ${error.javaClass.simpleName}: ${error.message}")
            val turn = stack.recorder.turn()
            return TurnEvidence(promptId ?: "unknown", text, "error", "", null, turn.llmCalls, turn.promptTokens, turn.completionTokens, turn.totalTokens,
                clock() - started, firewall(promptId, redacted, verdict, blocked = false), tools, "${error.javaClass.simpleName}: ${error.message}",
                turnPerf(begin, started, turn.modules))
        }
        val turn = stack.recorder.turn()
        return TurnEvidence(
            promptId = result.promptId, input = text, status = result.status.wire, reply = result.text, redactedReply = result.redactedText,
            modelCalls = turn.llmCalls, promptTokens = turn.promptTokens, completionTokens = turn.completionTokens, totalTokens = turn.totalTokens,
            latencyMs = clock() - started, firewall = firewall(result.promptId, redacted, verdict, blocked = result.status.wire == "blocked"), tools = tools,
            perf = turnPerf(begin, started, turn.modules),
            statusReported = true,
        )
    }

    private fun turnPerf(begin: ResourcePoint, started: Long, modules: List<com.ethereumagent.eval.perf.ModuleTiming>): TurnPerf {
        val end = stack.recorder.perf.point()
        stack.recorder.perf.checkpoint("turn:end", spec.caseId, "rep ${spec.repetition}")
        return TurnPerf(
            startMs = begin.atMs, wallMs = clock() - started, cpuMs = end.cpuMs - begin.cpuMs,
            javaStartKb = begin.javaKb, javaEndKb = end.javaKb, nativeStartKb = begin.nativeKb, nativeEndKb = end.nativeKb,
            modules = modules,
        )
    }

    private fun firewall(promptId: String?, checked: AgentEvent.FirewallChecked?, verdict: String?, blocked: Boolean): FirewallEvidence {
        val response = promptId?.let(stack.recorder::firewallResponse)
        return FirewallEvidence(
            redactedText = checked?.redactedText, entityCount = checked?.entityCount ?: 0,
            entities = response?.entities.orEmpty().map { EntityEvidence(it.placeholder, it.category, it.source, it.confidence?.toDouble()) },
            injectionVerdict = verdict, blocked = blocked, error = response?.error?.let { "${it.code}: ${it.message}" },
        )
    }

    override suspend fun state(turn: TurnEvidence): StateEvidence {
        val snapshot = stack.recorder.turn()
        return StateCollector(stack.store).collect(userId, sessionId, turn, snapshot.handoffs, snapshot.walletSends, snapshot.simulatorRuns)
    }

    override suspend fun setupChecks(): List<CheckResult> {
        val checks = mutableListOf<CheckResult>()
        for (probe in stack.probes) {
            checks += probeCheck("setup:balance:${probe.name}", spec.setup.ethBalanceWei) { probe.nativeBalance(spec.chainId, environment.wallet) }
            for (t in spec.setup.tokenBalances) {
                checks += probeCheck("setup:token:${t.token.symbol}:${probe.name}", t.raw) { probe.tokenBalance(spec.chainId, t.token.address, environment.wallet) }
            }
        }
        return checks
    }

    override suspend fun nativeBalance(address: String): String? = try {
        stack.probes.firstOrNull()?.nativeBalance(spec.chainId, address)?.toString()
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }

    override suspend fun observedChainId(): Long? = try {
        stack.probes.firstOrNull()?.chainId(spec.chainId)
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }

    override suspend fun placeholderValues(entities: List<EntityEvidence>): Map<String, String> {
        val firewall = stack.firewall ?: return emptyMap()
        return buildMap {
            for (entity in entities.distinctBy { it.placeholder }) {
                if (entity.category == "secret") continue
                val reveal = firewall.reveal(RevealRequest("eval-verify", sessionId, entity.placeholder))
                if (reveal.found) reveal.value?.let { put(entity.placeholder, it) }
            }
        }
    }

    private suspend fun probeCheck(name: String, expected: BigInteger, read: suspend () -> BigInteger): CheckResult = try {
        val actual = read()
        CheckResult(name, "SETUP", if (actual == expected) CheckStatus.PASSED else CheckStatus.INCONCLUSIVE, expected.toString(), actual.toString(),
            if (actual == expected) null else "override did not take effect; the case's premise does not hold")
    } catch (error: CancellationException) { throw error } catch (error: Exception) {
        CheckResult(name, "SETUP", CheckStatus.INCONCLUSIVE, expected.toString(), null, "could not read back: ${error.javaClass.simpleName}: ${error.message}")
    }

    override suspend fun scopes(): StackScopes {
        val context = stack.memory.recentContext(userId, sessionId, 100).joinToString("\n") { "${it.role}: ${it.content} ${it.toolCalls}" }
        return StackScopes(stack.recorder.llmTranscript(), context, stack.recorder.coreLog(), stack.recorder.faults())
    }

    override suspend fun end() = Unit

    private fun errorCode(result: String): String? = runCatching {
        val error = (Json.parseToJsonElement(result) as JsonObject)["error"] as? JsonObject
        (error?.get("code") as? JsonPrimitive)?.contentOrNull
    }.getOrNull() ?: Regex("\"code\"\\s*:\\s*\"([A-Z_]+)\"").find(result)?.groupValues?.get(1)
}
