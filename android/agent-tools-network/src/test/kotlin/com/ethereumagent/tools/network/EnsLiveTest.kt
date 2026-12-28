package com.ethereumagent.tools.network

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Hits mainnet; runs only with -DliveEns=true. */
class EnsLiveTest {
    @Test fun resolvesRealNames() = runBlocking {
        assumeTrue(System.getProperty("liveEns") == "true")
        val rpc = JsonRpcClient(OkHttpClient(), ToolNetworkConfigProvider { ToolNetworkConfig(mapOf(1L to "https://gateway.tenderly.co/public/mainnet")) })
        val ens = EnsResolver(rpc)
        assertEquals("0xd8da6bf26964af9d7eed9e03e53415d37aa96045", ens.resolve("vitalik.eth")?.lowercase())
        assertNull(ens.resolve("thisnamedoesnotexist-zz91x.eth"))
    }
}
