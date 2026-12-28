package com.ethereumagent.simulator.rpc

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.PinnedBlock
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.contract.SimulatorStage
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.ForkChainStateProvider
import com.ethereumagent.simulator.core.ForkStateReader
import com.ethereumagent.simulator.core.SimulatorLogger
import com.ethereumagent.simulator.core.SnapshotAccount
import java.math.BigInteger
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class RpcChainStateProvider internal constructor(
    private val baseClient: OkHttpClient,
) : ForkChainStateProvider {
    constructor() : this(OkHttpClient())

    override suspend fun fetchSnapshot(intent: ExecutionIntent, config: SimulatorConfig): ChainSnapshot =
        fetch(intent, config, null)

    override suspend fun fetchPinnedSnapshot(
        intent: ExecutionIntent,
        config: SimulatorConfig,
        original: ChainSnapshot,
    ): ChainSnapshot = fetch(intent, config, original)

    override fun forkReader(config: SimulatorConfig, block: PinnedBlock): ForkStateReader {
        val rpc = client(config)
        val pinned = buildJsonObject {
            put("blockHash", block.hash)
            put("requireCanonical", true)
        }
        return ForkStateReader { method, key, slot ->
            runInterruptible(Dispatchers.IO) {
                val result = when (method) {
                    "eth_getBalance", "eth_getTransactionCount", "eth_getCode", "eth_getStorageAt" ->
                        rpc.call(method, buildJsonArray {
                            add(JsonPrimitive(key))
                            slot?.let { add(JsonPrimitive(it)) }
                            add(pinned)
                        }).stringResult("Fork state is missing")
                    "eth_getBlockByNumber" -> rpc.call(method, buildJsonArray {
                        add(JsonPrimitive(key))
                        add(JsonPrimitive(false))
                    }).objectResult("Historical fork block is missing").requiredString("hash", "Block hash is missing")
                    else -> throw stateRead("Unsupported fork read", false)
                }
                val valid = when (method) {
                    "eth_getBalance", "eth_getTransactionCount" -> QUANTITY.matches(result)
                    "eth_getBlockByNumber", "eth_getStorageAt" -> HASH.matches(result)
                    else -> result.length % 2 == 0 && HEX_DATA.matches(result)
                }
                if (!valid) throw stateRead("Invalid fork state", false)
                result
            }
        }
    }

    private fun client(config: SimulatorConfig) = JsonRpcClient(
        baseClient.newBuilder().callTimeout(config.rpcTimeoutMs, TimeUnit.MILLISECONDS).build(),
        config.rpcUrl,
    )

    private suspend fun fetch(
        intent: ExecutionIntent,
        config: SimulatorConfig,
        original: ChainSnapshot?,
    ): ChainSnapshot = withContext(Dispatchers.IO) {
        val client = baseClient.newBuilder()
            .connectTimeout(config.rpcTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(config.rpcTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(config.rpcTimeoutMs, TimeUnit.MILLISECONDS)
            .callTimeout(config.rpcTimeoutMs, TimeUnit.MILLISECONDS)
            .build()
        val rpc = JsonRpcClient(client, config.rpcUrl)

        val attempts = if (original == null) 2 else 1
        repeat(attempts) { attempt ->
            SimulatorLogger.d(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-02", "readSnapshot attempt ${attempt + 1}")
            val candidate = readSnapshot(rpc, intent, config, original)
            val confirmation = rpc.call("eth_getBlockByNumber", JsonArray(listOf(JsonPrimitive(toHex(candidate.pinnedBlock.number)), JsonPrimitive(false))))
                .objectResult("Pinned block is no longer available")
            val confirmedHash = confirmation.requiredString("hash", "Pinned block hash is missing")
            if (confirmedHash.equals(candidate.pinnedBlock.hash, ignoreCase = true)) {
                return@withContext candidate
            }
            SimulatorLogger.w(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-WARN1", "reorg detected on attempt ${attempt + 1}")
            if (attempt == attempts - 1) throw stateRead("Pinned state changed while it was being read", true)
        }
        throw stateRead("Pinned state could not be stabilized", true)
    }

    private fun readSnapshot(
        rpc: JsonRpcClient,
        intent: ExecutionIntent,
        config: SimulatorConfig,
        original: ChainSnapshot?,
    ): ChainSnapshot {
        SimulatorLogger.d(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-05", "checking eth_chainId")
        val chainId = parseHex(rpc.call("eth_chainId").stringResult("Chain id is missing"), "chain id").longValueExactOrNull()
            ?: throw unsupported("Chain id is unsupported")
        if (chainId != config.expectedChainId || chainId != intent.chainId) {
            SimulatorLogger.e(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-ERR1", "CHAIN_MISMATCH")
            throw SimulatorException(
                SimulatorErrorCode.CHAIN_MISMATCH,
                SimulatorStage.SNAPSHOT,
                false,
                "RPC chain does not match the intent",
            )
        }
        if (chainId != 1L && chainId != 11_155_111L) throw unsupported("Chain is unsupported")

        SimulatorLogger.d(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-07", "fetching latest block header")
        val blockTag = original?.pinnedBlock?.number?.let(::toHex) ?: "latest"
        val block = rpc.call("eth_getBlockByNumber", JsonArray(listOf(JsonPrimitive(blockTag), JsonPrimitive(false))))
            .objectResult("Snapshot block is unavailable")
        val blockNumberHex = block.requiredString("number", "Block number is missing")
        val blockNumber = parseHex(blockNumberHex, "block number").toString()
        val blockHash = block.requiredString("hash", "Block hash is missing").requireHash("block hash")
        if (original != null && (original.pinnedBlock.number != blockNumber || !original.pinnedBlock.hash.equals(blockHash, true))) {
            throw stateRead("Pinned replay block changed", true)
        }
        val timestamp = parseHex(block.requiredString("timestamp", "Block timestamp is missing"), "block timestamp").toString()
        val gasLimit = parseHex(block.requiredString("gasLimit", "Block gas limit is missing"), "block gas limit").toString()
        val baseFee = parseHex(block.requiredString("baseFeePerGas", "Block base fee is missing"), "block base fee").toString()
        val beneficiary = (block["miner"] ?: block["beneficiary"])?.jsonPrimitive?.contentOrNull
            ?.takeIf { ADDRESS.matches(it) }
            ?: throw stateRead("Block beneficiary is missing", false)
        val prevrandao = (block["prevRandao"] ?: block["mixHash"])
            ?.takeUnless { it is JsonNull }
            ?.jsonPrimitive?.contentOrNull
            ?.takeIf { HASH.matches(it) }

        val addresses = buildList {
            add(intent.account.address)
            intent.steps.mapTo(this) { it.to }
        }.distinctBy(String::lowercase)
        val cached = original?.accounts.orEmpty().associateBy { it.address.lowercase() }
        val accounts = addresses.map { address ->
            cached[address.lowercase()]?.let { return@map it }
            val params = JsonArray(listOf(JsonPrimitive(address), JsonPrimitive(blockNumberHex)))
            val balance = parseHex(rpc.call("eth_getBalance", params).stringResult("Account balance is missing"), "account balance").toString()
            val nonce = parseHex(rpc.call("eth_getTransactionCount", params).stringResult("Account nonce is missing"), "account nonce").toString()
            val code = rpc.call("eth_getCode", params).stringResult("Account code is missing")
            if (code.length % 2 != 0 || !HEX_DATA.matches(code)) throw stateRead("Account code is invalid", false)
            SnapshotAccount(address.lowercase(), balance, nonce, code.lowercase())
        }
        val sender = accounts.first()
        // An EIP-7702-delegated EOA still signs its own transactions; revm accepts it as a caller (EIP-3607).
        if (!isEmptyCode(sender.code) && !isDelegationDesignator(sender.code)) {
            SimulatorLogger.e(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-ERR2", "ACCOUNT_NOT_EOA — sender has bytecode")
            throw SimulatorException(
                SimulatorErrorCode.ACCOUNT_NOT_EOA,
                SimulatorStage.SNAPSHOT,
                false,
                "Sender account contains bytecode",
            )
        }
        val byAddress = accounts.associateBy { it.address }
        if (intent.steps.any { it.kind == "native_transfer" && !isEmptyCode(byAddress.getValue(it.to.lowercase()).code) }) {
            SimulatorLogger.e(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-ERR3", "RECIPIENT_NOT_EOA — a recipient account contains bytecode")
            throw SimulatorException(
                SimulatorErrorCode.RECIPIENT_NOT_EOA,
                SimulatorStage.SNAPSHOT,
                false,
                "A recipient account contains bytecode",
            )
        }

        if (intent.steps.any { it.kind == "contract_call" && it.createdByPriorStep == null && isEmptyCode(byAddress.getValue(it.to.lowercase()).code) }) {
            throw stateRead("Contract recipient has no code", false)
        }

        val priority = original?.priorityFeePerGas ?: try {
            parseHex(rpc.call("eth_maxPriorityFeePerGas").stringResult("Priority fee is missing"), "priority fee").toString()
        } catch (error: RpcMethodUnsupported) {
            SimulatorLogger.w(SimulatorLogger.TAG_SNAPSHOT, "DBG-SNP-WARN2", "eth_maxPriorityFeePerGas unsupported — using 0")
            "0"
        }
        val timestampLong = BigInteger(timestamp).longValueExactOrNull()
            ?: throw unsupported("Block timestamp is unsupported")
        val spec = when (chainId) {
            1L -> "OSAKA"
            11_155_111L -> if (timestampLong < SEPOLIA_AMSTERDAM_TIMESTAMP) "OSAKA" else "AMSTERDAM"
            else -> throw unsupported("Chain is unsupported")
        }
        return ChainSnapshot(
            pinnedBlock = PinnedBlock(chainId, blockNumber, blockHash.lowercase(), timestamp, baseFee, spec),
            gasLimit = gasLimit,
            beneficiary = beneficiary.lowercase(),
            prevrandao = prevrandao?.lowercase(),
            priorityFeePerGas = priority,
            accounts = accounts,
        )
    }

    private fun JsonElement.objectResult(message: String): JsonObject = (this as? JsonObject) ?: throw stateRead(message, false)
    private fun JsonElement.stringResult(message: String): String = (this as? JsonPrimitive)?.contentOrNull ?: throw stateRead(message, false)
    private fun JsonObject.requiredString(name: String, message: String): String = this[name]?.jsonPrimitive?.contentOrNull ?: throw stateRead(message, false)

    private fun parseHex(value: String, field: String): BigInteger {
        if (!QUANTITY.matches(value)) throw stateRead("Invalid $field", false)
        return runCatching { BigInteger(value.removePrefix("0x"), 16) }.getOrElse { throw stateRead("Invalid $field", false) }
    }

    private fun String.requireHash(field: String): String = takeIf(HASH::matches) ?: throw stateRead("Invalid $field", false)
    private fun isEmptyCode(value: String): Boolean = value == "0x"

    private fun isDelegationDesignator(value: String): Boolean = DELEGATION_DESIGNATOR.matches(value)
    private fun toHex(decimal: String): String = "0x" + BigInteger(decimal).toString(16)

    private fun unsupported(message: String) = SimulatorException(
        SimulatorErrorCode.UNSUPPORTED_CHAIN,
        SimulatorStage.SNAPSHOT,
        false,
        message,
    )

    private fun BigInteger.longValueExactOrNull(): Long? = runCatching { longValueExact() }.getOrNull()

    private companion object {
        const val SEPOLIA_AMSTERDAM_TIMESTAMP = 1_791_294_816L
        val ADDRESS = Regex("^0x[0-9a-fA-F]{40}$")
        val HASH = Regex("^0x[0-9a-fA-F]{64}$")
        val QUANTITY = Regex("^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$")
        val HEX_DATA = Regex("^0x[0-9a-fA-F]*$")
        val DELEGATION_DESIGNATOR = Regex("^0xef0100[0-9a-f]{40}$")
    }
}

private class JsonRpcClient(
    private val client: OkHttpClient,
    private val endpoint: String,
) {
    private val nextId = AtomicLong(1)

    fun call(method: String, params: JsonArray = buildJsonArray {}): JsonElement {
        val id = nextId.getAndIncrement()
        val payload = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }.toString()
        SimulatorLogger.d(SimulatorLogger.TAG_RPC, "DBG-RPC-01", "id=$id method=$method")
        val request = Request.Builder()
            .url(endpoint)
            .post(payload.toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")
            .build()
        val responseText = try {
            client.newCall(request).execute().use { response ->
                SimulatorLogger.d(SimulatorLogger.TAG_RPC, "DBG-RPC-02", "id=$id method=$method httpStatus=${response.code}")
                if (!response.isSuccessful) throw stateRead("RPC request failed", response.code >= 500)
                response.body?.string() ?: throw stateRead("RPC response was empty", true)
            }
        } catch (error: SimulatorException) {
            throw error
        } catch (_: Throwable) {
            SimulatorLogger.e(SimulatorLogger.TAG_RPC, "DBG-RPC-ERR1", "id=$id method=$method — IO exception")
            throw stateRead("RPC request failed", true)
        }
        val response = runCatching { JSON.parseToJsonElement(responseText).jsonObject }
            .getOrElse { throw stateRead("RPC returned invalid JSON", false) }
        val error = response["error"] as? JsonObject
        if (error != null) {
            val code = (error["code"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()
            SimulatorLogger.w(SimulatorLogger.TAG_RPC, "DBG-RPC-ERR2", "id=$id method=$method — RPC error code=$code")
            if (code == -32601) throw RpcMethodUnsupported()
            throw stateRead("RPC rejected a read request", code == -32000 || code == -32005)
        }
        return response["result"] ?: throw stateRead("RPC result is missing", false)
    }

    private companion object {
        val JSON = Json { ignoreUnknownKeys = true }
        val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}

private fun stateRead(message: String, retryable: Boolean) = SimulatorException(
    SimulatorErrorCode.STATE_READ_FAILED,
    SimulatorStage.SNAPSHOT,
    retryable,
    message,
)

private class RpcMethodUnsupported : RuntimeException()
