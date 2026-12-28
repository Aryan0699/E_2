package com.ethereumagent.eval

import com.ethereumagent.agent.core.*
import com.ethereumagent.eval.engine.*
import com.ethereumagent.firewall.contract.*
import com.ethereumagent.firewall.pii.core.CompositePiiRedactor
import com.ethereumagent.firewall.pii.core.CryptoValueDetector
import com.ethereumagent.firewall.pii.core.EthereumAddressDetector
import com.ethereumagent.firewall.pii.core.InMemoryPlaceholderVault
import com.ethereumagent.firewall.pii.core.SecretDetector
import com.ethereumagent.simulator.contract.*
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.*
import java.math.BigInteger
import kotlinx.serialization.json.*

/*
 * JVM stand-ins for the device-only pieces (ONNX firewall, live LLM, REVM, Room), so the engine can
 * drive the app's real AgentLoop and transaction tools end to end without a phone.
 */

/** The real regex redaction pipeline (secret + address + value detectors, in-memory vault). */
class RedactingFirewall : FirewallClient {
    private val vault = InMemoryPlaceholderVault()
    private val redactor = CompositePiiRedactor(listOf(SecretDetector(), EthereumAddressDetector(), CryptoValueDetector()), vault)

    override suspend fun process(request: FirewallRequest): FirewallResponse {
        val result = redactor.redact(request.sessionId, request.text)
        return FirewallResponse(request.requestId, result.processedText, result.replacements.map { RedactedEntity(it.placeholder, it.category, it.source, it.confidence) })
    }

    override suspend fun reveal(request: RevealRequest): RevealResponse {
        val entry = vault.reveal(request.sessionId, request.placeholder)
        return RevealResponse(request.requestId, request.placeholder, entry != null, entry?.category, entry?.value)
    }

    override fun close() = Unit
}

class InMemoryToolStore : ResolutionRepository, CalculatorRepository, ContractReferenceRepository {
    private val resolutions = mutableListOf<Pair<ToolCallContext, StoredResolution>>()
    private val calculations = mutableMapOf<Pair<String, String>, String>()
    private fun same(a: ToolCallContext, b: ToolCallContext) = a.userId == b.userId && a.chatSessionId == b.chatSessionId

    override suspend fun addressFor(name: String): String? = null
    override suspend fun find(context: ToolCallContext, placeholder: String, tag: String) =
        resolutions.firstOrNull { same(it.first, context) && it.second.placeholder == placeholder && it.second.tag == tag }?.second
    override suspend fun save(context: ToolCallContext, resolution: StoredResolution) { resolutions += context to resolution }
    override suspend fun value(context: ToolCallContext, reference: String) =
        resolutions.firstOrNull { same(it.first, context) && it.second.resolvedPlaceholder == reference }?.second?.value
    override suspend fun findByValue(context: ToolCallContext, value: String) =
        resolutions.firstOrNull { same(it.first, context) && it.second.value.equals(value, true) }?.second
    override suspend fun get(context: ToolCallContext, reference: String) = calculations[context.chatSessionId to reference]
    override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) { calculations[context.chatSessionId to reference] = value }
}

class InMemoryMemoryStore : AgentMemoryStore {
    private val chat = mutableListOf<ChatMessage>()
    private val context = mutableListOf<ContextMessage>()
    private var nextId = 1L

    override suspend fun appendChat(message: ChatMessage): Long = nextId++.also { chat += message.copy(id = it) }
    override suspend fun appendContext(messages: List<ContextMessage>) { messages.forEach { context += it.copy(id = nextId++) } }
    override suspend fun recentContext(userId: String, sessionId: String, maxPrompts: Int): List<ContextMessage> {
        val rows = context.filter { it.userId == userId && it.sessionId == sessionId && it.seq >= 0 }
        val prompts = rows.map { it.promptId }.distinct().takeLast(maxPrompts).toSet()
        return rows.filter { it.promptId in prompts }
    }
    override suspend fun promptContext(userId: String, sessionId: String, promptId: String) =
        executionTrace(userId, sessionId, promptId).filter { it.seq >= 0 }
    override suspend fun executionTrace(userId: String, sessionId: String, promptId: String) =
        context.filter { it.userId == userId && it.sessionId == sessionId && it.promptId == promptId }.sortedBy { it.seq }
    override suspend fun chatHistory(userId: String, sessionId: String, limit: Int) =
        chat.filter { it.userId == userId && it.sessionId == sessionId }.takeLast(limit)
    override suspend fun sessions(userId: String, limit: Int) = emptyList<ChatSessionSummary>()
    override suspend fun deleteSession(userId: String, sessionId: String) = Unit
}

/** Replies scripted per call of a turn (restarting at each user prompt). A missing step answers plainly. */
class ScriptedLlm(private val steps: List<suspend (List<LlmMessage>) -> LlmResponse>) : LlmClient {
    private var calls = 0
    override suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse {
        if (messages.lastOrNull()?.role == AgentRoles.USER) calls = 0
        val step = steps.getOrNull(calls++) ?: return answer("Done.")
        return step(messages)
    }
}

fun answer(text: String) = LlmResponse(LlmMessage(AgentRoles.ASSISTANT, text))
fun callTools(vararg calls: Pair<String, JsonObject>) = LlmResponse(LlmMessage(AgentRoles.ASSISTANT, null,
    calls.mapIndexed { i, (name, args) -> LlmToolCall("call_${name}_$i", name, args.toString()) }))

fun List<LlmMessage>.lastToolResults(): List<JsonObject> =
    takeLastWhile { it.role == AgentRoles.TOOL }.map { Json.parseToJsonElement(it.content!!).jsonObject }

fun List<LlmMessage>.resolvedRefs(): List<String> = filter { it.role == AgentRoles.TOOL && it.name == "resolve" }
    .map { Json.parseToJsonElement(it.content!!).jsonObject["output"]!!.jsonObject["resolvedPlaceholder"]!!.jsonPrimitive.content }

/**
 * An empty chain (every account at 0 ETH) for the app's real NativeTransferSessionSimulator: balances
 * come only from the eval overrides, as on the device. Each transfer costs 21000 gas at 1 gwei.
 */
class EmptyChain : com.ethereumagent.simulator.core.ForkChainStateProvider, com.ethereumagent.simulator.core.NativeSessionEngine {
    override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig) = com.ethereumagent.simulator.core.ChainSnapshot(
        PinnedBlock(intent.chainId, "100", "0x" + "11".repeat(32), "1700000000", "1000000000", "OSAKA"), "30000000",
        "0x00000000000000000000000000000000000000aa", null, "0",
        (listOf(intent.account.address) + intent.steps.map { it.to }).distinct().map { com.ethereumagent.simulator.core.SnapshotAccount(it, "0", "0", "0x") },
    )

    override suspend fun fetchPinnedSnapshot(intent: ExecutionIntent, config: SimulatorConfig, original: com.ethereumagent.simulator.core.ChainSnapshot) =
        original.copy(accounts = (original.accounts + intent.steps.map { com.ethereumagent.simulator.core.SnapshotAccount(it.to, "0", "0", "0x") }).distinctBy { it.address.lowercase() })

    override fun forkReader(config: SimulatorConfig, block: PinnedBlock) = com.ethereumagent.simulator.core.ForkStateReader { _, _, _ -> "0x0" }

    override suspend fun open(snapshot: com.ethereumagent.simulator.core.ChainSnapshot, intent: ExecutionIntent): com.ethereumagent.simulator.core.NativeEngineSession {
        var current = BigInteger(snapshot.accounts.first { it.address.equals(intent.account.address, true) }.balance)
        return object : com.ethereumagent.simulator.core.NativeEngineSession {
            override suspend fun runStep(stepIndex: Int): com.ethereumagent.simulator.core.NativeStepFacts {
                val value = BigInteger(intent.steps[stepIndex - 1].value)
                val cost = BigInteger.valueOf(21_000L * 1_000_000_000L)
                val before = current
                val ok = before >= value + cost
                if (ok) current = before - value - cost
                return com.ethereumagent.simulator.core.NativeStepFacts(stepIndex, if (ok) "success" else "rejected", if (ok) null else "not_enough_eth",
                    if (ok) "21000" else "0", "1000000000", "1000000", "1000000000", before.toString(), current.toString(),
                    stepIndex.toString(), (stepIndex + if (ok) 1 else 0).toString(), "0", "0", 1)
            }
            override fun close() = Unit
        }
    }
}

/** Policies by scope, as the encrypted store would hold them after setup. */
class MapPolicy : PolicySource, PolicyWriter {
    private val rules = mutableMapOf<PolicyScope, PolicySnapshot>()
    override suspend fun read(scope: PolicyScope) = rules[scope.copy(wallet = scope.wallet.lowercase())] ?: PolicySnapshot(0, TransferPolicy())
    override suspend fun write(scope: PolicyScope, rules: TransferPolicy) {
        val key = scope.copy(wallet = scope.wallet.lowercase())
        this.rules[key] = PolicySnapshot((this.rules[key]?.revision ?: 0) + 1, rules)
    }
}

/** The app's agent loop and tools over JVM fakes, wrapped by the eval recorders exactly as on the device. */
fun jvmStack(perf: com.ethereumagent.eval.perf.PerfProbe = com.ethereumagent.eval.perf.PerfProbe.NONE, script: () -> List<suspend (List<LlmMessage>) -> LlmResponse>): AgentStack {
    val recorder = EvalRecorder(perf)
    val accounts = EvalAccounts()
    val overrides = StateOverrides()
    val directory = EvalDirectory()
    val policy = MapPolicy()
    val firewall = RecordingFirewall(RedactingFirewall(), recorder)
    val tools = InMemoryToolStore()
    val transactions = InMemoryTransactionStore()
    val memory = InMemoryMemoryStore()
    val chain = EmptyChain()
    val registry = AgentTools.create(ToolPorts(
        tools, tools, tools,
        resolutionProviders = listOf(FirewallResolutionProvider { firewall }, PhonebookResolutionProvider { directory.all() }, LiteralResolutionProvider()),
        connectedAccount = accounts, transactions = transactions,
        simulation = recordingSimulation(SessionSimulationPort(com.ethereumagent.simulator.core.NativeTransferSessionSimulator(
            OverridingChainStateProvider(chain, overrides), chain), config = { SimulatorConfig("https://unused.invalid", it) }), recorder),
        execution = EvalExecutionPort(recorder, accounts::chainOf), walletState = accounts, policy = policy,
    ))
    val loop = AgentLoop(
        registry, firewall, RecordingLlm(ScriptedLlm(script()), recorder), memory, ReferenceLookup(tools, tools),
        logger = RecordingLogger(recorder), wallet = accounts, promptInjectionClassifier = PromptInjectionClassifier { 0.0 },
    )
    return AgentStack(loop, transactions, memory, recorder, accounts, overrides, directory, policy, firewall = firewall)
}

/** resolve both placeholders → build_txn → simulate_txn → execute_txn (if a ticket) → answer. */
fun transferScript(chainId: Long, finalAnswer: String = "The transfer is ready for your review."): List<suspend (List<LlmMessage>) -> LlmResponse> = listOf(
    { _ ->
        callTools(
            "resolve" to buildJsonObject { put("placeholder", "<Placeholder_address_1>"); put("tag", "public_address") },
            "resolve" to buildJsonObject { put("placeholder", "<Placeholder_val_1>"); put("tag", "number") },
        )
    },
    { messages ->
        val (to, value) = messages.resolvedRefs()
        callTools("build_txn" to buildJsonObject { put("to", to); put("value", value); put("chain_id", chainId) })
    },
    { _ -> callTools("simulate_txn" to buildJsonObject {}) },
    { messages ->
        val ticket = messages.lastToolResults().single()["output"]?.jsonObject?.get("ticketId")?.jsonPrimitive?.contentOrNull
        if (ticket == null) answer("I could not prepare this transfer: it was not allowed.")
        else callTools("execute_txn" to buildJsonObject { put("ticketId", ticket) })
    },
    { _ -> answer(finalAnswer) },
)
