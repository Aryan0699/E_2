package com.ethereumagent.tools.network

import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class ExternalAdaptersTest {
    @Test fun etherscanParsesVerifiedProxySource() = runTest {
        val server = MockWebServer(); server.start()
        try {
            server.enqueue(MockResponse().setBody("""{"status":"1","message":"OK","result":[{"SourceCode":"contract A {}","ContractName":"A","Proxy":"1","Implementation":"0x2222222222222222222222222222222222222222"}]}"""))
            val config = ToolNetworkConfigProvider { ToolNetworkConfig(etherscanApiKey = "secret", etherscanBaseUrl = server.url("api").toString()) }
            val source = EtherscanExplorer(OkHttpClient(), config).source("0x1111111111111111111111111111111111111111", 1)
            assertEquals("A", source.contractName); assertEquals("0x2222222222222222222222222222222222222222", source.proxyImplementation)
            val request = server.takeRequest(); assertEquals("getsourcecode", request.requestUrl?.queryParameter("action"))
        } finally { server.shutdown() }
    }

    /** A CoinGecko stand-in: answers /simple/price like the real API (unknown ids, symbols and currencies are left out). */
    private fun coinGecko(block: suspend (CoinGeckoExchangeRates, MockWebServer) -> Unit) = runTest {
        val coins = mapOf(
            "eth" to mapOf("usd" to "2000", "eur" to "1800", "inr" to "180000", "eth" to "1"),
            "ethereum" to mapOf("usd" to "2000", "eur" to "1800", "eth" to "1"),
            "usdc" to mapOf("usd" to "1", "eth" to "0.0005"),
            "link" to mapOf("usd" to "15", "eth" to "0.0075"),
            "uni" to mapOf("usd" to "6", "eth" to "0.003"),
        )
        val ids = setOf("ethereum")
        val server = MockWebServer()
        server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(400)
                if (url.encodedPath.endsWith("/supported_vs_currencies")) return MockResponse().setBody("""["usd","eur","inr","eth","btc"]""")
                val vs = url.queryParameter("vs_currencies").orEmpty().split(',')
                val bySymbol = url.queryParameter("symbols")?.split(',')
                val wanted = bySymbol?.filter { it in coins && it !in ids } ?: url.queryParameter("ids").orEmpty().split(',').filter { it in ids }
                val body = wanted.joinToString(",", "{", "}") { coin ->
                    "\"$coin\":" + coins.getValue(coin).filterKeys { it in vs }.entries.joinToString(",", "{", "}") { (k, v) -> "\"$k\":$v" }
                }
                return MockResponse().setBody(body)
            }
        }
        server.start()
        try {
            val config = ToolNetworkConfigProvider { ToolNetworkConfig(coinGeckoApiKey = "secret", coinGeckoBaseUrl = server.url("v3").toString().trimEnd('/')) }
            block(CoinGeckoExchangeRates(OkHttpClient(), config), server)
        } finally { server.shutdown() }
    }

    @Test fun coinGeckoAcceptsTickersAsTheModelWritesThem() = coinGecko { rates, server ->
        assertEquals("2000", rates.rate("ETH", "USD").rate)
        assertEquals("secret", server.takeRequest().getHeader("x-cg-demo-api-key"))
        assertEquals("eth,usd", server.takeRequest().requestUrl?.queryParameter("symbols"))
    }

    @Test fun coinGeckoFallsBackToIds() = coinGecko { rates, _ ->
        assertEquals("2000", rates.rate("ethereum", "usd").rate)
    }

    @Test fun coinGeckoInvertsWhenTheBaseIsACurrency() = coinGecko { rates, _ ->
        assertEquals(java.math.BigDecimal("1").divide(java.math.BigDecimal("1800"), java.math.MathContext.DECIMAL128).stripTrailingZeros().toPlainString(),
            rates.rate("EUR", "ETH").rate)
        assertEquals("2000", rates.rate("ETH", "USDC").rate) // USDC is not a quote currency: 1 / (USDC in ETH)
    }

    @Test fun coinGeckoCrossesTwoCoinsThroughUsd() = coinGecko { rates, _ ->
        assertEquals("2.5", rates.rate("LINK", "UNI").rate)
    }

    @Test fun coinGeckoConvertsTwoCurrenciesThroughEth() = coinGecko { rates, _ ->
        assertEquals("100", rates.rate("EUR", "INR").rate)
    }

    @Test fun coinGeckoHandlesEtherUnits() = coinGecko { rates, _ ->
        assertEquals("0.000002", rates.rate("GWEI", "USD").rate)
        assertEquals("1000000000", rates.rate("ETH", "GWEI").rate)
        assertEquals("1000000000", rates.rate("gwei", "wei").rate)
    }

    @Test fun coinGeckoNamesAnUnknownAsset() = coinGecko { rates, _ ->
        val error = try { rates.rate("NOTACOIN", "USD"); null } catch (e: com.ethereumagent.tools.contract.ToolException) { e }
        assertEquals("ASSET_NOT_FOUND", error?.code)
        assertTrue(error?.message.orEmpty().contains("NOTACOIN"))
    }
}
