package com.ethereumagent.tools.network

import com.ethereumagent.tools.contract.ToolException
import java.util.logging.Handler
import java.util.logging.LogRecord
import java.util.logging.Logger
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class JsonRpcClientTest {
    @Test fun permitsReadsAndNeverIncludesEndpointInErrors() = runTest {
        val server = MockWebServer(); server.start()
        try {
            server.enqueue(MockResponse().setBody("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"0x1\"}"))
            val client = JsonRpcClient(OkHttpClient(), ToolNetworkConfigProvider { ToolNetworkConfig(mapOf(1L to server.url("secret-token").toString())) })
            assertEquals("\"0x1\"", client.call(1, "eth_blockNumber", buildJsonArray {}).toString())
            val error = runCatching { client.call(1, "eth_sendTransaction", buildJsonArray {}) }.exceptionOrNull() as ToolException
            assertEquals("INVALID_INPUT", error.code); assertFalse(error.message.contains("secret-token"))
        } finally { server.shutdown() }
    }

    @Test fun logsProviderErrorCodeWithoutSensitiveRequestOrResponseData() = runTest {
        val messages = mutableListOf<String>()
        val handler = object : Handler() {
            override fun publish(record: LogRecord) { messages += record.message }
            override fun flush() = Unit
            override fun close() = Unit
        }
        val logger = Logger.getLogger("AgentToolsRpc")
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"echoed-private-data"}}"""))
            val config = ToolNetworkConfigProvider {
                ToolNetworkConfig(mapOf(1L to server.url("secret-token").toString()))
            }
            logger.addHandler(handler)
            try {
                val error = runCatching {
                    JsonRpcClient(OkHttpClient(), config).call(1, "eth_getLogs", buildJsonArray { add("private-param") })
                }.exceptionOrNull() as ToolException
                assertEquals("UPSTREAM_ERROR", error.code)
                assertEquals("The RPC rejected the request parameters.", error.message)
                val log = messages.single()
                assertTrue(log.contains("chainId=1 method=eth_getLogs requestId=1"))
                assertTrue(log.contains("httpStatus=200 rpcCode=-32602"))
                assertFalse(log.contains("secret-token"))
                assertFalse(log.contains("private-param"))
                assertFalse(log.contains("echoed-private-data"))
            } finally {
                logger.removeHandler(handler)
            }
        }
    }
}
