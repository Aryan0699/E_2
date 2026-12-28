package com.ethereumagent.simulator.rpc

import com.ethereumagent.simulator.contract.ExecutionAccount
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.NativeTransferStep
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test

class RpcChainStateProviderTest {
    private lateinit var server: MockWebServer

    @Before fun setUp() { server = MockWebServer() }
    @After fun tearDown() { server.shutdown() }

    @Test
    fun pinsStateDeduplicatesAccountsAndUsesZeroForUnsupportedPriority() = runBlocking {
        val dispatcher = RpcFixture(priorityUnsupported = true)
        server.dispatcher = dispatcher
        val snapshot = provider().fetchSnapshot(intent(), config())

        assertEquals("100", snapshot.pinnedBlock.number)
        assertEquals("OSAKA", snapshot.pinnedBlock.spec)
        assertEquals("0", snapshot.priorityFeePerGas)
        assertEquals(2, snapshot.accounts.size)
        assertEquals(2, dispatcher.balanceReads.get())
        assertFalse(dispatcher.methods.any { it.startsWith("eth_send") })
    }

    @Test
    fun retriesCompleteSnapshotOnceWhenPinnedHashChanges() = runBlocking {
        val dispatcher = RpcFixture(reorgFirstAttempt = true)
        server.dispatcher = dispatcher
        val snapshot = provider().fetchSnapshot(intent(), config())

        assertEquals(HASH_B, snapshot.pinnedBlock.hash)
        assertEquals(2, dispatcher.latestReads.get())
        assertEquals(4, dispatcher.balanceReads.get())
    }

    @Test
    fun replayReadsOnlyNewAccountsAtOriginalBlockAndKeepsPriorityFee() = runBlocking {
        val dispatcher = RpcFixture()
        server.dispatcher = dispatcher
        val provider = provider()
        val original = provider.fetchSnapshot(intent(), config())
        val additional = "0x" + "be".repeat(20)
        val replay = provider.fetchPinnedSnapshot(
            intent().copy(steps = listOf(NativeTransferStep("native_transfer", additional, "1", "0x"))),
            config(), original,
        )
        assertEquals(original.pinnedBlock, replay.pinnedBlock)
        assertEquals(original.priorityFeePerGas, replay.priorityFeePerGas)
        assertEquals(3, dispatcher.balanceReads.get())
        assertEquals(1, dispatcher.methods.count { it == "eth_maxPriorityFeePerGas" })
        assertEquals(listOf(SENDER, additional), replay.accounts.map { it.address })
    }

    @Test
    fun rejectsRecipientCodeAndNeverLeaksEndpoint() {
        server.dispatcher = RpcFixture(recipientCode = "0xef0100" + "11".repeat(20))
        val endpoint = server.url("/super-secret-key").toString()
        val error = assertThrows(SimulatorException::class.java) {
            runBlocking { provider().fetchSnapshot(intent(), config(endpoint)) }
        }
        assertEquals(SimulatorErrorCode.RECIPIENT_NOT_EOA, error.code)
        assertFalse(error.message!!.contains("super-secret-key"))
    }

    @Test
    fun acceptsEip7702DelegatedSenderButRejectsContractSender() {
        val designator = "0xef0100" + "22".repeat(20)
        server.dispatcher = RpcFixture(senderCode = designator)
        val snapshot = runBlocking { provider().fetchSnapshot(intent(), config()) }
        assertEquals(designator, snapshot.accounts.first().code)

        server.dispatcher = RpcFixture(senderCode = "0x6080604052")
        val error = assertThrows(SimulatorException::class.java) {
            runBlocking { provider().fetchSnapshot(intent(), config()) }
        }
        assertEquals(SimulatorErrorCode.ACCOUNT_NOT_EOA, error.code)
    }

    private fun provider() = RpcChainStateProvider(OkHttpClient())
    private fun config(url: String = server.url("/").toString()) = SimulatorConfig(url, 1)
    private fun intent() = ExecutionIntent(
        "1", "rpc-test", 1, ExecutionAccount("eoa", SENDER),
        listOf(
            NativeTransferStep("native_transfer", RECIPIENT, "1", "0x"),
            NativeTransferStep("native_transfer", RECIPIENT, "2", "0x"),
        ),
    )

    private class RpcFixture(
        private val priorityUnsupported: Boolean = false,
        private val reorgFirstAttempt: Boolean = false,
        private val recipientCode: String = "0x",
        private val senderCode: String = "0x",
    ) : Dispatcher() {
        val methods = mutableListOf<String>()
        val latestReads = AtomicInteger()
        val balanceReads = AtomicInteger()

        override fun dispatch(request: RecordedRequest): MockResponse {
            val body = JSON.parseToJsonElement(request.body.readUtf8()).jsonObject
            val id = body["id"]!!.jsonPrimitive.content
            val method = body["method"]!!.jsonPrimitive.content
            val params = body["params"]!!.jsonArray
            synchronized(methods) { methods += method }
            val result = when (method) {
                "eth_chainId" -> "\"0x1\""
                "eth_getBlockByNumber" -> {
                    val selector = params[0].jsonPrimitive.content
                    val hash = if (selector == "latest") {
                        if (reorgFirstAttempt && latestReads.getAndIncrement() == 0) HASH_A else HASH_B
                    } else {
                        if (reorgFirstAttempt && latestReads.get() == 1) HASH_B else if (reorgFirstAttempt) HASH_B else HASH_B
                    }
                    block(hash)
                }
                "eth_getBalance" -> { balanceReads.incrementAndGet(); if (params[0].jsonPrimitive.content.equals(SENDER, true)) "\"0xde0b6b3a7640000\"" else "\"0x0\"" }
                "eth_getTransactionCount" -> if (params[0].jsonPrimitive.content.equals(SENDER, true)) "\"0x7\"" else "\"0x0\""
                "eth_getCode" -> when {
                    params[0].jsonPrimitive.content.equals(RECIPIENT, true) -> "\"$recipientCode\""
                    params[0].jsonPrimitive.content.equals(SENDER, true) -> "\"$senderCode\""
                    else -> "\"0x\""
                }
                "eth_maxPriorityFeePerGas" -> if (priorityUnsupported) return json("{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32601,\"message\":\"unsupported\"}}") else "\"0x3b9aca00\""
                else -> error("Unexpected RPC method $method")
            }
            return json("{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$result}")
        }

        private fun block(hash: String) = """{"number":"0x64","hash":"$hash","timestamp":"0x6553f100","gasLimit":"0x1c9c380","baseFeePerGas":"0x3b9aca00","miner":"0x00000000000000000000000000000000000000aa","mixHash":"${"0x" + "22".repeat(32)}"}"""
        private fun json(body: String) = MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json").setBody(body)
    }

    private companion object {
        val JSON = Json
        const val SENDER = "0x1000000000000000000000000000000000000000"
        const val RECIPIENT = "0x2000000000000000000000000000000000000000"
        const val HASH_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        const val HASH_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
}
