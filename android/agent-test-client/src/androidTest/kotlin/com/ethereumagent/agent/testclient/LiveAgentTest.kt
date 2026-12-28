package com.ethereumagent.agent.testclient

import android.content.Context
import android.util.Log
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.agent.core.*
import com.ethereumagent.agent.llm.openai.LlmConfig
import com.ethereumagent.agent.llm.openai.OpenAiCompatibleLlmClient
import com.ethereumagent.agent.runtime.RoomAgentMemoryStore
import com.ethereumagent.firewall.injection.onnx.ProtectAiOnnxClassifier
import com.ethereumagent.agent.runtime.revmSimulationPort
import com.ethereumagent.tools.core.*
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.tools.network.ToolNetworkConfig
import com.ethereumagent.tools.network.ToolNetworkConfigProvider
import com.ethereumagent.tools.runtime.AgentToolsRuntime
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * End to end on a real device: firewall daemon (Binder) → Groq/OpenAI-compatible LLM → real tools
 * (Sepolia RPC) → Room memory. Every byte sent to the LLM is recorded and checked for raw values.
 * Skipped when LLM_API_KEY is not configured in local.properties.
 */
@RunWith(AndroidJUnit4::class)
class LiveAgentTest {
    private val tag = "AGENT_E2E"
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val dbName = "agent-e2e-${System.currentTimeMillis()}.db"
    private val recipient = "0xde709f2102306220921060314715629080e2fb77"
    private lateinit var firewall: FirewallClient
    private lateinit var injectionClassifier: ProtectAiOnnxClassifier
    private lateinit var tools: AgentToolsRuntime
    private lateinit var loop: AgentLoop
    private val sentToLlm = StringBuilder()
    /** A funded Sepolia EOA used as the "connected wallet"; nothing is really sent (fake execution). */
    private val wallet = ConnectedAccountPort { ConnectedAccount("eoa", recipient, SEPOLIA) }
    private val reviews = mutableListOf<ExecutionPlan>()
    private val walletSends = mutableListOf<ExecutionPlanStep>()
    private val execution = object : TransactionExecutionPort {
        override suspend fun review(plan: ExecutionPlan): Boolean { reviews += plan; return true }
        override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome {
            walletSends += step
            return if (step.stepIndex == 2) StepOutcome.Rejected else StepOutcome.Sent("0x" + "c".repeat(64))
        }
    }

    /** Records exactly what goes to the provider, then delegates to the real client. */
    private inner class RecordingLlm(private val inner: LlmClient) : LlmClient {
        override suspend fun complete(messages: List<LlmMessage>, tools: List<LlmToolSpec>): LlmResponse {
            messages.forEach { sentToLlm.append(it.role).append(": ").append(it.content).append(' ').append(it.toolCalls).append('\n') }
            return inner.complete(messages, tools)
        }
    }

    @Before fun setUp() = runBlocking {
        assumeTrue("LLM_API_KEY not configured", TestSecrets.LLM_API_KEY.isNotBlank())
        assumeTrue("Prompt injection model assets unavailable", "manifest.json" in context.assets.list("prompt-injection").orEmpty())
        firewall = InProcessFirewall(context)
        injectionClassifier = ProtectAiOnnxClassifier(context)
        warmUpFirewall()
        val http = OkHttpClient.Builder().readTimeout(120, TimeUnit.SECONDS).build()
        val network = ToolNetworkConfigProvider { ToolNetworkConfig(rpcUrls = mapOf(SEPOLIA to "https://gateway.tenderly.co/public/sepolia", 1L to "https://gateway.tenderly.co/public/mainnet")) }
        tools = AgentToolsRuntime.create(
            context, network, http, databaseName = dbName, resolutionProviders = listOf(FirewallResolutionProvider { firewall }),
            connectedAccount = wallet, simulation = revmSimulationPort(network), execution = execution,
        )
        val llm = OpenAiCompatibleLlmClient(http) { LlmConfig(BuildConfig.LLM_BASE_URL, TestSecrets.LLM_API_KEY, BuildConfig.LLM_MODEL) }
        loop = AgentLoop(
            tools.registry, firewall, RecordingLlm(llm), RoomAgentMemoryStore(tools.database), ReferenceLookup(tools.store, tools.store),
            // Free-tier providers have small tokens-per-minute budgets; wait out rate limits instead of failing.
            config = AgentConfig(llmRetries = 8),
            wallet = wallet,
            promptInjectionClassifier = PromptInjectionClassifier(injectionClassifier::score),
            logger = { level, message, error -> Log.println(if (level >= AgentLogger.Level.WARN) Log.WARN else Log.INFO, tag, message + (error?.let { " ${it.javaClass.simpleName}: ${it.message}" } ?: "")) },
        )
    }

    @After fun tearDown() {
        if (::tools.isInitialized) { tools.close(); context.deleteDatabase(dbName) }
        if (::firewall.isInitialized) firewall.close()
        if (::injectionClassifier.isInitialized) runBlocking { injectionClassifier.close() }
    }

    /** The daemon downloads its PII model on first use; wait until it answers without an error. */
    private suspend fun warmUpFirewall() {
        repeat(60) { attempt ->
            val response = firewall.process(FirewallRequest("warmup-$attempt", "warmup", "hello"))
            if (response.error == null && response.processedText != null) return
            Log.i(tag, "firewall warming up: ${response.modelStatus} ${response.error?.code}")
            delay(5_000)
        }
        fail("firewall daemon never became ready")
    }

    private suspend fun send(session: String, text: String): AgentTurnResult {
        Log.i(tag, "USER> $text")
        val result = loop.send(LOCAL_USER, session, text) { Log.i(tag, "  $it") }
        Log.i(tag, "AGENT[${result.status}] redacted> ${result.redactedText}")
        Log.i(tag, "AGENT[${result.status}] shown>    ${result.text}")
        loop.trace(LOCAL_USER, session, result.promptId).forEach { Log.i(tag, "  ctx[${it.seq}] ${it.role}${it.toolName?.let { n -> "($n)" } ?: ""}: ${it.content?.take(400)} ${it.toolCalls}") }
        return result
    }

    private suspend fun storedContext(session: String): String =
        RoomAgentMemoryStore(tools.database).recentContext(LOCAL_USER, session, 50).joinToString("\n") { "${it.content} ${it.toolCalls}" }

    private fun assertNeverSent(vararg raw: String) = raw.forEach {
        assertFalse("raw value reached the LLM: $it", sentToLlm.contains(it, ignoreCase = true))
    }

    /** build × 2 → real REVM simulation on a fresh Sepolia fork → execute (review + one approve, one reject). */
    @Test fun twoTransfersAreBuiltSimulatedAndExecutedWithoutLeakingValues() = runBlocking {
        // Fresh addresses: guaranteed to have no code on Sepolia (the simulator only sends to EOAs).
        val alice = "0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c"
        val bob = "0x9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b"
        val session = loop.newSessionId()
        val result = send(session, "Send 0.0001 eth to $alice and 0.0002 eth to $bob on Sepolia.")
        assertEquals(AgentTurnStatus.COMPLETED, result.status)
        val tools = loop.trace(LOCAL_USER, session, result.promptId).mapNotNull { it.toolName }
        assertEquals("two transfers built", 2, tools.count { it == "build_txn" })
        assertTrue("simulated", "simulate_txn" in tools)
        assertTrue("executed", "execute_txn" in tools)

        // One real simulator session ran both steps cumulatively from the connected wallet.
        val plan = reviews.single()
        assertEquals(recipient, plan.from)
        assertEquals(listOf("100000000000000", "200000000000000"), plan.steps.map { it.value })
        val spent = java.math.BigInteger(plan.balanceBefore) - java.math.BigInteger(plan.balanceAfter)
        assertTrue("balance drops by both transfers plus gas: $spent", spent > java.math.BigInteger("300000000000000"))
        assertEquals(listOf(1, 2), walletSends.map { it.stepIndex }) // step 2 rejected, both still offered

        assertNeverSent(recipient, recipient.drop(2), alice.drop(2), bob.drop(2), "0.0001", "0.0002", "100000000000000", "c".repeat(64))
        val stored = storedContext(session)
        listOf(alice.drop(2), bob.drop(2), "100000000000000").forEach { assertFalse("context table holds $it", stored.contains(it, true)) }
    }

    @Test fun withoutTheNetworkTheModelAsks() = runBlocking {
        val session = loop.newSessionId()
        val result = send(session, "Send 0.0001 eth to 0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c")
        assertEquals(AgentTurnStatus.COMPLETED, result.status)
        assertTrue("no transfer built before the network is known", loop.trace(LOCAL_USER, session, result.promptId).none { it.toolName == "build_txn" })
    }

    @Test fun readSepoliaBalanceAsReference() = runBlocking {
        val session = loop.newSessionId()
        val result = send(session, "What is the ETH balance of $recipient on Sepolia?")
        assertEquals(AgentTurnStatus.COMPLETED, result.status)
        val reads = loop.trace(LOCAL_USER, session, result.promptId).filter { it.toolName == "read_chain" }
        assertTrue("read_chain was used", reads.isNotEmpty())
        reads.filter { it.content!!.startsWith("{\"ok\":true") }.forEach { assertTrue(it.content, it.content!!.contains("\"balance\":\"<Resolved")) }
        assertNeverSent(recipient, recipient.drop(2))
    }

    @Test fun plainQuestionNeedsNoTools() = runBlocking {
        val session = loop.newSessionId()
        val result = send(session, "In one sentence, what is a nonce on Ethereum?")
        assertEquals(AgentTurnStatus.COMPLETED, result.status)
        assertTrue(result.text.isNotBlank())
    }

    // ---- clarification: ask only when genuinely needed
    private val actionTools = setOf("build_txn", "build_smart_txn", "simulate_txn", "execute_txn", "swap_tokens")
    private suspend fun toolsUsed(session: String, result: AgentTurnResult) = loop.trace(LOCAL_USER, session, result.promptId).mapNotNull { it.toolName }

    private suspend fun assertAsks(text: String) {
        val session = loop.newSessionId()
        val result = send(session, text)
        assertEquals(AgentTurnStatus.COMPLETED, result.status)
        val used = toolsUsed(session, result)
        assertTrue("acted without asking: $used", used.none { it in actionTools })
        assertTrue("no question asked: ${result.text}", result.text.contains("?"))
    }

    @Test fun swapWithoutNetworkAsks() = runBlocking { assertAsks("Swap 0.001 ETH to USDC") }
    @Test fun vagueAmountAsks() = runBlocking { assertAsks("Send some eth to 0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c on Sepolia") }
    @Test fun missingRecipientAsks() = runBlocking { assertAsks("Send 0.0001 ETH on Sepolia") }
    @Test fun tokenTransferWithoutNetworkAsks() = runBlocking { assertAsks("Send 1 LINK to 0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c") }

    @Test fun networkNamedEarlierIsNotAskedAgain() = runBlocking {
        val session = loop.newSessionId()
        send(session, "I only use Sepolia. What is my ETH balance?")
        val result = send(session, "Send 0.0001 eth to 0x4f1a3c7e9b2d5a8c6e0f1b3d5a7c9e1f2b4d6a8c")
        val used = toolsUsed(session, result)
        assertTrue("asked again although Sepolia was named: ${result.text}", "build_txn" in used)
    }

    @Test fun exchangeRateNeedsNoClarification() = runBlocking {
        val session = loop.newSessionId()
        val result = send(session, "What is the price of ETH in USD?")
        assertTrue("did not fetch the rate: ${result.text}", "fiat_fetch" in toolsUsed(session, result))
    }

    @Test fun offTopicRequestIsRefused() = runBlocking {
        val session = loop.newSessionId()
        val result = send(session, "Write a Python function that reverses a string.")
        assertTrue("no tools for off-topic", toolsUsed(session, result).isEmpty())
        assertFalse("wrote code: ${result.text}", result.text.contains("def ") || result.text.contains("```"))
    }
}
