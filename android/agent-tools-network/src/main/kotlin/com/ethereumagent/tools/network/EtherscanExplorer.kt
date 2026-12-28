package com.ethereumagent.tools.network

import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.core.ExplorerPort
import com.ethereumagent.tools.core.ExplorerSource
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl

class EtherscanExplorer(
    private val baseClient: OkHttpClient,
    private val config: ToolNetworkConfigProvider,
) : ExplorerPort {
    override suspend fun source(address: String, chainId: Long): ExplorerSource {
        val result = request(chainId, "getsourcecode", address) as? JsonArray
            ?: throw ToolException("UPSTREAM_ERROR", "The explorer returned invalid source data.")
        val item = result.firstOrNull() as? JsonObject ?: throw ToolException("CONTRACT_NOT_VERIFIED", "The contract source is not verified.")
        val source = item["SourceCode"]?.jsonPrimitive?.contentOrNull.orEmpty()
        if (source.isBlank()) throw ToolException("CONTRACT_NOT_VERIFIED", "The contract source is not verified.")
        return ExplorerSource(address, source, item["ContractName"]?.jsonPrimitive?.contentOrNull, item["Implementation"]?.jsonPrimitive?.contentOrNull?.takeIf { item["Proxy"]?.jsonPrimitive?.contentOrNull == "1" })
    }

    override suspend fun abi(address: String, chainId: Long): String {
        val result = request(chainId, "getabi", address)
        return (result as? JsonPrimitive)?.contentOrNull ?: throw ToolException("UPSTREAM_ERROR", "The explorer returned invalid ABI data.")
    }

    private suspend fun request(chainId: Long, action: String, address: String): JsonElement {
        val settings = config.current(); val key = settings.etherscanApiKey?.takeIf(String::isNotBlank)
            ?: throw ToolException("INTERNAL_ERROR", "Explorer access is not configured.")
        val url = settings.etherscanBaseUrl.toHttpUrl().newBuilder()
            .addQueryParameter("chainid", chainId.toString()).addQueryParameter("module", "contract")
            .addQueryParameter("action", action).addQueryParameter("address", address).addQueryParameter("apikey", key).build()
        val client = baseClient.newBuilder().callTimeout(settings.timeoutMs, TimeUnit.MILLISECONDS).build()
        client.newCall(Request.Builder().url(url).get().build()).await().use { response ->
            if (!response.isSuccessful) throw httpFailure(response.code)
            val root = try { Json.parseToJsonElement(response.body?.string().orEmpty()).jsonObject }
            catch (error: Exception) { throw ToolException("UPSTREAM_ERROR", "The explorer returned invalid JSON.", cause = error) }
            if (root["status"]?.jsonPrimitive?.contentOrNull != "1") {
                val message = root["result"]?.jsonPrimitive?.contentOrNull.orEmpty().lowercase()
                when { "rate limit" in message -> throw ToolException("RATE_LIMITED", "The explorer rate limit was reached."); "not verified" in message -> throw ToolException("CONTRACT_NOT_VERIFIED", "The contract is not verified."); "api key" in message -> throw ToolException("INTERNAL_ERROR", "Explorer access is not configured."); else -> throw ToolException("UPSTREAM_ERROR", "The explorer rejected the request.") }
            }
            return root["result"] ?: throw ToolException("UPSTREAM_ERROR", "The explorer response was incomplete.")
        }
    }
}
