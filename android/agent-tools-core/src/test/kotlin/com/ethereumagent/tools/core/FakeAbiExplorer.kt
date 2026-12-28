package com.ethereumagent.tools.core

/** An explorer that serves one ABI for every address (source lookups are unsupported). */
internal class FakeAbiExplorer(private val abi: String = ERC20_ABI.toString()) : ExplorerPort {
    val abiRequests = mutableListOf<String>()
    override suspend fun source(address: String, chainId: Long): ExplorerSource = error("unused")
    override suspend fun abi(address: String, chainId: Long): String { abiRequests += address; return abi }
}
