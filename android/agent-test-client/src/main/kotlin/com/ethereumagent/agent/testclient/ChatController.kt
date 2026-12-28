package com.ethereumagent.agent.testclient

import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.tools.storage.AgentChatMessageEntity
import com.ethereumagent.tools.storage.AgentContextMessageEntity
import kotlinx.serialization.json.JsonObject
import com.ethereumagent.tools.contract.ToolException
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.ethereumagent.agent.core.AgentEvent
import com.ethereumagent.agent.core.AgentRoles
import com.ethereumagent.agent.core.AgentTurnStatus
import com.ethereumagent.agent.core.ChatMessage
import com.ethereumagent.agent.core.ChatSessionSummary
import com.ethereumagent.agent.core.ContextMessage
import com.ethereumagent.agent.core.PromptInjectionClassifier
import com.ethereumagent.agent.llm.openai.LlmConfig
import com.ethereumagent.agent.testclient.ui.TraceKind
import com.ethereumagent.agent.runtime.AgentRuntime
import com.ethereumagent.agent.runtime.PersistentPlaceholderVault
import com.ethereumagent.firewall.pii.core.NON_REVEALABLE_CATEGORIES
import com.ethereumagent.firewall.injection.onnx.ProtectAiOnnxClassifier
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolOutput
import com.ethereumagent.tools.core.ContractOperation
import com.ethereumagent.tools.core.SwapAllowance
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.StepOutcome
import com.ethereumagent.tools.network.ToolNetworkConfig
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import java.math.BigDecimal
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import com.ethereumagent.wallet.contract.WalletState
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient

private const val TAG = "AGENT_CHAT"
const val SEPOLIA = 11_155_111L

/** This device has one local user; every chat belongs to it. */
const val LOCAL_USER = "local-user"

val CHAIN_NAMES = mapOf(1L to "Ethereum mainnet", SEPOLIA to "Sepolia")

/**
 * Read by the runtime on every call, so edits apply to the next request. Every edit is saved to the
 * app's private preferences, so it survives process restarts (Android often kills the app while the
 * user is in the wallet app). Build-time values from local.properties are only the defaults, and
 * never include API keys: those are entered in Settings and stored encrypted ([SecretPreferences]).
 */
class ChatSettings(context: android.content.Context) {
    private val prefs = context.getSharedPreferences("agent_chat_settings", android.content.Context.MODE_PRIVATE)
    private val secrets = SecretPreferences(context, prefs)

    private fun saved(key: String, default: String) = object : androidx.compose.runtime.MutableState<String> {
        private val state = mutableStateOf(prefs.getString(key, null) ?: default)
        override var value: String
            get() = state.value
            set(v) { state.value = v; prefs.edit().putString(key, v).apply() }
        override fun component1() = value
        override fun component2(): (String) -> Unit = { value = it }
    }

    /** An API key: kept encrypted, never in the plaintext preferences. Empty means not set. */
    private fun secret(key: String) = object : androidx.compose.runtime.MutableState<String> {
        private val state = mutableStateOf(secrets.get(key))
        override var value: String
            get() = state.value
            set(v) { state.value = v; secrets.put(key, v) }
        override fun component1() = value
        override fun component2(): (String) -> Unit = { value = it }
    }

    var llmBaseUrl by saved("llm_base_url", BuildConfig.LLM_BASE_URL)
    var llmModel by saved("llm_model", BuildConfig.LLM_MODEL)
    var llmApiKey by secret("llm_api_key")
    var sepoliaRpc by saved("sepolia_rpc", "https://gateway.tenderly.co/public/sepolia")
    var mainnetRpc by saved("mainnet_rpc", "https://gateway.tenderly.co/public/mainnet")
    var etherscanKey by secret("etherscan_key")
    var coinGeckoKey by secret("coingecko_key")

    /** Model and RPC URLs back to the local.properties values. API keys are kept (remove them one by one). */
    fun reset() { prefs.edit().clear().apply(); llmBaseUrl = BuildConfig.LLM_BASE_URL; llmModel = BuildConfig.LLM_MODEL; sepoliaRpc = "https://gateway.tenderly.co/public/sepolia"; mainnetRpc = "https://gateway.tenderly.co/public/mainnet" }

    fun llm() = LlmConfig(llmBaseUrl.trim().ifEmpty { LlmConfig.DEFAULT_BASE_URL }, llmApiKey.trim(), llmModel.trim())

    fun network() = ToolNetworkConfig.fromSettings(sepoliaRpc, mainnetRpc, etherscanKey, coinGeckoKey)
}

/** An execution waiting for the wallet session to be switched to [chainId]. */
class PendingChainSwitch(val sessionId: String, val chainId: Long, val chatTitle: String, internal val answer: CompletableDeferred<Boolean>) {
    fun cancel() { answer.complete(false) }
}

/** A simulated execution waiting for the user's in-app Confirm / Cancel. */
class PendingReview(
    val plan: ExecutionPlan, val chatTitle: String, internal val answer: CompletableDeferred<Boolean>,
    internal val contractDetails: List<String> = emptyList(),
) {
    fun confirm() { answer.complete(true) }
    fun cancel() { answer.complete(false) }
}

/**
 * UI state for all chats. Turns run in a process-wide scope keyed by chat: several chats can be
 * mid-turn at once, switching chats never cancels a turn, and every result lands in its own chat.
 */
class ChatController(private val app: AgentChatApplication) : AutoCloseable {
    val settings = ChatSettings(app)
    val prefs = AppPrefs(app)
    // Placeholders persist in the encrypted agent database (opened by the runtime below).
    private val firewall: InProcessFirewall = InProcessFirewall(app) { PersistentPlaceholderVault(runtime.tools.database, NON_REVEALABLE_CATEGORIES) }
    private val injectionClassifier = ProtectAiOnnxClassifier(app)
    private val promptInjection = PromptInjectionClassifier(injectionClassifier::score)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    internal val injectionReviews = PromptInjectionReviews()
    /** Reviews from any chat, shown one at a time. */
    val reviews = mutableStateListOf<PendingReview>()
    /** Executions waiting for a network switch, from any chat. */
    val chainSwitches = mutableStateListOf<PendingChainSwitch>()
    /** Live wallet progress per chat. */
    val walletStatus = mutableStateMapOf<String, String>()

    /** Completed when the user presses Stop in a chat; renewed for every turn. */
    private val stops = java.util.concurrent.ConcurrentHashMap<String, CompletableDeferred<Unit>>()
    private val turns = java.util.concurrent.ConcurrentHashMap<String, kotlinx.coroutines.Job>()
    /** Chats whose wallet request is in flight right now. */
    val walletActive = mutableStateMapOf<String, Boolean>()

    private val runtime: AgentRuntime = AgentRuntime.create(
        context = app,
        networkConfig = ToolNetworkConfigProvider { settings.network() },
        llmConfig = { settings.llm() },
        firewall = firewall,
        httpClient = OkHttpClient.Builder().readTimeout(120, TimeUnit.SECONDS).build(),
        wallet = { app.walletConnector() },
        reviewer = ::requestReview,
        walletStepListener = ::onWalletStep,
        chainSwitcher = ::requestChainSwitch,
        openWallet = { app.openWallet() },
        stopSignal = { session -> stops.getOrPut(session) { CompletableDeferred() }.await() },
        promptInjectionClassifier = promptInjection,
        reviewPromptInjection = injectionReviews::request,
    )
    private val compiler = ContractCompiler(app)
    private val contracts = ContractPipeline(app, compiler, runtime.tools.database.contracts()) { session, token ->
        firewall.reveal(RevealRequest(java.util.UUID.randomUUID().toString(), session, token)).value
    }
    private val contractDeployment = ContractDeployment(app, runtime.tools.deployments, contracts)
    internal val contractJobs = mutableStateMapOf<String, ContractJob>()
    /** Every build saved in each chat, oldest first; the chat shows each one under the turn that made it. */
    internal val contractBuilds = mutableStateMapOf<String, List<ContractJob>>()
    internal val standardCatalog get() = contracts.catalog
    internal fun standardQuestions(kind: String, options: JsonObject, useDefaults: Boolean) =
        contracts.standardQuestions(kind, options, useDefaults)
    internal val contractErrors = mutableStateMapOf<String, String>()

    internal fun setCompilerForeground(foreground: Boolean) = compiler.enable(foreground)

    /** Chats made in the Smart contracts tab. They stay in history but open in that tab, not the agent chat. */
    internal val contractSessions = mutableStateListOf<String>()

    private val agent = runtime.loop
    val policySettings get() = runtime.tools.policySettings
    private val historySource = TransactionHistory(runtime.tools.store)

    /** Transfer requests across all chats, newest first (Transactions tab and chat result cards). */
    val history = mutableStateListOf<TransferRequest>()
    var historyLoad by mutableStateOf(HistoryLoad.Loading)
        private set
    /** Wallet progress of the execution running in each chat (plan + per-step outcome; null = waiting for the wallet). */
    val live = mutableStateMapOf<String, LiveExecution>()
    /** One friendly line per chat describing what the agent is doing now. */
    val phase = mutableStateMapOf<String, String>()
    /** Structured, redacted events of the running turn (advanced mode trace). */
    val liveTrace = mutableStateMapOf<String, List<TraceLine>>()

    fun refreshHistory() {
        scope.launch {
            if (history.isEmpty()) historyLoad = HistoryLoad.Loading
            runCatching { withContext(Dispatchers.IO) { historySource.load() } }
                .onSuccess { history.clear(); history.addAll(it); historyLoad = HistoryLoad.Ready }
                .onFailure { Log.w(TAG, "history load failed (${it.javaClass.simpleName})"); historyLoad = HistoryLoad.Failed }
        }
    }

    /** ETH (wei) sent, pending or unconfirmed from the policy scope in the window: the daily-limit usage. */
    suspend fun spent(scope: com.ethereumagent.tools.core.PolicyScope, sinceMs: Long, untilMs: Long): java.math.BigInteger =
        runtime.tools.store.trackedSpend(scope, sinceMs, untilMs).fold(java.math.BigInteger.ZERO) { sum, v -> sum + (v.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO) }

    /** Settles unconfirmed transfers from the chain, then reloads. Returns how many were resolved. */
    suspend fun checkStatus(): Int {
        val resolved = withContext(Dispatchers.IO) {
            try {
                val count = runtime.tools.reconciler.reconcile(LOCAL_USER)
                runtime.tools.swaps.recover(LOCAL_USER)
                count
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Status check failed (${e.javaClass.simpleName})")
                0
            }
        }
        refreshHistory()
        return resolved
    }

    init {
        // Settle transfers left unknown by an earlier run (no wallet answer, or the app was killed).
        // Load the input firewall's model now, so the first message isn't held up by the download.
        scope.launch(Dispatchers.IO) { runCatching { firewall.warmUp() }.onFailure { Log.w(TAG, "firewall warm-up failed (${it.javaClass.simpleName})") } }
        scope.launch(Dispatchers.IO) {
            runCatching { injectionClassifier.warmUp() }
                .onFailure { Log.w(TAG, "Prompt injection model unavailable (${it.javaClass.simpleName})") }
        }
        scope.launch(Dispatchers.IO) {
            runCatching { runtime.tools.reconciler.reconcile(LOCAL_USER) }
                .onSuccess { if (it > 0) Log.i(TAG, "reconciled $it transfer(s) from the chain") }
                .onFailure { Log.w(TAG, "startup reconciliation failed (${it.javaClass.simpleName})") }
            recoverSwaps()
        }
    }

    /** One recovery at a time: wallet events arrive in bursts (e.g. two chainChanged on returning from the wallet). */
    private val recovering = java.util.concurrent.atomic.AtomicBoolean(false)

    suspend fun recoverSwaps() {
        if (!recovering.compareAndSet(false, true)) return
        try {
            withContext(Dispatchers.IO) {
                try { runtime.tools.swaps.recover(LOCAL_USER) }
                catch (e: CancellationException) { throw e }
                catch (e: Exception) { Log.w(TAG, "Swap recovery failed (${e.javaClass.simpleName})") }
            }
        } finally { recovering.set(false) }
        refreshHistory()
    }

    suspend fun swapAllowances(): List<SwapAllowance> = withContext(Dispatchers.IO) {
        runtime.tools.swaps.allowances(ToolCallContext(LOCAL_USER, sessionId))
    }

    suspend fun revokeSwapAllowance(token: String): Boolean {
        val result = withContext(Dispatchers.IO) { runtime.tools.swaps.revoke(ToolCallContext(LOCAL_USER, sessionId), token) }
        refreshHistory()
        return (result as? ToolOutput.Json)?.value?.jsonObject?.get("success")?.jsonPrimitive?.booleanOrNull == true
    }

    suspend fun reviewSavedSwap(request: TransferRequest) {
        val ticket = request.ticketId ?: return
        if (busy[request.sessionId] == true) return
        withContext(Dispatchers.IO) {
            runtime.tools.swaps.execute(ToolCallContext(LOCAL_USER, request.sessionId, turnId = request.promptId), ticket)
        }
        refreshHistory()
    }

    private var currentSession by mutableStateOf(prefs.lastSessionId ?: agent.newSessionId())
    var sessionId: String
        get() = currentSession
        private set(value) { currentSession = value; prefs.lastSessionId = value }
    var input by mutableStateOf("")
    val messages = mutableStateListOf<ChatMessage>()
    val sessions = mutableStateListOf<ChatSessionSummary>()
    /** Chats with a turn in progress. */
    val busy = mutableStateMapOf<String, Boolean>()
    /** Live, redacted progress lines per chat. */
    val progress = mutableStateMapOf<String, List<String>>()
    /** Redacted LLM context per promptId, loaded on demand. */
    val traces = mutableStateMapOf<String, List<ContextMessage>>()

    val currentBusy get() = busy[sessionId] == true

    /**
     * The message the user just sent, per chat, until the agent stores it: the agent writes it only
     * after the on-device firewall check, so a reload in between would otherwise drop it from view.
     */
    private val pendingUserMessages = java.util.concurrent.ConcurrentHashMap<String, ChatMessage>()

    suspend fun refresh() {
        val session = sessionId
        val (history, all) = withContext(Dispatchers.IO) { agent.history(LOCAL_USER, session) to agent.sessions(LOCAL_USER) }
        if (session == sessionId) {
            val pending = pendingUserMessages[session]?.takeIf { sent ->
                history.none { it.role == AgentRoles.USER && it.content == sent.content && it.createdAtMs >= sent.createdAtMs - 1_000 }
            }
            messages.clear(); messages.addAll(history); pending?.let { messages.add(it) }
        }
        sessions.clear(); sessions.addAll(all)
        val contractChats = withContext(Dispatchers.IO) { contracts.sessions(LOCAL_USER) }
        contractSessions.clear(); contractSessions.addAll(contractChats)
    }

    fun send() {
        val session = sessionId
        val text = input.trim()
        if (text.isEmpty() || busy[session] == true) return
        if (PASTED_SOLIDITY.containsMatchIn(text)) {
            input = ""
            contractErrors[session] = "Pasted Solidity analysis and deployment are unavailable. Describe the contract to generate."
            return
        }
        contractErrors.remove(session)
        if (sessionId in contractSessions) return // Contract chats build from the Standard form only.
        input = ""; busy[session] = true; progress[session] = emptyList(); walletStatus.remove(session)
        liveTrace[session] = emptyList(); phase[session] = "Checking your message on-device…"; live.remove(session)
        stops[session] = CompletableDeferred()
        // Shown at once (id -1 = not stored yet); replaced by the stored row on the next reload.
        val shown = ChatMessage(-1, LOCAL_USER, session, "pending", AgentRoles.USER, text, null, null, System.currentTimeMillis())
        pendingUserMessages[session] = shown
        messages.add(shown)
        turns[session] = scope.launch {
            try {
                refresh()
                val result = withContext(Dispatchers.IO) {
                    agent.send(LOCAL_USER, session, text) { event ->
                        val line = describe(event)
                        scope.launch {
                            progress[session] = progress[session].orEmpty() + line
                            liveTrace[session] = liveTrace[session].orEmpty() + traceLine(event)
                            phaseOf(event)?.let { phase[session] = it }
                        }
                    }
                }
                Log.i(TAG, "turn ${result.promptId} ${result.status}")
            } catch (error: CancellationException) {
                throw error
            } catch (error: Throwable) {
                Log.e(TAG, "turn failed (${error.javaClass.simpleName})")
                progress[session] = progress[session].orEmpty() + "error: ${error.javaClass.simpleName}"
            } finally {
                busy.remove(session); walletStatus.remove(session); walletActive.remove(session); turns.remove(session)
                pendingUserMessages.remove(session)
                phase.remove(session); live.remove(session)
                withContext(NonCancellable) { refresh(); refreshHistory() }
            }
        }
    }

    /**
     * Stops the chat's running turn. While a wallet request is in flight the turn is allowed to
     * finish: the remaining transfers are not asked, the in-flight one is recorded as unconfirmed,
     * and the model still reports what happened. Otherwise the turn is cancelled outright.
     */
    fun stop(session: String = sessionId) {
        stops[session]?.complete(Unit)
        if (injectionReviews.cancel(session)) return
        reviews.filter { it.plan.sessionId == session }.forEach { it.cancel() }
        chainSwitches.filter { it.sessionId == session }.forEach { it.cancel() }
        if (walletActive[session] != true) turns[session]?.cancel()
        walletStatus[session] = "Stopping…"
    }

    internal suspend fun refreshContract(session: String = sessionId) {
        val builds = withContext(Dispatchers.IO) { contracts.jobs(LOCAL_USER, session) }
        contractBuilds[session] = builds
        val latest = builds.lastOrNull()
        if (latest == null) contractJobs.remove(session) else contractJobs[session] = latest
    }

    internal fun startStandard(kind: String, options: JsonObject, useDefaults: Boolean = false) {
        val session = sessionId
        if (busy[session] == true) return
        contractTurn(session, "Generate ${standardCatalog.obj(kind)?.text("label").orEmpty()} contract") { turn, trace ->
            contracts.start(LOCAL_USER, session, buildJsonObject {
                put("kind", kind); put("options", options); put("useDefaults", useDefaults); put("turnId", turn)
                options["name"]?.let { put("name", it) }
            }, trace)
        }
    }

    internal fun resumeContract(id: String) {
        val session = sessionId
        if (busy[session] == true) return
        contractTurn(session, null) { _, trace -> contracts.resume(LOCAL_USER, session, id, trace) }
    }

    internal suspend fun contractFactoryStatus(chain: Long): String =
        withContext(Dispatchers.IO) { contractDeployment.factoryStatus(chain) }

    internal fun setupContractFactory(job: ContractJob, chain: Long) {
        val session = sessionId
        if (busy[session] == true || contractBuilds[session].orEmpty().none { it.id == job.id } || job.status != "compiled") return
        stops[session] = CompletableDeferred()
        contractTurn(session, "Set up CREATE2 factory on ${chainName(chain)}") { turn, _ ->
            contractDeployment.setupFactory(ToolCallContext(LOCAL_USER, session, turnId = turn), job, chain)
        }
    }

    internal fun reviewContract(job: ContractJob, chain: Long, values: Map<Int, String>) {
        val session = sessionId
        if (busy[session] == true || contractBuilds[session].orEmpty().none { it.id == job.id }) return
        stops[session] = CompletableDeferred()
        contractTurn(session, "Review ${job.name} deployment") { turn, _ ->
            val resolved = values.mapValues { (_, raw) ->
                val token = contractPlaceholder(raw.trim())
                if (token == null) raw
                else firewall.reveal(RevealRequest(turn, session, token)).value
                    ?: throw ContractUnavailable("A deployment placeholder is unavailable. Enter the value locally.")
            }
            contractDeployment.review(ToolCallContext(LOCAL_USER, session, turnId = turn), job, chain, resolved)
        }
    }

    private fun contractTurn(session: String, description: String?, action: suspend (String, ContractTrace) -> ContractJob) {
        val turn = java.util.UUID.randomUUID().toString()
        val dao = runtime.tools.database.agent()
        var sequence = Int.MIN_VALUE
        suspend fun appendMessage(role: String, content: String, status: AgentTurnStatus? = null) {
            dao.insertChat(AgentChatMessageEntity(
                userId = LOCAL_USER, sessionId = session, promptId = turn, role = role,
                content = content, redactedContent = null, status = status?.wire,
                createdAtMs = System.currentTimeMillis(),
            ))
        }

        val trace = ContractTrace { event ->
            val line = event.line()
            // Local diagnostics use negative sequence numbers and stay out of model context.
            dao.insertContext(listOf(AgentContextMessageEntity(
                userId = LOCAL_USER, sessionId = session, promptId = turn, seq = sequence++,
                role = CONTRACT_TRACE_ROLE, content = event.encode(), toolCallsJson = null,
                toolCallId = null, toolName = event.stage.label, createdAtMs = event.timeMs,
            )))
            val log = "[$session] ${line.title} ${line.detail}"
            withContext(Dispatchers.Main.immediate) {
                progress[session] = progress[session].orEmpty() + log
                liveTrace[session] = liveTrace[session].orEmpty() + line
                if (event.status == ContractTraceStatus.STARTED) event.stage.phase?.let { phase[session] = it }
            }
        }

        busy[session] = true
        phase[session] = "Building contract…"
        liveTrace[session] = emptyList()
        progress[session] = emptyList()
        contractErrors.remove(session)
        turns[session] = scope.launch {
            try {
                val result = withContext(Dispatchers.IO) {
                    if (description != null) appendMessage(AgentRoles.USER, description)
                    val built = action(turn, trace)
                    val failed = built.status == "needs_fix" || built.status == "interrupted"
                    trace.note(ContractStage.FINISH, built.status, failed)
                    appendMessage(
                        AgentRoles.ASSISTANT,
                        built.message ?: if (built.status == "compiled") "Compiled ${built.name}." else "Build ${built.status}.",
                    )
                    built
                }
                contractJobs[session] = result
            } catch (error: CancellationException) {
                withContext(NonCancellable + Dispatchers.IO) {
                    trace.record(ContractTraceEvent(ContractStage.FINISH, ContractTraceStatus.CANCELLED))
                    appendMessage(AgentRoles.ASSISTANT, "Contract operation stopped.", AgentTurnStatus.CANCELLED)
                }
                throw error
            } catch (error: Exception) {
                val message = when (error) {
                    is ContractUnavailable, is ToolException -> error.message.orEmpty()
                    is IllegalArgumentException -> "Check the contract values and try again."
                    else -> "The contract operation could not complete."
                }
                withContext(Dispatchers.IO) {
                    trace.record(ContractTraceEvent(ContractStage.FINISH, ContractTraceStatus.FAILED))
                    appendMessage(AgentRoles.ASSISTANT, message, AgentTurnStatus.FAILED)
                }
            } finally {
                busy.remove(session)
                phase.remove(session)
                walletActive.remove(session)
                walletStatus.remove(session)
                turns.remove(session)
                withContext(NonCancellable) { refresh(); refreshContract(session); refreshHistory() }
            }
        }
    }

    suspend fun toggleTrace(promptId: String) {
        if (traces.remove(promptId) != null) return
        val session = sessionId
        val rows = withContext(Dispatchers.IO) { agent.executionTrace(LOCAL_USER, session, promptId) }
        if (session == sessionId) traces[promptId] = rows
    }

    suspend fun newChat() { sessionId = agent.newSessionId(); traces.clear(); refresh() }
    suspend fun openChat(id: String) { sessionId = id; traces.clear(); refresh() }

    /**
     * Deletes a chat's messages and context (transfer records stay: Activity still lists them).
     * Refused while that chat has a turn in progress; returns false then.
     */
    suspend fun deleteChat(id: String): Boolean {
        if (busy[id] == true) return false
        withContext(Dispatchers.IO) { agent.deleteSession(LOCAL_USER, id) }
        progress.remove(id); liveTrace.remove(id)
        if (id == sessionId) newChat() else refresh()
        return true
    }

    fun title(session: String): String =
        sessions.firstOrNull { it.sessionId == session }?.title?.take(40) ?: "chat ${session.removePrefix("chat-").take(8)}"

    /** Called by execute_txn (on its chat's turn); suspends that turn until the user answers. */
    private suspend fun requestReview(plan: ExecutionPlan): Boolean {
        val artifact = plan.steps.firstOrNull()?.deployment?.artifactId
        val details = if (artifact == null) emptyList() else withContext(Dispatchers.IO) {
            val job = contracts.latest(LOCAL_USER, plan.sessionId)?.takeIf { it.id == artifact }
                ?: throw ContractUnavailable("The deployment artifact is unavailable.")
            buildList {
                job.findings.forEach { finding ->
                    add("${finding.text("severity")?.uppercase()} · ${finding.text("title")} · line ${finding.text("line")}")
                }
                job.data.items("behaviorTests").filterIsInstance<JsonObject>().forEach { test ->
                    add("${if (test.text("passed") == "true") "Passed" else "Failed"} · ${test.text("label")}")
                }
                job.data.items("untested").forEach { add("Untested · ${it.jsonPrimitive.content}") }
            }
        }
        val review = PendingReview(plan, title(plan.sessionId), CompletableDeferred(), details)
        withContext(Dispatchers.Main) { reviews.add(review); phase[plan.sessionId] = "Waiting for your review…" }
        try {
            return review.answer.await()
        } finally {
            withContext(NonCancellable + Dispatchers.Main) { reviews.remove(review) }
        }
    }

    /**
     * Shows the switch prompt and waits until the wallet session reports [chainId] (the user switches
     * through AppKit's network chooser), or until they cancel / two minutes pass.
     */
    private suspend fun requestChainSwitch(session: String, chainId: Long): Boolean {
        val connector = app.walletConnector() ?: return false
        val pending = PendingChainSwitch(session, chainId, title(session), CompletableDeferred())
        withContext(Dispatchers.Main) { chainSwitches.add(pending) }
        return try {
            withTimeoutOrNull(120_000) {
                coroutineScope {
                    val watcher = launch {
                        connector.state.first { state ->
                            val account = when (state) {
                                is WalletState.Connected -> state.account
                                is WalletState.AwaitingWallet -> state.account
                                is WalletState.Failed -> state.account
                                else -> null
                            }
                            account?.chainId == chainId
                        }
                        pending.answer.complete(true)
                    }
                    pending.answer.await().also { watcher.cancel() }
                }
            } ?: false
        } finally {
            withContext(NonCancellable + Dispatchers.Main) { chainSwitches.remove(pending) }
        }
    }

    private fun onWalletStep(plan: ExecutionPlan, step: ExecutionPlanStep, outcome: StepOutcome?) {
        val label = when (step.contract?.operation) {
            ContractOperation.SWAP -> "Swap"
            ContractOperation.APPROVAL -> "Token approval"
            ContractOperation.REVOCATION -> "Revocation"
            null -> "Transfer ${step.stepIndex}/${plan.steps.size}"
        }
        val text = "$label · " + when (outcome) {
            null -> "approve it in your wallet… (the wallet app was opened; tap Stop to give up)"
            is StepOutcome.Sent -> "sent"
            StepOutcome.Rejected -> "rejected in the wallet"
            is StepOutcome.Failed -> "not sent (${outcome.code})"
            StepOutcome.Cancelled -> "not asked (stopped)"
            is StepOutcome.Unconfirmed -> "no answer from the wallet (${outcome.code}); it may still have been sent — check your wallet"
            is StepOutcome.TicketInvalid -> reasonText(outcome.code)
        }
        scope.launch {
            walletStatus[plan.sessionId] = text; walletActive[plan.sessionId] = outcome == null
            val current = live[plan.sessionId]?.takeIf { it.plan.ticketId == plan.ticketId } ?: LiveExecution(plan, emptyMap())
            live[plan.sessionId] = current.copy(outcomes = current.outcomes + (step.stepIndex to outcome), started = current.started + step.stepIndex)
            phase[plan.sessionId] = "Waiting for your wallet — transfer ${plan.steps.indexOfFirst { it.stepIndex == step.stepIndex } + 1} of ${plan.steps.size}"
            liveTrace[plan.sessionId] = liveTrace[plan.sessionId].orEmpty() + TraceLine(
                TraceKind.Wallet, "wallet.send · step ${step.stepIndex}", when (outcome) {
                    null -> "asked the wallet"; is StepOutcome.Sent -> "sent · tx hash recorded"; StepOutcome.Rejected -> "rejected · USER_REJECTED"
                    is StepOutcome.Failed -> "failed · ${outcome.code}"; StepOutcome.Cancelled -> "not asked · stopped"
                    is StepOutcome.Unconfirmed -> "no answer · ${outcome.code}"; is StepOutcome.TicketInvalid -> "not sent · ${outcome.code}"
                }, System.currentTimeMillis(),
            )
            if (outcome != null) refreshHistory()
        }
    }

    private fun phaseOf(event: AgentEvent): String? = when (event) {
        is AgentEvent.FirewallChecked -> "Checking your message on-device…"
        is AgentEvent.PromptInjectionChecked -> null
        is AgentEvent.ModelCall -> if (event.iteration <= 1) "Thinking…" else "Thinking… (model call ${event.iteration})"
        is AgentEvent.ToolStarted -> when (event.name) {
            "build_txn" -> "Preparing the transfer…"
            "simulate_txn" -> "Simulating on a fresh fork…"
            "swap_tokens" -> "Quoting and simulating your swap…"
            "continue_swap" -> "Checking the confirmed token allowance…"
            "execute_txn" -> "Preparing your review…"
            "execution_status" -> "Checking transfer status…"
            "wallet_status" -> "Checking your wallet…"
            "resolve" -> "Resolving the address…"
            "read_chain" -> "Reading the chain…"
            "fiat_fetch" -> "Fetching prices…"
            "get_abi", "get_sol_code" -> "Looking up the contract…"
            else -> "Working…"
        }
        is AgentEvent.ToolFinished -> null
        is AgentEvent.Finished -> null
    }

    private fun traceLine(event: AgentEvent): TraceLine {
        val now = System.currentTimeMillis()
        return when (event) {
            is AgentEvent.FirewallChecked -> TraceLine(TraceKind.Firewall, AgentRoles.FIREWALL_REDACTION, event.traceDetail, now)
            is AgentEvent.PromptInjectionChecked -> TraceLine(TraceKind.Firewall, AgentRoles.FIREWALL_INJECTION, event.verdict.name, now)
            is AgentEvent.ModelCall -> TraceLine(TraceKind.Model, "model.call #${event.iteration}", settings.llmModel, now)
            is AgentEvent.ToolStarted -> TraceLine(TraceKind.Tool, "${event.name} …", event.arguments.take(400), now)
            is AgentEvent.ToolFinished -> TraceLine(if (event.ok) TraceKind.Tool else TraceKind.Error, "${event.name} ${if (event.ok) "✓" else "✕"}", event.result.take(400), now)
            is AgentEvent.Finished -> TraceLine(TraceKind.Model, "turn finished", event.status.wire, now)
        }
    }

    private fun describe(event: AgentEvent): String = when (event) {
        is AgentEvent.FirewallChecked -> if (event.redactedText == null) "firewall: unavailable (blocked)" else "firewall: ${event.entityCount} value(s) redacted → ${event.redactedText}"
        is AgentEvent.PromptInjectionChecked -> "prompt injection check: ${event.verdict.name}"
        is AgentEvent.ModelCall -> "model: call #${event.iteration}"
        is AgentEvent.ToolStarted -> "tool → ${event.name} ${event.arguments.take(160)}"
        is AgentEvent.ToolFinished -> "tool ← ${event.name} ${if (event.ok) "ok" else "error"} ${event.result.take(200)}"
        is AgentEvent.Finished -> "done: ${event.status.wire}"
    }

    override fun close() {
        injectionReviews.cancelAll()
        reviews.forEach { it.cancel() }
        chainSwitches.forEach { it.cancel() }
        runCatching { firewall.close() }
        scope.launch(Dispatchers.IO) { injectionClassifier.close() }
        runtime.close()
    }
}

enum class HistoryLoad { Loading, Ready, Failed }

/** The execution running in a chat: the reviewed plan and each step's wallet outcome so far. */
data class LiveExecution(val plan: ExecutionPlan, val outcomes: Map<Int, StepOutcome?>, val started: Set<Int> = emptySet())

/** One redacted trace event (advanced mode). */
data class TraceLine(val kind: TraceKind, val title: String, val detail: String, val timeMs: Long)

/** Wei (decimal string) as ETH for display. */
fun weiToEth(wei: String): String = runCatching { BigDecimal(wei).movePointLeft(18).stripTrailingZeros().toPlainString() }.getOrDefault(wei)

private val PASTED_SOLIDITY = Regex("""(?im)^\s*(?:pragma\s+solidity\b|(?:abstract\s+)?(?:contract|interface|library)\s+\w+[^\n]*\{|```solidity\b)""")
