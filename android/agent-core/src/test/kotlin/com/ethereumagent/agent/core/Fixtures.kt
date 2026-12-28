package com.ethereumagent.agent.core

import com.ethereumagent.firewall.contract.*
import com.ethereumagent.firewall.pii.core.CompositePiiRedactor
import com.ethereumagent.firewall.pii.core.CryptoValueDetector
import com.ethereumagent.firewall.pii.core.EthereumAddressDetector
import com.ethereumagent.firewall.pii.core.InMemoryPlaceholderVault
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.core.*
import kotlinx.serialization.json.*

/** The real input-firewall redaction pipeline (address + value detectors, in-memory vault) behind the client contract. */
class RedactingFirewall : FirewallClient {
    private val vault = InMemoryPlaceholderVault()
    private val redactor = CompositePiiRedactor(listOf(EthereumAddressDetector(), CryptoValueDetector()), vault)
    var available = true
    var processed = 0

    override suspend fun process(request: FirewallRequest): FirewallResponse {
        if (!available) throw IllegalStateException("DAEMON_UNAVAILABLE")
        processed++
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
    val resolutions = mutableListOf<Pair<ToolCallContext, StoredResolution>>()
    val calculations = mutableMapOf<Pair<String, String>, String>()
    val contracts = mutableMapOf<String, String>()

    private fun same(a: ToolCallContext, b: ToolCallContext) = a.userId == b.userId && a.chatSessionId == b.chatSessionId

    override suspend fun addressFor(name: String) = contracts[name.lowercase()]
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
    val chat = mutableListOf<ChatMessage>()
    val context = mutableListOf<ContextMessage>()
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
    override suspend fun sessions(userId: String, limit: Int) = chat.filter { it.userId == userId }.groupBy { it.sessionId }.map { (id, rows) ->
        ChatSessionSummary(id, rows.firstOrNull { it.role == AgentRoles.USER }?.content, rows.size, rows.minOf { it.createdAtMs }, rows.maxOf { it.createdAtMs })
    }.sortedByDescending { it.lastActivityMs }.take(limit)
    override suspend fun deleteSession(userId: String, sessionId: String) {
        chat.removeAll { it.userId == userId && it.sessionId == sessionId }
        context.removeAll { it.userId == userId && it.sessionId == sessionId }
    }
}

/** An LLM whose replies are scripted per call; every request it receives is kept for privacy assertions. */
class ScriptedLlm(private vararg val steps: suspend (List<LlmMessage>) -> LlmResponse) : LlmClient {
    val requests = mutableListOf<List<LlmMessage>>()
    val toolNamesOffered = mutableListOf<List<String>>()

    override suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse {
        requests += messages.toList(); toolNamesOffered += tools.map { it.name }
        val step = steps.getOrNull(requests.size - 1) ?: error("unexpected LLM call #${requests.size}")
        return step(messages)
    }

    /** Everything the model was ever sent, as one string. */
    fun transcript(): String = requests.flatten().joinToString("\n") { "${it.role}: ${it.content} ${it.toolCalls}" }
}

fun answer(text: String) = LlmResponse(LlmMessage(AgentRoles.ASSISTANT, text))
fun callTools(vararg calls: Pair<String, JsonObject>) = LlmResponse(LlmMessage(AgentRoles.ASSISTANT, null,
    calls.mapIndexed { index, (name, args) -> LlmToolCall("call_${name}_${index}_${args.hashCode().toUInt()}", name, args.toString()) }))

/** Parses the JSON tool results of the newest tool round. */
fun List<LlmMessage>.lastToolResults(): List<JsonObject> =
    takeLastWhile { it.role == AgentRoles.TOOL }.map { Json.parseToJsonElement(it.content!!).jsonObject }

fun JsonObject.output(): JsonObject = this["output"]!!.jsonObject
fun JsonObject.str(key: String) = this[key]!!.jsonPrimitive.content

const val SENDER = "0x5555555555555555555555555555555555555555"
const val SEPOLIA = 11_155_111L
val TX_HASH = "0x" + "ab".repeat(32)

/** Passes every intent: each step costs 21000 gas at 1 gwei, balance starts at 100 ETH. */
class FakeSimulation : SimulationPort {
    val intents = mutableListOf<com.ethereumagent.simulator.contract.ExecutionIntent>()
    override suspend fun simulate(intent: com.ethereumagent.simulator.contract.ExecutionIntent): com.ethereumagent.simulator.contract.SimulationReport {
        intents += intent
        val gas = java.math.BigInteger.valueOf(21_000_000_000_000L)
        val before = java.math.BigInteger.TEN.pow(20)
        val spent = intent.steps.fold(java.math.BigInteger.ZERO) { sum, step -> sum + java.math.BigInteger(step.value) + gas }
        return com.ethereumagent.simulator.contract.SimulationReport(
            simulationId = "sim-fake", requestId = intent.requestId, intentHash = "0x" + "00".repeat(32),
            chain = com.ethereumagent.simulator.contract.SimulatedChain(intent.chainId, "100", "1000000000"),
            account = com.ethereumagent.simulator.contract.SimulatedAccount("eoa", intent.account.address),
            outcome = com.ethereumagent.simulator.contract.SimulationOutcome(true),
            steps = intent.steps.mapIndexed { i, _ -> com.ethereumagent.simulator.contract.StepReport(i + 1, status = "success", gasUsed = "21000", estimatedGasCost = gas.toString(), maxGasCost = gas.toString()) },
            gas = com.ethereumagent.simulator.contract.GasSummary((gas * intent.steps.size.toBigInteger()).toString(), (gas * intent.steps.size.toBigInteger()).toString()),
            accountState = com.ethereumagent.simulator.contract.AccountStateReport(com.ethereumagent.simulator.contract.BalanceChange(before.toString(), (before - spent).toString(), spent.negate().toString())),
            notices = emptyList(), checks = com.ethereumagent.simulator.contract.SimulationChecks(true, true), durationMs = 1,
        )
    }
}

/** A connected wallet that approves the review and sends every step, unless told otherwise. */
class FakeWallet(var connected: ConnectedAccount? = ConnectedAccount("eoa", SENDER, SEPOLIA)) : ConnectedAccountPort, TransactionExecutionPort {
    val reviews = mutableListOf<ExecutionPlan>()
    val sent = mutableListOf<ExecutionPlanStep>()
    override suspend fun account(context: com.ethereumagent.tools.contract.ToolCallContext) = connected
    override suspend fun review(plan: ExecutionPlan): Boolean { reviews += plan; return true }
    override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome { sent += step; return StepOutcome.Sent(TX_HASH) }
}

class Harness(
    vararg steps: suspend (List<LlmMessage>) -> LlmResponse,
    config: AgentConfig = AgentConfig(),
    portsCustomizer: (ToolPorts) -> ToolPorts = { it },
    promptInjectionClassifier: PromptInjectionClassifier = PromptInjectionClassifier { 0.0 },
    reviewPromptInjection: suspend (PromptInjectionReview) -> Boolean = { false },
) {
    val firewall = RedactingFirewall()
    val tools = InMemoryToolStore()
    val transactions = InMemoryTransactionStore()
    val simulation = FakeSimulation()
    val wallet = FakeWallet()
    val memory = InMemoryMemoryStore()
    val llm = ScriptedLlm(*steps)
    private var clock = 1_000L
    val registry = AgentTools.create(portsCustomizer(ToolPorts(
        tools, tools, tools, resolutionProviders = listOf(FirewallResolutionProvider { firewall }),
        connectedAccount = wallet, transactions = transactions, simulation = simulation, execution = wallet,
    )))
    val loop = AgentLoop(
        registry, firewall, llm, memory, ReferenceLookup(tools, tools), config,
        clock = ClockPort { clock++ }, wallet = wallet,
        promptInjectionClassifier = promptInjectionClassifier, reviewPromptInjection = reviewPromptInjection,
    )
}

/** Every `resolvedPlaceholder` returned by `resolve` so far, in order. */
fun List<LlmMessage>.resolvedRefs(): List<String> = filter { it.role == AgentRoles.TOOL && it.name == "resolve" }
    .map { Json.parseToJsonElement(it.content!!).jsonObject.output().str("resolvedPlaceholder") }
