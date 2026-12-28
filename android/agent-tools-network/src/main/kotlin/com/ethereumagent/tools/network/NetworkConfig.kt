package com.ethereumagent.tools.network

data class ToolNetworkConfig(
    val rpcUrls: Map<Long, String> = emptyMap(),
    val etherscanApiKey: String? = null,
    val coinGeckoApiKey: String? = null,
    val etherscanBaseUrl: String = "https://api.etherscan.io/v2/api",
    val coinGeckoBaseUrl: String = "https://api.coingecko.com/api/v3",
    val timeoutMs: Long = 10_000,
) {
    companion object {
        fun fromSettings(sepoliaRpc: String, mainnetRpc: String, etherscanKey: String, coinGeckoKey: String) =
            ToolNetworkConfig(
                rpcUrls = buildMap {
                    sepoliaRpc.trim().takeIf { it.isNotEmpty() }?.let { put(11_155_111L, it) }
                    mainnetRpc.trim().takeIf { it.isNotEmpty() }?.let { put(1L, it) }
                },
                etherscanApiKey = etherscanKey.trim().ifEmpty { null },
                coinGeckoApiKey = coinGeckoKey.trim().ifEmpty { null },
            )
    }
}

fun interface ToolNetworkConfigProvider { fun current(): ToolNetworkConfig }
