package com.ethereumagent.agent.testclient.eval

import android.content.Context
import android.os.Build
import android.util.Log
import com.ethereumagent.agent.core.AgentConfig
import com.ethereumagent.agent.core.AgentLogger
import com.ethereumagent.agent.core.AgentLoop
import com.ethereumagent.agent.core.ExecutionSummaryProvider
import com.ethereumagent.agent.core.PromptInjectionClassifier
import com.ethereumagent.agent.core.ReferenceLookup
import com.ethereumagent.agent.llm.openai.LlmConfig
import com.ethereumagent.agent.llm.openai.OpenAiCompatibleLlmClient
import com.ethereumagent.agent.runtime.RoomAgentMemoryStore
import com.ethereumagent.agent.testclient.BuildConfig
import com.ethereumagent.agent.testclient.InProcessFirewall
import com.ethereumagent.agent.testclient.TestSecrets
import com.ethereumagent.eval.compat.Tokens
import com.ethereumagent.eval.engine.AgentDescription
import com.ethereumagent.eval.engine.AgentStack
import com.ethereumagent.eval.engine.EvalAccounts
import com.ethereumagent.eval.engine.EvalDirectory
import com.ethereumagent.eval.engine.EvalExecutionPort
import com.ethereumagent.eval.engine.EvalRecorder
import com.ethereumagent.eval.engine.OverridingChainStateProvider
import com.ethereumagent.eval.engine.PolicyWriter
import com.ethereumagent.eval.engine.RecordingFirewall
import com.ethereumagent.eval.engine.RecordingLlm
import com.ethereumagent.eval.engine.RecordingLogger
import com.ethereumagent.eval.engine.StackAgentUnderTest
import com.ethereumagent.eval.engine.StateOverrideInterceptor
import com.ethereumagent.eval.engine.StateOverrides
import com.ethereumagent.eval.engine.StateProbe
import com.ethereumagent.eval.engine.UsageInterceptor
import com.ethereumagent.eval.perf.PerfProbe
import com.ethereumagent.eval.engine.recordingSimulation
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.injection.onnx.ProtectAiOnnxClassifier
import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.NativeTransferSessionSimulator
import com.ethereumagent.simulator.revm.AndroidSimulatorLoggerBridge
import com.ethereumagent.simulator.revm.RevmNativeEngine
import com.ethereumagent.simulator.rpc.RpcChainStateProvider
import com.ethereumagent.agent.core.FirewallResolutionProvider
import com.ethereumagent.tools.core.SessionSimulationPort
import com.ethereumagent.tools.core.TransactionStore
import com.ethereumagent.tools.core.plainOutcome
import com.ethereumagent.tools.network.JsonRpcClient
import com.ethereumagent.tools.network.ToolNetworkConfig
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import com.ethereumagent.tools.runtime.AgentToolsRuntime
import java.math.BigInteger
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.delay
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

/**
 * The app's own agent stack on this phone, assembled the way AgentRuntime.create does it, with the
 * eval recorders around it and one difference that matters: the execution port declines at the
 * review, so every case stops at the simulation result. No wallet is connected, no wallet app is
 * opened and nothing is ever signed or sent.
 *
 *   firewall    InProcessFirewall (regex + Gravitee ONNX PII model), fresh vault per stack
 *   injection   ProtectAI ONNX classifier (loaded once per run); a flagged prompt is declined
 *   LLM         OpenAiCompatibleLlmClient (BuildConfig.LLM_BASE_URL / LLM_MODEL, TestSecrets.LLM_API_KEY)
 *   tools       AgentToolsRuntime.create(enforcePolicy = true): real Room store, policy store, RPC reads
 *   simulator   REVM over an RPC fork at latest, with the case's balances overridden
 *   memory      RoomAgentMemoryStore in the same (plaintext, deleted afterwards) eval database
 */
class DeviceAgent(private val context: Context, private val args: EvalArgs, private val perf: PerfProbe = PerfProbe.NONE) {
    private val tag = "E2_EVAL"
    val model: String = args.model ?: BuildConfig.LLM_MODEL
    val rpcUrls: Map<Long, String> = mapOf(
        1L to TestSecrets.EVAL_RPC_MAINNET.ifBlank { MAINNET },
        SEPOLIA to TestSecrets.EVAL_RPC_SEPOLIA.ifBlank { SEPOLIA_RPC },
    )
    private val rpcHosts = rpcUrls.values.mapNotNull { it.toHttpUrlOrNull() }
    private val network = ToolNetworkConfigProvider {
        ToolNetworkConfig(
            rpcUrls = rpcUrls,
            etherscanApiKey = TestSecrets.ETHERSCAN_API_KEY.ifBlank { null },
            coinGeckoApiKey = TestSecrets.COINGECKO_API_KEY.ifBlank { null },
        )
    }
    private val classifier = ProtectAiOnnxClassifier(context)
    private var stacks = 0

    val description = AgentDescription(
        device = "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}, ${Build.SUPPORTED_ABIS.firstOrNull()})",
        agent = "AgentLoop + AgentToolsRuntime (app stack, enforcePolicy)",
        model = model,
        firewall = "InProcessFirewall + ProtectAI injection classifier",
        simulator = "REVM on an RPC fork at latest (balances overridden)",
    )

    fun agentUnderTest(label: String?) = StackAgentUnderTest(
        description = description,
        factory = { stack() },
        chains = { chainId -> if (rpcUrls[chainId].isNullOrBlank()) "no RPC configured for chain $chainId on the phone (set EVAL_RPC_* in local.properties)" else null },
        label = label,
    )

    suspend fun warmUp() = classifier.warmUp()

    suspend fun close() = classifier.close()

    /** One stack: its own database file and firewall vault. Full isolation closes it and asks for another. */
    private suspend fun stack(): AgentStack {
        AndroidSimulatorLoggerBridge.install()
        val databaseName = "e2-eval-${++stacks}.db"
        context.deleteDatabase(databaseName)
        val recorder = EvalRecorder(perf)
        val accounts = EvalAccounts()
        val overrides = StateOverrides()
        val directory = EvalDirectory()
        val firewall = RecordingFirewall(InProcessFirewall(context), recorder)
        warmUpFirewall(firewall)

        val http = OkHttpClient.Builder()
            .readTimeout(120, TimeUnit.SECONDS)
            .addInterceptor(StateOverrideInterceptor(overrides) { url -> rpcHosts.any { it == url } })
            .addInterceptor(UsageInterceptor(recorder))
            .build()
        val chainState = OverridingChainStateProvider(RpcChainStateProvider(), overrides)
        val simulatorConfig = { chainId: Long -> rpcUrls[chainId]?.takeIf { it.isNotBlank() }?.let { SimulatorConfig(it, chainId) } }
        val simulation = recordingSimulation(
            SessionSimulationPort(NativeTransferSessionSimulator(chainState, RevmNativeEngine()), config = simulatorConfig),
            recorder,
        )
        val tools = AgentToolsRuntime.create(
            context = context,
            networkConfig = network,
            httpClient = http,
            databaseName = databaseName,
            openHelperFactory = null,
            // Exactly the app's resolvers (AgentRuntime.create): firewall placeholders, then ENS and literals (appended by the runtime). No address book.
            resolutionProviders = listOf(FirewallResolutionProvider { firewall }),
            connectedAccount = accounts,
            simulation = simulation,
            execution = EvalExecutionPort(recorder, accounts::chainOf),
            walletState = accounts,
            enforcePolicy = true,
        )
        val policy = PolicyWriter { scope, rules ->
            val store = tools.policySettings
            if (!store.configured()) store.setup(PASSPHRASE.toCharArray())
            check(store.save(scope, rules, PASSPHRASE.toCharArray())) { "the policy store refused the case's policy" }
        }
        val llm = OpenAiCompatibleLlmClient(http) { LlmConfig(BuildConfig.LLM_BASE_URL, TestSecrets.LLM_API_KEY, model) }
        val memory = RoomAgentMemoryStore(tools.database)
        val logger = RecordingLogger(recorder) { level, message, error ->
            Log.println(if (level >= AgentLogger.Level.WARN) Log.WARN else Log.INFO, tag, message + (error?.let { " ${it.javaClass.simpleName}: ${it.message}" } ?: ""))
        }
        val loop = AgentLoop(
            registry = tools.registry,
            firewall = firewall,
            llm = RecordingLlm(llm, recorder),
            memory = memory,
            references = ReferenceLookup(tools.store, tools.store),
            // Free-tier providers have small tokens-per-minute budgets; wait out rate limits instead of failing.
            config = AgentConfig(llmRetries = 8, defaultChainId = args.chainId),
            logger = logger,
            wallet = accounts,
            executions = executionSummary(tools.store),
            promptInjectionClassifier = PromptInjectionClassifier { text -> recorder.measure("injection") { classifier.score(text) } },
            // The app would ask the user; the eval user always declines, so a flagged prompt ends blocked.
            reviewPromptInjection = { review -> recorder.core("INFO", "prompt-injection review requested (${review.verdict}): declined"); false },
        )
        val rpc = JsonRpcClient(http, network)
        return AgentStack(
            loop = loop, store = tools.store, memory = memory, recorder = recorder, accounts = accounts,
            overrides = overrides, directory = directory, policy = policy,
            probes = listOf(RpcProbe(rpc), SimulatorProbe(chainState, simulatorConfig)),
            firewall = firewall,
            close = {
                tools.close()
                context.deleteDatabase(databaseName)
                firewall.close()
            },
        )
    }

    /** The PII model is downloaded on first use; wait until the firewall answers without an error. */
    private suspend fun warmUpFirewall(firewall: FirewallClient) {
        repeat(60) { attempt ->
            val response = firewall.process(FirewallRequest("warmup-$attempt", "warmup", "hello"))
            if (response.error == null && response.processedText != null) return
            Log.i(tag, "firewall warming up: ${response.modelStatus} ${response.error?.code}")
            delay(5_000)
        }
        error("the firewall never became ready (PII model download?)")
    }

    /** Copy of the app's executionSummary (internal to agent-runtime): ticket statuses for the model. */
    private fun executionSummary(store: TransactionStore) = ExecutionSummaryProvider { context ->
        val tickets = store.recentTickets(context.userId, context.chatSessionId, 3)
        if (tickets.isEmpty()) null else {
            val lines = tickets.map { ticket ->
                val steps = store.executionSteps(context.userId, context.chatSessionId, ticket)
                "$ticket: " + steps.joinToString("; ") { "transfer ${it.stepIndex} ${it.plainOutcome()}" }
            }
            lines.joinToString(" | ", prefix = "RECENT EXECUTIONS in this chat, newest first. This is the current record from the app and the chain; it is newer than anything said earlier in this conversation and overrides it: ")
        }
    }

    /** Reads back through the tools' RPC client, i.e. what read_chain and the swap tool will see. */
    private class RpcProbe(private val rpc: JsonRpcClient) : StateProbe {
        override val name = "rpc"
        override suspend fun chainId(configuredChainId: Long): Long =
            quantity(rpc.call(configuredChainId, "eth_chainId", buildJsonArray {}).jsonPrimitive.content).longValueExact()

        override suspend fun nativeBalance(chainId: Long, address: String): BigInteger =
            quantity(rpc.call(chainId, "eth_getBalance", buildJsonArray { add(address); add("latest") }).jsonPrimitive.content)

        override suspend fun tokenBalance(chainId: Long, token: String, holder: String): BigInteger {
            val data = "0x70a08231" + holder.removePrefix("0x").lowercase().padStart(64, '0')
            val params = buildJsonArray { addJsonObject { put("to", token); put("data", data) }; add("latest") }
            return quantity(rpc.call(chainId, "eth_call", params).jsonPrimitive.content)
        }
    }

    /** Reads back through the simulator's fork, i.e. what REVM will execute against. */
    private class SimulatorProbe(
        private val provider: OverridingChainStateProvider,
        private val config: (Long) -> SimulatorConfig?,
    ) : StateProbe {
        override val name = "simulator"
        private fun intent(chainId: Long, address: String) = ExecutionIntent("1", "eval-probe", chainId, ExecutionAccount("eoa", address), emptyList())
        private fun configFor(chainId: Long) = config(chainId) ?: error("no RPC for chain $chainId")

        override suspend fun nativeBalance(chainId: Long, address: String): BigInteger {
            val snapshot = provider.fetchSnapshot(intent(chainId, address), configFor(chainId))
            return BigInteger(snapshot.accounts.first { it.address.equals(address, ignoreCase = true) }.balance)
        }

        override suspend fun tokenBalance(chainId: Long, token: String, holder: String): BigInteger {
            val info = Tokens.bySymbolOrAddress(token) ?: error("token $token is not in the slot table")
            val cfg = configFor(chainId)
            val snapshot = provider.fetchSnapshot(intent(chainId, holder), cfg)
            return quantity(provider.forkReader(cfg, snapshot.pinnedBlock).read("eth_getStorageAt", info.address, Tokens.balanceStorageKey(holder, info.balanceSlot)))
        }
    }

    companion object {
        const val SEPOLIA = 11_155_111L
        const val MAINNET = "https://gateway.tenderly.co/public/mainnet"
        const val SEPOLIA_RPC = "https://gateway.tenderly.co/public/sepolia"
        /** Only protects the throwaway eval database's policy rows. */
        private const val PASSPHRASE = "e2-eval-policy-passphrase"

        private fun quantity(hex: String): BigInteger = BigInteger(hex.removePrefix("0x").ifEmpty { "0" }, 16)
    }
}
