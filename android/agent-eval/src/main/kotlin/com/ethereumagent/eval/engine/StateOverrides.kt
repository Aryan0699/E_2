package com.ethereumagent.eval.engine

import com.ethereumagent.eval.compat.TokenOverride
import com.ethereumagent.eval.compat.Tokens
import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.ForkChainStateProvider
import com.ethereumagent.simulator.core.ForkStateReader
import java.math.BigInteger
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody

/**
 * State the case set up for its fresh wallet (desktop: anvil_setBalance / anvil_setStorageAt).
 * Nothing is written to any chain: the overrides are applied where the phone READS state — the
 * simulator's fork ([OverridingChainStateProvider]) and the tools' JSON-RPC ([StateOverrideInterceptor]).
 */
class StateOverrides {
    private val balances = ConcurrentHashMap<String, BigInteger>()
    /** "<contract>|<slot as decimal>" → value. */
    private val storage = ConcurrentHashMap<String, BigInteger>()
    /** "<token>|<holder>" → raw balance. */
    private val tokenBalances = ConcurrentHashMap<String, BigInteger>()

    fun set(wallet: String, ethWei: BigInteger, tokens: List<TokenOverride>) {
        val holder = wallet.lowercase()
        balances[holder] = ethWei
        for (t in tokens) {
            val key = Tokens.balanceStorageKey(holder, t.token.balanceSlot)
            storage["${t.token.address}|${BigInteger(key.removePrefix("0x"), 16)}"] = t.raw
            tokenBalances["${t.token.address}|$holder"] = t.raw
        }
    }

    fun balance(address: String): BigInteger? = balances[address.lowercase()]
    fun storage(contract: String, slot: String): BigInteger? =
        quantity(slot)?.let { storage["${contract.lowercase()}|$it"] }
    fun tokenBalance(token: String, holder: String): BigInteger? = tokenBalances["${token.lowercase()}|${holder.lowercase()}"]

    companion object {
        fun quantity(hex: String): BigInteger? = hex.removePrefix("0x").ifEmpty { "0" }.toBigIntegerOrNull(16)
        fun word(value: BigInteger) = "0x" + value.toString(16).padStart(64, '0')
        fun hexQuantity(value: BigInteger) = "0x" + value.toString(16)
    }
}

/** The app's fork provider, with the case's balances written into the snapshot and the fork's state reads. */
class OverridingChainStateProvider(
    private val inner: ForkChainStateProvider,
    private val overrides: StateOverrides,
) : ForkChainStateProvider {
    override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig): ChainSnapshot =
        apply(inner.fetchSnapshot(intent, config))

    override suspend fun fetchPinnedSnapshot(intent: ExecutionIntent, config: SimulatorConfig, original: ChainSnapshot): ChainSnapshot =
        apply(inner.fetchPinnedSnapshot(intent, config, original))

    override fun forkReader(config: SimulatorConfig, block: PinnedBlock): ForkStateReader {
        val reader = inner.forkReader(config, block)
        return ForkStateReader { method, key, slot ->
            when {
                method == "eth_getBalance" -> overrides.balance(key)?.let(StateOverrides::hexQuantity)
                method == "eth_getStorageAt" && slot != null -> overrides.storage(key, slot)?.let(StateOverrides::word)
                else -> null
            } ?: reader.read(method, key, slot)
        }
    }

    private fun apply(snapshot: ChainSnapshot) = snapshot.copy(
        accounts = snapshot.accounts.map { account -> overrides.balance(account.address)?.let { account.copy(balance = it.toString()) } ?: account },
    )
}

/**
 * Answers the tools' JSON-RPC reads of overridden state (eth_getBalance of the wallet, ERC-20
 * balanceOf(wallet), eth_getStorageAt of a balance slot) so read_chain and the swap tool see the
 * same balances the simulator uses. Every other request goes to the real RPC.
 */
class StateOverrideInterceptor(
    private val overrides: StateOverrides,
    private val isRpc: (HttpUrl) -> Boolean,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val body = request.body
        if (request.method != "POST" || body == null || !isRpc(request.url)) return chain.proceed(request)
        val text = okio.Buffer().also(body::writeTo).readUtf8()
        val call = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return chain.proceed(request)
        val result = answer(call) ?: return chain.proceed(request)
        val payload = buildJsonObject {
            put("jsonrpc", "2.0"); put("id", call["id"] ?: JsonNull); put("result", result)
        }.toString()
        return Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
            .body(payload.toResponseBody("application/json".toMediaType())).build()
    }

    private fun answer(call: JsonObject): String? {
        val method = (call["method"] as? JsonPrimitive)?.contentOrNull ?: return null
        val params = call["params"] as? JsonArray ?: return null
        fun str(i: Int) = (params.getOrNull(i) as? JsonPrimitive)?.contentOrNull
        return when (method) {
            "eth_getBalance" -> str(0)?.let(overrides::balance)?.let(StateOverrides::hexQuantity)
            "eth_getStorageAt" -> { val c = str(0); val s = str(1); if (c != null && s != null) overrides.storage(c, s)?.let(StateOverrides::word) else null }
            "eth_call" -> {
                val tx = params.getOrNull(0) as? JsonObject ?: return null
                val to = (tx["to"] as? JsonPrimitive)?.contentOrNull ?: return null
                val data = ((tx["data"] ?: tx["input"]) as? JsonPrimitive)?.contentOrNull?.lowercase() ?: return null
                if (!data.startsWith(BALANCE_OF) || data.length != BALANCE_OF.length + 64) return null
                overrides.tokenBalance(to, "0x" + data.takeLast(40))?.let(StateOverrides::word)
            }
            else -> null
        }
    }

    private companion object { const val BALANCE_OF = "0x70a08231" }
}

/** Reads the `usage` block of each chat-completions response into the recorder (token counts per turn). */
class UsageInterceptor(
    private val recorder: EvalRecorder,
    private val isLlm: (HttpUrl) -> Boolean = { it.encodedPath.endsWith("/chat/completions") },
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val response = chain.proceed(chain.request())
        if (!response.isSuccessful || !isLlm(chain.request().url)) return response
        runCatching {
            val usage = (Json.parseToJsonElement(response.peekBody(4L * 1024 * 1024).string()) as JsonObject)["usage"] as? JsonObject
            if (usage != null) {
                fun n(key: String) = (usage[key] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: 0L
                recorder.usage(n("prompt_tokens"), n("completion_tokens"), n("total_tokens"))
            }
        }
        return response
    }
}
