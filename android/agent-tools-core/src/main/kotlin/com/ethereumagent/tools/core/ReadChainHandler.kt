package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import java.math.BigInteger
import kotlinx.serialization.json.*

internal val READ_FIELDS = setOf("operation", "chain_id", "contract_address", "block_reference", "action", "include", "abi", "function_name", "args", "address", "transaction_hash", "block_identifier", "include_transactions", "from_block", "to_block", "topics", "max_logs", "slot", "mapping_base_slot", "mapping_keys")

/** Fields that may carry references; `abi`, `include` and the like are structural and never resolved. */
private val READ_REFERENCE_FIELDS = setOf("contract_address", "address", "transaction_hash", "block_identifier", "args", "topics", "slot", "mapping_base_slot", "mapping_keys", "block_reference", "from_block", "to_block")
private val BLOCK_TAGS = setOf("latest", "earliest", "pending", "safe", "finalized")
private val HEX_QUANTITY = Regex("0[xX][0-9a-fA-F]{1,64}")
private val DECIMAL_BLOCK = Regex("[0-9]{1,78}")
private val RELATIVE_BLOCK = Regex("latest-([0-9]{1,78})")

internal suspend fun ToolHandlers.readChain(rawArgs: JsonObject, context: ToolCallContext): ToolOutput {
    rawArgs.rejectUnknown(READ_FIELDS)
    val args = selectorsAsInclude(codec.resolveFields(context, rawArgs, READ_REFERENCE_FIELDS))
    val rpc = ports.chainReads ?: throw ToolException("INTERNAL_ERROR", "Chain reading is not configured.")
    val operation = args.requiredString("operation")
    val chain = args.requiredLong("chain_id").also { if (it <= 0) invalid("chain_id must be positive.", "chain_id") }
    val allowed = when (operation) {
        "contract_read" -> setOf("operation", "chain_id", "contract_address", "block_reference", "action", "abi", "function_name", "args")
        "account_read" -> setOf("operation", "chain_id", "address", "block_reference", "include")
        "transaction_read" -> setOf("operation", "chain_id", "transaction_hash", "include")
        "block_read" -> setOf("operation", "chain_id", "block_identifier", "include_transactions")
        "event_logs" -> setOf("operation", "chain_id", "contract_address", "from_block", "to_block", "topics", "max_logs")
        "storage_read" -> setOf("operation", "chain_id", "contract_address", "block_reference", "action", "slot", "mapping_base_slot", "mapping_keys")
        else -> invalid("operation is not supported.", "operation")
    }
    args.keys.firstOrNull { it !in allowed }?.let {
        invalid("$it is not valid for $operation. $operation accepts: ${(allowed - "operation").sorted().joinToString()}" +
            (INCLUDE_OPTIONS[operation]?.let { options -> "; include takes ${options.sorted().joinToString()}." } ?: "."), it)
    }
    val data = when (operation) {
        "contract_read" -> contractRead(args, chain, rpc, ports.contractReferences)
        "account_read" -> accountRead(args, chain, rpc, ports.contractReferences)
        "transaction_read" -> transactionRead(args, chain, rpc)
        "block_read" -> blockRead(args, chain, rpc)
        "event_logs" -> eventLogs(args, chain, rpc, ports.contractReferences)
        else -> storageRead(args, chain, rpc, ports.contractReferences)
    }
    return ToolOutput.Json(buildJsonObject {
        put("operation", operation); put("chain_id", chain)
        put("data", codec.redactJson(context, data, "read_chain"))
        put("provenance", buildJsonObject { put("source", "json_rpc") })
    })
}

/** What `include` may name per operation (account_read and transaction_read select their data with it). */
private val INCLUDE_OPTIONS = mapOf(
    "account_read" to setOf("balance", "nonce", "code", "code_classification"),
    "transaction_read" to setOf("transaction", "receipt", "confirmations"),
)

/**
 * Models often name what they want with `action` (e.g. account_read with action "balance") because
 * contract_read and storage_read use that field. For an operation that selects with `include`, an
 * `action` whose value(s) are valid include options is the same request: merge it into `include`.
 * Anything else is left as given, so a wrong field is still rejected with the accepted fields named.
 */
private fun selectorsAsInclude(args: JsonObject): JsonObject {
    val options = INCLUDE_OPTIONS[(args["operation"] as? JsonPrimitive)?.contentOrNull] ?: return args
    val action = args["action"] ?: return args
    val wanted = when (action) {
        is JsonPrimitive -> listOfNotNull(action.contentOrNull)
        is JsonArray -> action.map { (it as? JsonPrimitive)?.contentOrNull ?: return args }
        else -> return args
    }
    if (wanted.isEmpty() || wanted.any { it !in options }) return args
    val existing = when (val include = args["include"]) {
        null -> emptyList()
        is JsonArray -> include.map { (it as? JsonPrimitive)?.contentOrNull ?: return args }
        is JsonPrimitive -> listOfNotNull(include.contentOrNull)
        else -> return args
    }
    return JsonObject(args - "action" + ("include" to JsonArray((existing + wanted).distinct().map(::JsonPrimitive))))
}

private suspend fun readAddress(raw: String, field: String, chain: Long, refs: ContractReferenceRepository): String {
    val trimmed = raw.trim()
    if (trimmed.startsWith("0x", ignoreCase = true) && !ADDRESS.matches(trimmed)) invalid("$field is invalid.", field)
    return resolveAddress(trimmed, refs, chain)
}

private data class BlockReference(val value: String, val offset: BigInteger? = null) {
    fun resolve(head: BigInteger?, field: String): String {
        if (offset == null) return if (value == "latest" && head != null) head.hexQuantity() else value
        val number = checkNotNull(head) - offset
        if (number.signum() < 0) invalid("$field points before block zero.", field)
        return number.hexQuantity()
    }
}

private fun parseBlockReference(value: String, field: String): BlockReference {
    val block = value.trim()
    if (block in BLOCK_TAGS) return BlockReference(block)
    RELATIVE_BLOCK.matchEntire(block)?.let { return BlockReference("latest", BigInteger(it.groupValues[1])) }
    val number = when {
        HEX_QUANTITY.matches(block) -> BigInteger(block.substring(2), 16)
        DECIMAL_BLOCK.matches(block) -> BigInteger(block)
        else -> invalid("$field must be a block tag, a block number, or latest-N.", field)
    }
    if (number.bitLength() > 256) invalid("$field is too large.", field)
    return BlockReference(number.hexQuantity())
}

private suspend fun latestBlock(chain: Long, rpc: ChainReadPort): BigInteger {
    val result = rpc.call(chain, "eth_blockNumber", JsonArray(emptyList())) as? JsonPrimitive
    val quantity = result?.takeIf { it.isString }?.content?.takeIf(HEX_QUANTITY::matches)
        ?: throw ToolException("UPSTREAM_ERROR", "The RPC returned an invalid block number.")
    return BigInteger(quantity.substring(2), 16)
}

private suspend fun resolveBlock(value: String, field: String, chain: Long, rpc: ChainReadPort): String {
    val block = parseBlockReference(value, field)
    val head = block.offset?.let { latestBlock(chain, rpc) }
    return block.resolve(head, field)
}

private suspend fun contractRead(args: JsonObject, chain: Long, rpc: ChainReadPort, refs: ContractReferenceRepository): JsonElement {
    val address = readAddress(args.requiredString("contract_address"), "contract_address", chain, refs)
    val block = resolveBlock(args.optionalString("block_reference") ?: "latest", "block_reference", chain, rpc)
    return when (args.optionalString("action") ?: "read_function") {
        "get_bytecode" -> rpc.call(chain, "eth_getCode", buildJsonArray { add(address); add(block) })
        "read_function" -> {
            val abi = args["abi"] as? JsonArray ?: invalid("abi must be an array.", "abi")
            val name = args.requiredString("function_name")
            val function = abi.mapNotNull { it as? JsonObject }.firstOrNull { it["type"]?.jsonPrimitive?.contentOrNull == "function" && it["name"]?.jsonPrimitive?.contentOrNull == name }
                ?: invalid("function_name was not found in abi.", "function_name")
            val inputs = (function["inputs"] as? JsonArray).orEmpty().map { it.jsonObject["type"]!!.jsonPrimitive.content }
            val rawArgs = (args["args"] ?: JsonArray(emptyList())).asStringArray("args")
            val calldata = AbiCodec.encodeCall(name, inputs, rawArgs)
            val result = rpc.call(chain, "eth_call", buildJsonArray { add(buildJsonObject { put("to", address); put("data", calldata) }); add(block) })
            val outputItems = (function["outputs"] as? JsonArray).orEmpty()
            val outputTypes = outputItems.map { abiItemType(it.jsonObject) }
            val decoded = (result as? JsonPrimitive)?.contentOrNull?.let { AbiCodec.decode(outputTypes, it) } ?: JsonArray(emptyList())
            buildJsonObject { put("raw", result); put("decoded", decoded); put("outputs", JsonArray(outputItems)) }
        }
        else -> invalid("action is not supported for contract_read.", "action")
    }
}

private suspend fun accountRead(args: JsonObject, chain: Long, rpc: ChainReadPort, refs: ContractReferenceRepository): JsonElement {
    val address = readAddress(args.requiredString("address"), "address", chain, refs)
    val block = resolveBlock(args.optionalString("block_reference") ?: "latest", "block_reference", chain, rpc)
    val include = parseInclude(args, setOf("balance", "nonce", "code", "code_classification"), setOf("balance", "nonce", "code", "code_classification"))
    var code: JsonElement? = null
    return buildJsonObject {
        if ("balance" in include) put("balance", rpc.call(chain, "eth_getBalance", buildJsonArray { add(address); add(block) }))
        if ("nonce" in include) put("nonce", rpc.call(chain, "eth_getTransactionCount", buildJsonArray { add(address); add(block) }))
        if ("code" in include || "code_classification" in include) code = rpc.call(chain, "eth_getCode", buildJsonArray { add(address); add(block) })
        if ("code" in include) put("code", code!!)
        if ("code_classification" in include) put("code_classification", if ((code as? JsonPrimitive)?.contentOrNull in setOf(null, "0x", "0x0")) "eoa" else "contract")
    }
}

private suspend fun transactionRead(args: JsonObject, chain: Long, rpc: ChainReadPort): JsonElement {
    val hash = args.requiredString("transaction_hash").also { if (!HASH.matches(it)) invalid("transaction_hash is invalid.", "transaction_hash") }
    val include = parseInclude(args, setOf("transaction", "receipt", "confirmations"), setOf("transaction", "receipt"))
    val tx = if ("transaction" in include) rpc.call(chain, "eth_getTransactionByHash", buildJsonArray { add(hash) }) else null
    if (tx is JsonNull) throw ToolException("REFERENCE_NOT_FOUND", "The transaction was not found.")
    return buildJsonObject {
        tx?.let { put("transaction", it) }
        if ("receipt" in include) put("receipt", rpc.call(chain, "eth_getTransactionReceipt", buildJsonArray { add(hash) }))
        if ("confirmations" in include) {
            val block = (tx as? JsonObject)?.get("blockNumber")?.jsonPrimitive?.contentOrNull
            val latest = latestBlock(chain, rpc)
            put("confirmations", if (block == null) JsonPrimitive(0) else JsonPrimitive((latest - BigInteger(block.removePrefix("0x"), 16) + BigInteger.ONE).max(BigInteger.ZERO).toString()))
        }
    }
}

private suspend fun blockRead(args: JsonObject, chain: Long, rpc: ChainReadPort): JsonElement {
    val id = args.optionalString("block_identifier")?.trim() ?: "latest"
    val includeTx = (args["include_transactions"] as? JsonPrimitive)?.booleanOrNull ?: false
    val method = if (HASH.matches(id)) "eth_getBlockByHash" else "eth_getBlockByNumber"
    val block = if (method == "eth_getBlockByHash") id else resolveBlock(id, "block_identifier", chain, rpc)
    val result = rpc.call(chain, method, buildJsonArray { add(block); add(includeTx) })
    if (result is JsonNull) throw ToolException("REFERENCE_NOT_FOUND", "The block was not found.")
    return result
}

private suspend fun eventLogs(args: JsonObject, chain: Long, rpc: ChainReadPort, refs: ContractReferenceRepository): JsonElement {
    val max = if ("max_logs" in args) {
        (args["max_logs"] as? JsonPrimitive)?.intOrNull ?: invalid("max_logs must be an integer.", "max_logs")
    } else 100
    if (max !in 1..1000) invalid("max_logs must be between 1 and 1000.", "max_logs")
    val from = parseBlockReference(args.optionalString("from_block") ?: "latest", "from_block")
    val to = parseBlockReference(args.optionalString("to_block") ?: "latest", "to_block")
    val topics = args["topics"]?.let(::validateLogTopics)
    val address = args.optionalString("contract_address")?.let { readAddress(it, "contract_address", chain, refs) }
    val head = if (from.offset != null || to.offset != null) latestBlock(chain, rpc) else null
    val fromBlock = from.resolve(head, "from_block")
    val toBlock = to.resolve(head, "to_block")
    if (HEX_QUANTITY.matches(fromBlock) && HEX_QUANTITY.matches(toBlock) &&
        BigInteger(fromBlock.substring(2), 16) > BigInteger(toBlock.substring(2), 16)
    ) invalid("from_block must be at or before to_block.", "from_block")
    val filter = buildJsonObject {
        address?.let { put("address", it) }
        put("fromBlock", fromBlock)
        put("toBlock", toBlock)
        topics?.let { put("topics", it) }
    }
    val logs = rpc.call(chain, "eth_getLogs", buildJsonArray { add(filter) }) as? JsonArray ?: throw ToolException("UPSTREAM_ERROR", "The RPC returned invalid logs.")
    // Like a capped query: the first max_logs logs, and whether more matched.
    return buildJsonObject {
        put("logs_count", minOf(logs.size, max))
        put("truncated", logs.size > max)
        put("logs", JsonArray(logs.take(max)))
    }
}

private fun validateLogTopics(value: JsonElement): JsonArray {
    val topics = value as? JsonArray ?: invalid("topics must be an array.", "topics")
    if (topics.size > 4) invalid("topics may contain at most four positions.", "topics")
    fun validTopic(topic: JsonElement): Boolean =
        topic is JsonNull || (topic is JsonPrimitive && topic.isString && HASH.matches(topic.content))
    if (topics.any { if (it is JsonArray) it.any { option -> !validTopic(option) } else !validTopic(it) }) {
        invalid("topics must contain 32-byte hex topics, null wildcards, or arrays of alternatives.", "topics")
    }
    return topics
}

private suspend fun storageRead(args: JsonObject, chain: Long, rpc: ChainReadPort, refs: ContractReferenceRepository): JsonElement {
    val address = readAddress(args.requiredString("contract_address"), "contract_address", chain, refs)
    val action = args.optionalString("action") ?: "raw_slot"
    val blockReference = args.optionalString("block_reference") ?: "latest"
    if (action == "account_proof") {
        val slots = args["mapping_keys"]?.asStringArray("mapping_keys").orEmpty().map { key ->
            if (!HEX_QUANTITY.matches(key)) invalid("mapping_keys must contain hexadecimal storage slots.", "mapping_keys")
            "0x" + key.substring(2).lowercase().padStart(64, '0')
        }
        val block = resolveBlock(blockReference, "block_reference", chain, rpc)
        return rpc.call(chain, "eth_getProof", buildJsonArray { add(address); add(JsonArray(slots.map(::JsonPrimitive))); add(block) })
    }
    val slot = when (action) {
        "raw_slot" -> args.requiredString("slot")
        "mapping_slot", "nested_mapping_slot" -> {
            var current = args.requiredString("mapping_base_slot")
            val keys = (args["mapping_keys"] as? JsonArray)?.map { it.jsonPrimitive.content } ?: invalid("mapping_keys is required.", "mapping_keys")
            if (keys.isEmpty() || (action == "mapping_slot" && keys.size != 1)) invalid("mapping_keys has the wrong number of values.", "mapping_keys")
            keys.forEach { key -> current = mappingSlot(key, current) }; current
        }
        else -> invalid("action is not supported for storage_read; use raw_slot (default, with slot), mapping_slot or nested_mapping_slot (with mapping_base_slot and mapping_keys), or account_proof.", "action")
    }
    // A slot is a uint256 position, written in hex (0x0a) or decimal (10).
    val number = when {
        HEX_QUANTITY.matches(slot) -> BigInteger(slot.substring(2), 16)
        DECIMAL_SLOT.matches(slot) -> BigInteger(slot)
        else -> invalid("slot must be a storage position in decimal (10) or hex (0x0a).", "slot")
    }
    if (number.bitLength() > 256) invalid("slot must fit in uint256.", "slot")
    val position = number.hexQuantity()
    val block = resolveBlock(blockReference, "block_reference", chain, rpc)
    return rpc.call(chain, "eth_getStorageAt", buildJsonArray { add(address); add(position); add(block) })
}

private val DECIMAL_SLOT = Regex("[0-9]{1,78}")

private fun abiItemType(item: JsonObject): String {
    val raw = item["type"]?.jsonPrimitive?.content ?: invalid("ABI parameter type is missing.", "abi")
    if (!raw.startsWith("tuple")) return raw
    val components = (item["components"] as? JsonArray)?.map { abiItemType(it.jsonObject) } ?: invalid("Tuple ABI components are missing.", "abi")
    return components.joinToString(",", "(", ")") + raw.removePrefix("tuple")
}

private fun mappingSlot(key: String, slot: String): String {
    fun word(value: String): ByteArray {
        val number = when {
            value.startsWith("0x") -> BigInteger(value.drop(2).ifEmpty { "0" }, 16)
            value.matches(Regex("^[0-9]+$")) -> BigInteger(value)
            else -> BigInteger(1, org.bouncycastle.jcajce.provider.digest.Keccak.Digest256().digest(value.toByteArray()))
        }
        return number.toByteArray().let { source -> ByteArray(32).also { source.takeLast(32).toByteArray().copyInto(it, 32 - source.size.coerceAtMost(32)) } }
    }
    val hash = org.bouncycastle.jcajce.provider.digest.Keccak.Digest256().digest(word(key) + word(slot))
    return "0x" + hash.joinToString("") { "%02x".format(it.toInt() and 255) }
}

private fun parseInclude(args: JsonObject, allowed: Set<String>, defaults: Set<String>): Set<String> {
    val element = args["include"] ?: return defaults
    val values = when (element) { is JsonArray -> element.asStringArray("include"); is JsonPrimitive -> listOf(element.content); else -> invalid("include must be a string or array.", "include") }
    values.firstOrNull { it !in allowed }?.let { invalid("include contains an unsupported value ($it); use ${allowed.sorted().joinToString()}.", "include") }
    return values.toSet()
}
