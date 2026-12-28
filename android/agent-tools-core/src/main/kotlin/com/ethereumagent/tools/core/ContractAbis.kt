package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolException
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.json.*

/**
 * The standard ERC-20 interface (EIP-20). get_abi falls back to it for registered tokens when the
 * explorer is not configured or cannot answer, so token calls never depend on an Etherscan key.
 */
internal val ERC20_ABI: JsonArray = Json.parseToJsonElement(
    """
    [
      {"type":"function","name":"name","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"string"}]},
      {"type":"function","name":"symbol","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"string"}]},
      {"type":"function","name":"decimals","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint8"}]},
      {"type":"function","name":"totalSupply","stateMutability":"view","inputs":[],"outputs":[{"name":"","type":"uint256"}]},
      {"type":"function","name":"balanceOf","stateMutability":"view","inputs":[{"name":"owner","type":"address"}],"outputs":[{"name":"","type":"uint256"}]},
      {"type":"function","name":"allowance","stateMutability":"view","inputs":[{"name":"owner","type":"address"},{"name":"spender","type":"address"}],"outputs":[{"name":"","type":"uint256"}]},
      {"type":"function","name":"transfer","stateMutability":"nonpayable","inputs":[{"name":"to","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"name":"","type":"bool"}]},
      {"type":"function","name":"approve","stateMutability":"nonpayable","inputs":[{"name":"spender","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"name":"","type":"bool"}]},
      {"type":"function","name":"transferFrom","stateMutability":"nonpayable","inputs":[{"name":"from","type":"address"},{"name":"to","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"name":"","type":"bool"}]}
    ]
    """.trimIndent(),
).jsonArray

/** One ABI function, as build_smart_txn needs it. */
internal data class AbiFunction(val name: String, val inputTypes: List<String>, val outputTypes: List<String>, val payable: Boolean) {
    val signature: String get() = "$name(${inputTypes.joinToString(",")})"
}

/**
 * ABIs fetched by get_abi in a chat, keyed by chain and the called contract's address. build_smart_txn
 * only encodes calls to functions found here, so every call is built from the contract's real ABI.
 * In memory: after a restart the agent simply calls get_abi again.
 */
internal class SessionAbiCache(private val maxEntries: Int = 256) {
    private val entries = ConcurrentHashMap<String, List<AbiFunction>>()

    private fun key(context: ToolCallContext, chainId: Long, address: String) =
        "${context.userId}|${context.chatSessionId}|$chainId|${address.lowercase()}"

    fun put(context: ToolCallContext, chainId: Long, address: String, functions: List<AbiFunction>) {
        if (entries.size >= maxEntries) entries.clear()
        entries[key(context, chainId, address)] = functions
    }

    fun get(context: ToolCallContext, chainId: Long, address: String): List<AbiFunction>? = entries[key(context, chainId, address)]
}

/** Every function of a JSON ABI, with canonical Solidity types (tuples expanded from their components). */
internal fun abiFunctions(abi: JsonArray): List<AbiFunction> = abi.mapNotNull { it as? JsonObject }
    .filter { it["type"]?.jsonPrimitive?.contentOrNull == "function" }
    .mapNotNull { item ->
        val name = item["name"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        val mutability = item["stateMutability"]?.jsonPrimitive?.contentOrNull
        val payable = mutability == "payable" || item["payable"]?.jsonPrimitive?.booleanOrNull == true
        runCatching {
            AbiFunction(name, params(item["inputs"]), params(item["outputs"]), payable)
        }.getOrNull()
    }

private fun params(element: JsonElement?): List<String> =
    (element as? JsonArray).orEmpty().map { canonicalType(it.jsonObject) }

private fun canonicalType(param: JsonObject): String {
    val type = param["type"]?.jsonPrimitive?.contentOrNull ?: error("missing type")
    val canonical = if (type.startsWith("tuple")) {
        val components = (param["components"] as? JsonArray).orEmpty().map { canonicalType(it.jsonObject) }
        "(" + components.joinToString(",") + ")" + type.removePrefix("tuple")
    } else type
    return AbiCodec.parseType(canonical).canonical // validates and normalizes (uint → uint256)
}

/**
 * Picks the ABI function build_smart_txn encodes: by name, then by the caller's input_types if given,
 * else by parameter count. Overloads that stay ambiguous must be disambiguated with input_types.
 */
internal fun selectAbiFunction(functions: List<AbiFunction>, name: String, inputTypes: List<String>?, parameterCount: Int): AbiFunction {
    val named = functions.filter { it.name == name }
    if (named.isEmpty()) throw ToolException("FUNCTION_NOT_FOUND", "The contract's ABI has no function named $name.")
    val matches = if (inputTypes != null) {
        val wanted = try { inputTypes.map { AbiCodec.parseType(it).canonical } } catch (error: Exception) {
            throw ToolException("INVALID_FUNCTION_SIGNATURE", "The function signature is invalid.", cause = error)
        }
        named.filter { it.inputTypes == wanted }
    } else named.filter { it.inputTypes.size == parameterCount }
    return when (matches.size) {
        1 -> matches.single()
        0 -> throw ToolException(
            "FUNCTION_NOT_FOUND",
            "No $name overload in the contract's ABI takes these parameters. Available: ${named.joinToString { it.signature }}.",
        )
        else -> throw ToolException(
            "INVALID_FUNCTION_SIGNATURE",
            "$name is overloaded; pass input_types to choose one of: ${matches.joinToString { it.signature }}.",
        )
    }
}
