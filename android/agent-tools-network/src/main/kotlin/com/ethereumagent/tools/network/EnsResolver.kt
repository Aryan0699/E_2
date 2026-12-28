package com.ethereumagent.tools.network

import com.ethereumagent.tools.core.EnsPort
import java.math.BigInteger
import kotlinx.serialization.json.*
import org.bouncycastle.jcajce.provider.digest.Keccak

class EnsResolver(
    private val rpc: JsonRpcClient,
    private val chainId: Long = 1,
) : EnsPort {
    override suspend fun resolve(name: String): String? {
        val normalized = name.trim().lowercase()
        if (!normalized.contains('.') || normalized.any { it.code !in 33..126 }) return null
        val node = namehash(normalized)
        val resolverResult = rpc.call(chainId, "eth_call", buildJsonArray {
            add(buildJsonObject { put("to", REGISTRY); put("data", "0x0178b8bf${node.toHex()}") }); add("latest")
        }).jsonPrimitive.content
        val resolver = addressFromWord(resolverResult) ?: return null
        val addressResult = rpc.call(chainId, "eth_call", buildJsonArray {
            add(buildJsonObject { put("to", resolver); put("data", "0x3b3b57de${node.toHex()}") }); add("latest")
        }).jsonPrimitive.content
        return addressFromWord(addressResult)
    }

    private fun namehash(name: String): ByteArray {
        var node = ByteArray(32)
        name.split('.').asReversed().forEach { label ->
            val labelHash = Keccak.Digest256().digest(label.toByteArray())
            node = Keccak.Digest256().digest(node + labelHash)
        }
        return node
    }

    private fun addressFromWord(raw: String): String? {
        if (!Regex("^0x[0-9a-fA-F]{64}$").matches(raw)) return null
        val address = raw.takeLast(40)
        return if (BigInteger(address, 16) == BigInteger.ZERO) null else "0x$address"
    }

    private fun ByteArray.toHex() = joinToString("") { "%02x".format(it.toInt() and 255) }

    private companion object { const val REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e" }
}
