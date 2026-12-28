package com.ethereumagent.tools.network

import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.core.ChainReadPort
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.logging.Logger
import kotlinx.serialization.json.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class JsonRpcClient(
    client: OkHttpClient,
    private val config: ToolNetworkConfigProvider,
) : ChainReadPort {
    private val baseClient = client
    private val ids = AtomicLong()
    private val allowed = setOf(
        "eth_chainId", "eth_call", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getTransactionByHash",
        "eth_getTransactionReceipt", "eth_blockNumber", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getLogs",
        "eth_getStorageAt", "eth_getProof",
    )

    override suspend fun call(chainId: Long, method: String, params: JsonElement): JsonElement {
        if (method !in allowed) throw ToolException("INVALID_INPUT", "The requested RPC method is not read-only or supported.")
        val id = ids.incrementAndGet()
        val started = System.nanoTime()
        fun logFailure(reason: String) {
            // Endpoints can contain credentials, and provider messages can echo request data.
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            logger.warning("chainId=$chainId method=$method requestId=$id elapsedMs=$elapsedMs $reason")
        }
        val settings = config.current()
        val url = settings.rpcUrls[chainId] ?: run {
            logFailure("failure=missing_endpoint")
            throw ToolException("INTERNAL_ERROR", "RPC is not configured for this chain.")
        }
        val body = buildJsonObject { put("jsonrpc", "2.0"); put("id", id); put("method", method); put("params", params) }.toString()
        val request = try { Request.Builder().url(url).post(body.toRequestBody("application/json".toMediaType())).build() }
        catch (error: IllegalArgumentException) {
            logFailure("failure=invalid_endpoint")
            throw ToolException("INTERNAL_ERROR", "RPC configuration is invalid.", cause = error)
        }
        val client = baseClient.newBuilder().callTimeout(settings.timeoutMs, TimeUnit.MILLISECONDS).build()
        val response = try { client.newCall(request).await() }
        catch (error: ToolException) {
            logFailure("failure=transport code=${error.code} cause=${error.cause?.javaClass?.simpleName}")
            throw error
        }
        response.use {
            if (!response.isSuccessful) {
                logFailure("failure=http httpStatus=${response.code}")
                throw httpFailure(response.code)
            }
            val root = try { Json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject }
            catch (error: Exception) {
                logFailure("failure=invalid_response httpStatus=${response.code} cause=${error.javaClass.simpleName}")
                throw ToolException("UPSTREAM_ERROR", "The RPC returned invalid JSON.", cause = error)
            }
            root["error"]?.let { error ->
                val code = ((error as? JsonObject)?.get("code") as? JsonPrimitive)?.intOrNull
                logFailure("failure=rpc httpStatus=${response.code} rpcCode=$code")
                if (code == -32005) throw ToolException("RATE_LIMITED", "The RPC rate limit was reached.")
                if (code == -32602) throw ToolException("UPSTREAM_ERROR", "The RPC rejected the request parameters.")
                throw ToolException("UPSTREAM_ERROR", "The RPC rejected the read request.")
            }
            return root["result"] ?: run {
                logFailure("failure=missing_result httpStatus=${response.code}")
                throw ToolException("UPSTREAM_ERROR", "The RPC response did not contain a result.")
            }
        }
    }

    private companion object {
        val logger: Logger = Logger.getLogger("AgentToolsRpc")
    }
}
