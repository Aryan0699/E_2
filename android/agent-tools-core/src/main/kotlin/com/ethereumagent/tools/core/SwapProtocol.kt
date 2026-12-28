package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolException
import java.math.BigDecimal
import java.math.BigInteger
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

private const val ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
private val BPS = BigInteger.valueOf(10_000)
private val SYMBOL = Regex("[A-Za-z0-9]{1,20}")
private val AMOUNT = Regex("(0|[1-9][0-9]*)(\\.[0-9]+)?")
private val FEES = listOf(500, 3000, 10000)

internal data class SwapToken(val symbol: String, val address: String, val decimals: Int)
internal data class SwapDeployment(val factory: String, val quoter: String, val router: String, val tokens: List<SwapToken>) {
    fun token(symbol: String): SwapToken = tokens.firstOrNull { it.symbol == symbol }
        ?: throw ToolException("ASSET_NOT_FOUND", "The token is not registered on this network.")
}

internal fun swapDeploymentOrNull(chainId: Long): SwapDeployment? = when (chainId) {
    1L -> mainnet
    11_155_111L -> sepolia
    else -> null
}

internal fun swapDeployment(chainId: Long): SwapDeployment = swapDeploymentOrNull(chainId)
    ?: throw ToolException("ASSET_NOT_FOUND", "Uniswap V3 swaps are unavailable on this network.")

internal fun registeredTokenAddress(symbol: String, chainId: Long): String? =
    swapDeploymentOrNull(chainId)?.tokens?.firstOrNull { it.symbol.equals(symbol, true) }?.address

internal fun isRegisteredTokenSymbol(symbol: String): Boolean =
    listOf(mainnet, sepolia).any { deployment -> deployment.tokens.any { it.symbol.equals(symbol, true) } }

private val mainnet = SwapDeployment(
    "0x1f98431c8ad98523631ae4a59f267346ea31f984",
    "0x61ffe014ba17989e743c5f6cb21bf9697530b21e",
    "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
    listOf(
        SwapToken("WETH", "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", 18),
        SwapToken("USDC", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 6),
        SwapToken("LINK", "0x514910771af9ca656af840dff83e8264ecf986ca", 18),
        SwapToken("DAI", "0x6b175474e89094c44da98b954eedeac495271d0f", 18),
        SwapToken("USDT", "0xdac17f958d2ee523a2206206994597c13d831ec7", 6),
        SwapToken("UNI", "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", 18),
    ),
)

private val sepolia = SwapDeployment(
    "0x0227628f3f023bb0b980b67d528571c95c6dac1c",
    "0xed1f6473345f45b75f8179591dd5ba1888cf2fb3",
    "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e",
    listOf(
        SwapToken("WETH", "0xfff9976782d46cc05630d1f6ebab18b2324d6b14", 18),
        SwapToken("USDC", "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", 6),
        SwapToken("LINK", "0x779877a7b0d9e8603169ddbd7836e478b4624789", 18),
    ),
)

@Serializable
data class SwapRequest(
    val tokenIn: String,
    val tokenOut: String,
    val amountIn: String,
    val slippageBps: Int,
) {
    internal val native: Boolean get() = tokenIn == "ETH"
    internal fun input(deployment: SwapDeployment) = deployment.token(if (native) "WETH" else tokenIn)
    internal fun output(deployment: SwapDeployment) = deployment.token(tokenOut)
}

@Serializable
data class SwapQuote(
    val request: SwapRequest,
    val quotedAmountOut: String,
    val minimumAmountOut: String,
    val poolFee: Int,
    val quoteBlock: String,
)

@Serializable
enum class ContractOperation { APPROVAL, SWAP, REVOCATION }

/** Host-created binding to the audited, chain-specific calldata. */
@Serializable
data class ContractAction(
    val operation: ContractOperation,
    val token: String,
    val amount: String,
    val quote: SwapQuote? = null,
)

@Serializable
data class SwapMeasurement(
    val amountOut: String,
    val slippagePercent: String,
    val priceQuote: Boolean = false,
)

data class ContractReview(
    val operation: ContractOperation,
    val token: String,
    val amount: String,
    val spender: String,
    val inputSymbol: String? = null,
    val outputSymbol: String? = null,
    val quotedOutput: String? = null,
    val minimumOutput: String? = null,
    val simulatedOutput: String? = null,
    val slippagePercent: String? = null,
    val limitPercent: String? = null,
    val priceQuote: Boolean = false,
    val revertReason: String? = null,
    val maxGasWei: String? = null,
)

internal fun swapSymbol(raw: String, field: String): String =
    raw.trim().takeIf(SYMBOL::matches)?.uppercase(Locale.ROOT)
        ?: invalid("Use a token symbol with 1 to 20 letters or digits.", field)

internal fun swapUnits(raw: String, decimals: Int): BigInteger {
    val amount = raw.trim()
    if (amount.length > 256 || !AMOUNT.matches(amount)) invalid("Use a positive decimal amount.", "amountIn")
    if (amount.substringAfter('.', "").length > decimals) invalid("The amount has too many decimal places for this token.", "amountIn")
    return BigDecimal(amount).movePointRight(decimals).toBigIntegerExact().also {
        if (it.signum() <= 0 || it.bitLength() > 256) invalid("The amount is outside the token amount range.", "amountIn")
    }
}

internal fun formatSwapUnits(amount: String, decimals: Int): String =
    BigDecimal(BigInteger(amount), decimals).stripTrailingZeros().toPlainString()

internal fun minimumOutput(quoted: BigInteger, limit: Int): BigInteger = quoted * (BPS - limit.toBigInteger()) / BPS

internal fun exceedsSlippage(quoted: BigInteger, actual: BigInteger, limit: Int): Boolean =
    (quoted - actual) * BPS > quoted * limit.toBigInteger()

internal fun swapMeasurement(quoted: BigInteger, actual: BigInteger, priceQuote: Boolean = false) = SwapMeasurement(
    actual.toString(),
    BigDecimal((quoted - actual).max(BigInteger.ZERO) * BigInteger.valueOf(100))
        .divide(BigDecimal(quoted), 6, java.math.RoundingMode.CEILING).stripTrailingZeros().toPlainString(),
    priceQuote,
)

internal fun approvalStep(chainId: Long, tokenIn: String, amount: String, revoke: Boolean = false): ProposalStep {
    val deployment = swapDeployment(chainId)
    val token = deployment.token(tokenIn)
    val data = AbiCodec.encodeCall("approve", listOf("address", "uint256"), listOf(deployment.router, amount))
    val operation = if (revoke) ContractOperation.REVOCATION else ContractOperation.APPROVAL
    return ProposalStep(1, "contract_call", token.address, "0", data, ContractAction(operation, tokenIn, amount))
}

internal fun swapStep(chainId: Long, owner: String, quote: SwapQuote, diagnostic: Boolean = false): ProposalStep {
    val request = quote.request
    val deployment = swapDeployment(chainId)
    val input = request.input(deployment)
    val output = request.output(deployment)
    val parameters = JsonArray(
        listOf(input.address, output.address, quote.poolFee.toString(), owner, request.amountIn,
            if (diagnostic) "0" else quote.minimumAmountOut, "0").map(::JsonPrimitive),
    ).toString()
    val swap = AbiCodec.encodeCall(
        "exactInputSingle", listOf("(address,address,uint24,address,uint256,uint256,uint160)"), listOf(parameters),
    )
    val data = if (request.native) {
        val refund = AbiCodec.encodeCall("refundETH", emptyList(), emptyList())
        AbiCodec.encodeCall("multicall", listOf("bytes[]"), listOf(JsonArray(listOf(JsonPrimitive(swap), JsonPrimitive(refund))).toString()))
    } else swap
    return ProposalStep(
        1, "contract_call", deployment.router, if (request.native) request.amountIn else "0",
        data, ContractAction(ContractOperation.SWAP, request.tokenIn, request.amountIn, quote),
    )
}

internal fun contractBindingValid(chainId: Long, owner: String, step: ProposalStep): Boolean {
    val action = step.contract ?: return false
    val expected = when (action.operation) {
        ContractOperation.APPROVAL -> {
            if (action.amount.toBigIntegerOrNull()?.signum() != 1) return false
            approvalStep(chainId, action.token, action.amount)
        }
        ContractOperation.REVOCATION -> approvalStep(chainId, action.token, "0", revoke = true)
        ContractOperation.SWAP -> {
            val quote = action.quote ?: return false
            val request = quote.request
            val deployment = swapDeployment(chainId)
            val quoted = quote.quotedAmountOut.toBigIntegerOrNull()?.takeIf { it.signum() > 0 } ?: return false
            if (request.slippageBps !in 1..500 || quote.poolFee !in FEES ||
                request.input(deployment).address == request.output(deployment).address ||
                request.amountIn.toBigIntegerOrNull()?.signum() != 1 ||
                quote.minimumAmountOut != minimumOutput(quoted, request.slippageBps).toString() ||
                quote.minimumAmountOut == "0") return false
            swapStep(chainId, owner, quote)
        }
    }
    return expected == step
}

internal data class SwapBlock(val number: String, val hash: String) {
    val rpcTag get() = buildJsonObject { put("blockHash", hash); put("requireCanonical", true) }
}

internal class SwapChain(private val rpc: ChainReadPort, private val chainId: Long) {
    val deployment = swapDeployment(chainId)

    suspend fun latestBlock(): SwapBlock {
        if (rpcQuantity(rpc.call(chainId, "eth_chainId", JsonArray(emptyList()))) != chainId.toBigInteger()) {
            throw ToolException("UPSTREAM_ERROR", "The RPC network differs from the swap network.")
        }
        val block = rpc.call(chainId, "eth_getBlockByNumber", JsonArray(listOf(JsonPrimitive("latest"), JsonPrimitive(false))))
            as? JsonObject ?: upstreamSwap()
        val hash = block.text("hash")?.takeIf(HASH::matches) ?: upstreamSwap()
        return SwapBlock(rpcQuantity(block["number"]).toString(), hash)
    }

    suspend fun code(address: String, block: SwapBlock): String =
        (rpc.call(chainId, "eth_getCode", JsonArray(listOf(JsonPrimitive(address), block.rpcTag))) as? JsonPrimitive)
            ?.contentOrNull ?: upstreamSwap()

    suspend fun balance(owner: String, request: SwapRequest, block: SwapBlock): BigInteger =
        if (request.native) rpcQuantity(rpc.call(chainId, "eth_getBalance", JsonArray(listOf(JsonPrimitive(owner), block.rpcTag))))
        else uintCall(request.input(deployment).address, "balanceOf", listOf("address"), listOf(owner), block)

    suspend fun allowance(owner: String, token: SwapToken, block: SwapBlock): BigInteger =
        uintCall(token.address, "allowance", listOf("address", "address"), listOf(owner, deployment.router), block)

    suspend fun quote(request: SwapRequest, block: SwapBlock): SwapQuote {
        val pair = listOf(request.input(deployment).address, request.output(deployment).address)
        var best: Pair<Int, BigInteger>? = null
        for (fee in FEES) {
            val pool = read(deployment.factory, "getPool", listOf("address", "address", "uint24"), pair + fee.toString(), block)
            val address = AbiCodec.decode(listOf("address"), pool)[0].jsonPrimitive.content
            if (address.equals(ZERO_ADDRESS, true)) continue
            val output = try {
                quoteAtFee(request, fee, block)
            } catch (e: ToolException) {
                if (e.code != "UPSTREAM_ERROR") throw e
                continue
            }
            if (output.signum() > 0 && (best == null || output > best.second)) best = fee to output
        }
        val (fee, amount) = best ?: throw ToolException("UPSTREAM_ERROR", "No Uniswap V3 pool could quote this swap.")
        val minimum = minimumOutput(amount, request.slippageBps)
        if (minimum.signum() <= 0) invalid("The minimum output rounds to zero.", "amountIn")
        return SwapQuote(request, amount.toString(), minimum.toString(), fee, block.number)
    }

    suspend fun quoteAtFee(request: SwapRequest, fee: Int, block: SwapBlock): BigInteger {
        val args = JsonArray(listOf(
            request.input(deployment).address, request.output(deployment).address, request.amountIn, fee.toString(), "0",
        ).map(::JsonPrimitive)).toString()
        val data = read(
            deployment.quoter, "quoteExactInputSingle", listOf("(address,address,uint256,uint24,uint160)"), listOf(args), block,
        )
        return AbiCodec.decode(listOf("uint256", "uint160", "uint32", "uint256"), data)[0].jsonPrimitive.content.toBigInteger()
    }

    private suspend fun uintCall(to: String, name: String, types: List<String>, args: List<String>, block: SwapBlock) =
        AbiCodec.decode(listOf("uint256"), read(to, name, types, args, block))[0].jsonPrimitive.content.toBigInteger()

    private suspend fun read(to: String, name: String, types: List<String>, args: List<String>, block: SwapBlock): String {
        val data = AbiCodec.encodeCall(name, types, args)
        return (rpc.call(chainId, "eth_call", JsonArray(listOf(buildJsonObject {
            put("to", to)
            put("data", data)
        }, block.rpcTag))) as? JsonPrimitive)?.contentOrNull ?: upstreamSwap()
    }

    suspend fun receipt(hash: String, owner: String, step: ProposalStep): SwapReceipt? {
        val receipt = when (val result = rpc.call(chainId, "eth_getTransactionReceipt", JsonArray(listOf(JsonPrimitive(hash))))) {
            JsonNull -> return null
            is JsonObject -> result
            else -> upstreamSwap()
        }
        val transaction = rpc.call(chainId, "eth_getTransactionByHash", JsonArray(listOf(JsonPrimitive(hash))))
            as? JsonObject ?: return null
        val blockHash = receipt.text("blockHash")?.takeIf(HASH::matches) ?: return null
        if (!receipt.text("transactionHash").equals(hash, true) ||
            !transaction.text("hash").equals(hash, true) ||
            !blockHash.equals(transaction.text("blockHash"), true) ||
            !transaction.text("from").equals(owner, true) || !transaction.text("to").equals(step.to, true) ||
            !transaction.text("input").equals(step.data, true) || rpcQuantity(transaction["value"]) != step.value.toBigInteger()
        ) return SwapReceipt.MISMATCH
        val blockTag = rpcQuantity(receipt["blockNumber"]).hexQuantity()
        val block = rpc.call(chainId, "eth_getBlockByNumber", JsonArray(listOf(JsonPrimitive(blockTag), JsonPrimitive(false))))
            as? JsonObject ?: return null
        if (!blockHash.equals(block.text("hash"), true)) return null
        return when (rpcQuantity(receipt["status"])) {
            BigInteger.ONE -> SwapReceipt.CONFIRMED
            BigInteger.ZERO -> SwapReceipt.REVERTED
            else -> upstreamSwap()
        }
    }
}

internal enum class SwapReceipt { CONFIRMED, REVERTED, MISMATCH }

internal suspend fun <T> swapRpc(block: suspend () -> T): T = try {
    block()
} catch (e: CancellationException) {
    throw e
} catch (e: ToolException) {
    if (e.code in setOf("INVALID_INPUT", "ASSET_NOT_FOUND", "INTERNAL_ERROR", "UPSTREAM_ERROR")) throw e
    throw ToolException("UPSTREAM_ERROR", "The swap chain read failed.", cause = e)
} catch (e: Exception) {
    throw ToolException("UPSTREAM_ERROR", "The swap chain read failed.", cause = e)
}

internal fun upstreamSwap(): Nothing = throw ToolException("UPSTREAM_ERROR", "The swap RPC returned invalid data.")

internal fun rpcQuantity(value: JsonElement?): BigInteger {
    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    return text?.takeIf { Regex("0x[0-9a-fA-F]+").matches(it) }?.drop(2)?.toBigIntegerOrNull(16) ?: upstreamSwap()
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
