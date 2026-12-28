package com.ethereumagent.tools.network

import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.core.ExchangeRate
import com.ethereumagent.tools.core.ExchangeRatePort
import java.math.BigDecimal
import java.math.MathContext
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * Exchange rates from CoinGecko's /simple/price for any pair the model names, in the form it names it:
 *  - a coin by ticker (ETH, usdc) or CoinGecko id (ethereum, usd-coin);
 *  - a currency CoinGecko prices in (USD, EUR, INR, BTC, ETH, ...);
 *  - ether units (wei, gwei, ether).
 * One request prices both assets in each other and in USD, which answers the direct rate (ETH→USD),
 * the inverse (EUR→ETH = 1 / ETH→EUR) and a cross rate between two coins (LINK→UNI via USD).
 */
class CoinGeckoExchangeRates(
    private val baseClient: OkHttpClient,
    private val config: ToolNetworkConfigProvider,
) : ExchangeRatePort {
    private val vsLock = Mutex()
    private var supportedVs: Set<String>? = null

    override suspend fun rate(baseAsset: String, targetAsset: String): ExchangeRate {
        val base = baseAsset.trim().lowercase()
        val target = targetAsset.trim().lowercase()
        if (base.isEmpty() || target.isEmpty()) throw ToolException("INVALID_INPUT", "Asset identifiers must not be empty.")
        return ExchangeRate(base, target, plain(rateOf(base, target)))
    }

    private suspend fun rateOf(base: String, target: String): BigDecimal {
        if (base == target) return BigDecimal.ONE
        // Ether units are ETH scaled by a power of ten: price ETH and scale, without a lookup between two units.
        val baseUnit = ETHER_UNITS[base]; val targetUnit = ETHER_UNITS[target]
        if (baseUnit != null && targetUnit != null) return baseUnit.divide(targetUnit, MATH)
        if (baseUnit != null) return rateOf("eth", target).multiply(baseUnit, MATH)
        if (targetUnit != null) return rateOf(base, "eth").divide(targetUnit, MATH)

        val vs = supportedVsCurrencies()
        val currencies = listOf(target, base, USD).filter { it in vs }.distinct()
        // Tickers first (ETH, USDC: the top coin for that symbol), then CoinGecko ids (ethereum).
        val prices = query("symbols", listOf(base, target), currencies).toMutableMap()
        listOf(base, target).filter { it !in prices && it !in vs }.takeIf { it.isNotEmpty() }?.let { missing ->
            prices += query("ids", missing, currencies)
        }
        prices[base]?.get(target)?.let { return it }
        prices[target]?.get(base)?.takeIf { it.signum() != 0 }?.let { return BigDecimal.ONE.divide(it, MATH) }
        val baseUsd = prices[base]?.get(USD); val targetUsd = prices[target]?.get(USD)
        if (baseUsd != null && targetUsd != null && targetUsd.signum() != 0) return baseUsd.divide(targetUsd, MATH)
        // Two currencies (EUR→INR): both are quoted for ETH, so their ratio is the rate.
        if (base in vs && target in vs) {
            val eth = query("symbols", listOf("eth"), listOf(base, target))["eth"]
            val inBase = eth?.get(base); val inTarget = eth?.get(target)
            if (inBase != null && inTarget != null && inBase.signum() != 0) return inTarget.divide(inBase, MATH)
        }
        val unknown = listOf(base, target).filter { it !in prices && it !in vs }
        throw ToolException("ASSET_NOT_FOUND",
            if (unknown.isNotEmpty()) "No price found for ${unknown.joinToString(" or ") { it.uppercase() }}. Use a coin ticker or CoinGecko id (ETH, USDC, ethereum) or a currency (USD, EUR)."
            else "No exchange rate is available for ${base.uppercase()} to ${target.uppercase()}.")
    }

    /** coin → (currency → price) for [assets] looked up as [by] ("symbols" or "ids"). */
    private suspend fun query(by: String, assets: List<String>, currencies: List<String>): Map<String, Map<String, BigDecimal>> {
        if (assets.isEmpty() || currencies.isEmpty()) return emptyMap()
        val root = get("simple/price") {
            addQueryParameter(by, assets.distinct().joinToString(","))
            addQueryParameter("vs_currencies", currencies.joinToString(","))
        } as? JsonObject ?: throw ToolException("EXCHANGE_RATE_UPSTREAM_FAILED", "The exchange-rate service returned invalid data.")
        return root.mapNotNull { (coin, quotes) ->
            val values = (quotes as? JsonObject)?.mapNotNull { (currency, price) ->
                (price as? JsonPrimitive)?.contentOrNull?.toBigDecimalOrNull()?.let { currency to it }
            }?.toMap().orEmpty()
            values.takeIf { it.isNotEmpty() }?.let { coin to it }
        }.toMap()
    }

    /** CoinGecko's quote currencies, fetched once; a built-in list if the service cannot be asked. */
    private suspend fun supportedVsCurrencies(): Set<String> = vsLock.withLock {
        supportedVs ?: run {
            val fetched = try {
                (get("simple/supported_vs_currencies") {} as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.lowercase() }?.toSet()
            } catch (error: ToolException) {
                if (error.code == "INTERNAL_ERROR") throw error else null
            }
            fetched?.takeIf { it.isNotEmpty() }?.also { supportedVs = it } ?: FALLBACK_VS
        }
    }

    private suspend fun get(path: String, query: okhttp3.HttpUrl.Builder.() -> Unit): JsonElement {
        val settings = config.current(); val key = settings.coinGeckoApiKey?.takeIf(String::isNotBlank)
            ?: throw ToolException("INTERNAL_ERROR", "Exchange-rate access is not configured.")
        val url = "${settings.coinGeckoBaseUrl.trimEnd('/')}/$path".toHttpUrl().newBuilder().apply(query).build()
        val request = Request.Builder().url(url).header("x-cg-demo-api-key", key).get().build()
        val client = baseClient.newBuilder().callTimeout(settings.timeoutMs, TimeUnit.MILLISECONDS).build()
        client.newCall(request).await().use { response ->
            if (response.code == 429) throw ToolException("UPSTREAM_RATE_LIMITED", "The exchange-rate service rate limit was reached.")
            if (!response.isSuccessful) throw ToolException("EXCHANGE_RATE_UPSTREAM_FAILED", "The exchange-rate service returned an error.")
            return try { Json.parseToJsonElement(response.body?.string().orEmpty()) }
            catch (error: Exception) { throw ToolException("EXCHANGE_RATE_UPSTREAM_FAILED", "The exchange-rate service returned invalid data.", cause = error) }
        }
    }

    private fun plain(value: BigDecimal) = value.round(MATH).stripTrailingZeros().toPlainString()

    private companion object {
        const val USD = "usd"
        val MATH: MathContext = MathContext.DECIMAL128
        /** Ether units, in ETH. */
        val ETHER_UNITS = mapOf("ether" to BigDecimal.ONE, "gwei" to BigDecimal.ONE.movePointLeft(9), "wei" to BigDecimal.ONE.movePointLeft(18))
        val FALLBACK_VS = setOf("usd", "eur", "gbp", "jpy", "inr", "cny", "aud", "cad", "chf", "krw", "brl", "rub", "btc", "eth")
    }
}
