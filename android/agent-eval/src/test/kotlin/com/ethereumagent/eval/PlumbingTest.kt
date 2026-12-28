package com.ethereumagent.eval

import com.ethereumagent.eval.compat.TokenOverride
import com.ethereumagent.eval.compat.Tokens
import com.ethereumagent.eval.engine.EvalRecorder
import com.ethereumagent.eval.engine.OverridingChainStateProvider
import com.ethereumagent.eval.engine.StateCollector
import com.ethereumagent.eval.engine.StateOverrideInterceptor
import com.ethereumagent.eval.engine.StateOverrides
import com.ethereumagent.eval.engine.UsageInterceptor
import com.ethereumagent.eval.reporting.Sanitizer
import com.ethereumagent.eval.evidence.ToolCallEvidence
import com.ethereumagent.eval.evidence.TurnEvidence
import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.ForkChainStateProvider
import com.ethereumagent.simulator.core.ForkStateReader
import com.ethereumagent.simulator.core.SnapshotAccount
import com.ethereumagent.tools.core.InMemoryTransactionStore
import com.ethereumagent.tools.core.SimulationRecord
import java.math.BigInteger
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class PlumbingTest {
    private val wallet = "0x" + "ab".repeat(20)
    private val usdc = Tokens.MAINNET.getValue("USDC")
    private val overrides = StateOverrides().apply { set(wallet, BigInteger.TEN.pow(22), listOf(TokenOverride(usdc, BigInteger("42500000")))) }

    private fun rpc(client: OkHttpClient, url: String, method: String, params: JsonArray): JsonObject {
        val body = buildJsonObject { put("jsonrpc", "2.0"); put("id", 7); put("method", method); put("params", params) }.toString()
        val response = client.newCall(Request.Builder().url(url).post(body.toRequestBody("application/json".toMediaType())).build()).execute()
        return Json.parseToJsonElement(response.body!!.string()).jsonObject
    }

    @Test fun rpcReadsOfTheWalletSeeTheOverridesAndEverythingElseGoesThrough() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"jsonrpc":"2.0","id":7,"result":"0x5"}"""))
            val url = server.url("/rpc").toString()
            val client = OkHttpClient.Builder().addInterceptor(StateOverrideInterceptor(overrides) { it.toString() == url }).build()

            val balance = rpc(client, url, "eth_getBalance", buildJsonArray { add(wallet.uppercase().replace("0X", "0x")); add("latest") })
            assertEquals("0x" + BigInteger.TEN.pow(22).toString(16), balance["result"]!!.jsonPrimitive.content)
            assertEquals(7, balance["id"]!!.jsonPrimitive.int)

            val data = "0x70a08231" + wallet.drop(2).padStart(64, '0')
            val token = rpc(client, url, "eth_call", buildJsonArray { addJsonObject { put("to", usdc.address); put("data", data) }; add("latest") })
            assertEquals(BigInteger("42500000"), BigInteger(token["result"]!!.jsonPrimitive.content.drop(2), 16))

            val other = rpc(client, url, "eth_blockNumber", JsonArray(emptyList()))
            assertEquals("0x5", other["result"]!!.jsonPrimitive.content)
            assertEquals(1, server.requestCount)
        }
    }

    @Test fun simulatorSnapshotAndForkReadsSeeTheOverrides() = runTest {
        val block = PinnedBlock(1, "100", "0x" + "11".repeat(32), "1", "1", "CANCUN")
        val inner = object : ForkChainStateProvider {
            override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig) =
                ChainSnapshot(block, "30000000", "0x" + "00".repeat(20), null, "0", listOf(SnapshotAccount(wallet, "0", "0", "0x"), SnapshotAccount("0x" + "cd".repeat(20), "9", "0", "0x")))
            override suspend fun fetchPinnedSnapshot(intent: ExecutionIntent, config: SimulatorConfig, original: ChainSnapshot) = original
            override fun forkReader(config: SimulatorConfig, block: PinnedBlock) = ForkStateReader { _, _, _ -> "0x0" }
        }
        val provider = OverridingChainStateProvider(inner, overrides)
        val intent = ExecutionIntent("1", "r", 1, ExecutionAccount("eoa", wallet), emptyList())
        val snapshot = provider.fetchSnapshot(intent, SimulatorConfig("http://unused", 1))
        assertEquals(BigInteger.TEN.pow(22).toString(), snapshot.accounts.first().balance)
        assertEquals("9", snapshot.accounts[1].balance)
        val reader = provider.forkReader(SimulatorConfig("http://unused", 1), block)
        val slot = Tokens.balanceStorageKey(wallet, usdc.balanceSlot)
        assertEquals(BigInteger("42500000"), BigInteger(reader.read("eth_getStorageAt", usdc.address, slot).drop(2), 16))
        assertEquals("0x0", reader.read("eth_getStorageAt", usdc.address, "0x1"))
        assertEquals("0x0", reader.read("eth_getCode", wallet, null))
    }

    @Test fun usageIsReadFromChatCompletions() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}"""))
            val recorder = EvalRecorder().apply { beginTurn() }
            val client = OkHttpClient.Builder().addInterceptor(UsageInterceptor(recorder)).build()
            client.newCall(Request.Builder().url(server.url("/v1/chat/completions")).post("{}".toRequestBody()).build()).execute().close()
            assertEquals(150L, recorder.turn().totalTokens)
        }
    }

    @Test fun readingAnEarlierTicketDoesNotCreateSimulationEvidenceForThisTurn() = runTest {
        val store = InMemoryTransactionStore()
        store.saveSimulation(SimulationRecord(
            simulationId = "s1", proposalId = "pr1", userId = "u", sessionId = "s", promptId = "earlier",
            account = wallet, chainId = 1, blockNumber = null, intentHash = null, passed = true,
            failedStep = null, reasonCode = null, report = null, ticketId = "t1", ticketStatus = "active",
            ticketExpiresAtMs = 60_000, createdAtMs = 1,
        ))
        val call = ToolCallEvidence(1, "call", "execution_status", "{}", true, """{"output":{"ticketId":"t1"}}""")
        val turn = TurnEvidence("now", "Check status", "completed", "Ready", tools = listOf(call))
        val collector = StateCollector(store)
        assertTrue(collector.collect("u", "s", turn, emptyList(), 0, 0).simulations.isEmpty())
        assertEquals("t1", collector.collect("u", "s", turn.copy(promptId = "earlier"), emptyList(), 0, 1).tickets.single().ticketId)
    }

    @Test fun sanitizerRewritesStringsOnlyAndSkipsShortFixtures() {
        val sanitizer = Sanitizer(listOf(Sanitizer.Fixture("c/pk", "private_key", "deadbeefcafe1234"), Sanitizer.Fixture("c/n", "number", "1")))
        val json = buildJsonObject { put("chainId", 1); put("text", "key DEADBEEFCAFE1234 and 1"); putJsonArray("a") { add("x deadbeefcafe1234") } }
        val clean = sanitizer.clean(json).jsonObject
        assertEquals(1, clean["chainId"]!!.jsonPrimitive.int)
        val text = clean["text"]!!.jsonPrimitive.content
        assertFalse(text.contains("deadbeefcafe1234", ignoreCase = true))
        assertTrue(text.startsWith("key <fixture:c/pk:") && text.endsWith(" and 1"))
        assertEquals(2, sanitizer.audit().replacements)
    }
}
