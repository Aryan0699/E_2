package com.ethereumagent.agent.runtime

import android.content.Context
import android.util.Log
import androidx.sqlite.db.SupportSQLiteOpenHelper
import com.ethereumagent.agent.core.*
import com.ethereumagent.agent.llm.openai.LlmConfig
import com.ethereumagent.agent.llm.openai.OpenAiCompatibleLlmClient
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.plainOutcome
import com.ethereumagent.tools.core.StepOutcome
import com.ethereumagent.tools.core.SimulationPort
import com.ethereumagent.wallet.contract.WalletConnector
import com.ethereumagent.tools.core.ResolutionProvider
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import com.ethereumagent.tools.runtime.AgentToolsRuntime
import com.ethereumagent.tools.storage.DatabaseEncryption
import java.io.Closeable
import okhttp3.OkHttpClient

/**
 * Composition root of the on-device agent: input firewall + OpenAI-compatible LLM + the tool
 * registry, with agent memory in the same `agent-tools.db` as the tools.
 */
class AgentRuntime private constructor(
    val loop: AgentLoop,
    val tools: AgentToolsRuntime,
    val llm: LlmClient,
) : Closeable {
    /** Closes the database. The firewall client belongs to the caller. */
    override fun close() = tools.close()

    companion object {
        fun create(
            context: Context,
            networkConfig: ToolNetworkConfigProvider,
            llmConfig: () -> LlmConfig,
            firewall: FirewallClient,
            httpClient: OkHttpClient = OkHttpClient(),
            agentConfig: AgentConfig = AgentConfig(),
            databaseName: String = "agent-tools.db",
            /** SQLCipher by default (key wrapped by the Android Keystore); null means a plaintext file, for tests only. */
            openHelperFactory: SupportSQLiteOpenHelper.Factory? = DatabaseEncryption.openHelperFactory(context, databaseName),
            extraResolutionProviders: List<ResolutionProvider> = emptyList(),
            /** The user's wallet connection; null until the user connects (read on every use). */
            wallet: () -> WalletConnector? = { null },
            /** Shows the simulated transfers to the user; true = proceed to the wallet prompts. */
            reviewer: suspend (ExecutionPlan) -> Boolean = { false },
            walletStepListener: (ExecutionPlan, ExecutionPlanStep, StepOutcome?) -> Unit = { _, _, _ -> },
            /** Asks the user to switch the wallet session's network; true once the wallet is on it. */
            chainSwitcher: suspend (sessionId: String, chainId: Long) -> Boolean = { _, _ -> false },
            /** Brings the wallet app forward once a request is dispatched, so it shows the approval. */
            openWallet: () -> Unit = {},
            /** Returns when the user stops the execution in this chat. */
            stopSignal: suspend (sessionId: String) -> Unit = { kotlinx.coroutines.awaitCancellation() },
            simulation: SimulationPort = revmSimulationPort(networkConfig),
            logger: AgentLogger = AndroidAgentLogger(),
            ticketTtlMs: Long = 10 * 60_000,
            promptInjectionClassifier: PromptInjectionClassifier,
            reviewPromptInjection: suspend (PromptInjectionReview) -> Boolean = { false },
        ): AgentRuntime {
            val walletAccount = walletAccountPort(wallet)
            val tools = AgentToolsRuntime.create(
                context = context,
                networkConfig = networkConfig,
                httpClient = httpClient,
                databaseName = databaseName,
                openHelperFactory = openHelperFactory,
                // Firewall placeholders are resolved first; ENS and literal providers are appended by the tools runtime.
                resolutionProviders = listOf(FirewallResolutionProvider { firewall }) + extraResolutionProviders,
                connectedAccount = walletAccount,
                simulation = simulation,
                execution = WalletExecutionPort(wallet, reviewer, walletStepListener, chainSwitcher, openWallet, stopSignal),
                walletState = walletStatePort(wallet),
                enforcePolicy = true,
                ticketTtlMs = ticketTtlMs,
            )
            val llm = OpenAiCompatibleLlmClient(httpClient, llmConfig)
            val loop = AgentLoop(
                registry = tools.registry,
                firewall = firewall,
                llm = llm,
                memory = RoomAgentMemoryStore(tools.database),
                references = ReferenceLookup(tools.store, tools.store),
                config = agentConfig,
                logger = logger,
                wallet = walletAccount,
                executions = executionSummary(tools.store),
                promptInjectionClassifier = promptInjectionClassifier,
                reviewPromptInjection = reviewPromptInjection,
            )
            return AgentRuntime(loop, tools, llm)
        }
    }
}

/** Logs to logcat. The agent only hands it redacted diagnostics. */
class AndroidAgentLogger(private val tag: String = "AGENT") : AgentLogger {
    override fun log(level: AgentLogger.Level, message: String, error: Throwable?) {
        // Only the exception type is logged: messages and stack traces can echo user or provider data.
        val line = if (error == null) message else "$message (${error.javaClass.simpleName})"
        when (level) {
            AgentLogger.Level.DEBUG -> Log.d(tag, line)
            AgentLogger.Level.INFO -> Log.i(tag, line)
            AgentLogger.Level.WARN -> Log.w(tag, line)
            AgentLogger.Level.ERROR -> Log.e(tag, line)
        }
    }
}

/**
 * Per-turn summary of this chat's recent executions for the model: ticket ids and step statuses
 * only (no values). It survives a turn that was cut off mid-execution, so the model can still say
 * what happened and check unconfirmed transfers instead of resending them.
 */
internal fun executionSummary(store: com.ethereumagent.tools.core.TransactionStore) = ExecutionSummaryProvider { context ->
    val tickets = store.recentTickets(context.userId, context.chatSessionId, 3)
    if (tickets.isEmpty()) null else {
        val lines = tickets.map { ticket ->
            val steps = store.executionSteps(context.userId, context.chatSessionId, ticket)
            "$ticket: " + steps.joinToString("; ") { "transfer ${it.stepIndex} ${it.plainOutcome()}" }
        }
        lines.joinToString(" | ", prefix = "RECENT EXECUTIONS in this chat, newest first. This is the current record from the app and the chain; it is newer than anything said earlier in this conversation and overrides it: ")
    }
}
