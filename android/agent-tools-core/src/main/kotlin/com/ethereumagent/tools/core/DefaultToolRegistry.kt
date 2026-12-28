package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*
import kotlin.coroutines.coroutineContext

class DefaultToolRegistry internal constructor(
    private val entries: List<Entry>,
) : AgentToolRegistry {
    internal data class Entry(val descriptor: ToolDescriptor, val handler: ToolHandler)

    init { require(entries.map { it.descriptor.name }.distinct().size == entries.size) }

    override fun descriptors(allowlist: Set<String>?): List<ToolDescriptor> =
        entries.asSequence().map { it.descriptor }.filter { allowlist == null || it.name in allowlist }.toList()

    override suspend fun invoke(name: String, arguments: JsonObject, context: ToolCallContext): ToolOutcome {
        val entry = entries.firstOrNull { it.descriptor.name == name }
            ?: return ToolOutcome.Failure(ToolException("INVALID_INPUT", "Unknown tool.").payload())
        return try {
            coroutineContext.ensureActive()
            val input = if (name == "swap_tokens" || name == "continue_swap") arguments else withoutNullOptionals(arguments, entry.descriptor.inputSchema)
            ToolOutcome.Success(entry.handler.invoke(input, context))
        } catch (error: CancellationException) {
            ToolOutcome.Failure(error.toSanitizedToolError().payload())
        } catch (error: Throwable) {
            ToolOutcome.Failure(error.toSanitizedToolError().payload())
        }
    }
}

/**
 * Models often send `"param": null` for an optional parameter they mean to omit. Treat that as
 * omitted; a null for a REQUIRED parameter keeps its meaning (e.g. build_smart_txn value = null).
 */
internal fun withoutNullOptionals(arguments: JsonObject, schema: JsonObject): JsonObject {
    val required = (schema["required"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }?.toSet().orEmpty()
    return if (arguments.none { (k, v) -> v is JsonNull && k !in required }) arguments
    else JsonObject(arguments.filterNot { (k, v) -> v is JsonNull && k !in required })
}

/** Optional properties also accept null, so providers that validate tool calls (Groq) do not reject `"x": null`. */
private fun nullableOptionals(properties: Map<String, JsonElement>, required: List<String>): Map<String, JsonElement> =
    properties.mapValues { (key, schema) ->
        val obj = schema as? JsonObject
        val type = obj?.get("type")
        when {
            key in required || obj == null -> schema
            type is JsonPrimitive -> JsonObject(obj + ("type" to buildJsonArray { add(type); add("null") }))
            type is JsonArray && JsonPrimitive("null") !in type -> JsonObject(obj + ("type" to JsonArray(type + JsonPrimitive("null"))))
            type == null && obj["enum"] is JsonArray -> JsonObject(obj + ("enum" to JsonArray((obj["enum"] as JsonArray) + JsonNull)))
            else -> schema
        }
    }

object AgentTools {
    val names = listOf(
        "build_txn", "build_smart_txn", "get_sol_code", "resolve", "fiat_fetch",
        "reference_calculator", "get_abi", "read_chain",
        "simulate_txn", "execute_txn", "execution_status", "wallet_status", "swap_tokens", "continue_swap",
    )

    fun create(ports: ToolPorts): AgentToolRegistry {
        val handlers = ToolHandlers(ports)
        val descriptions = mapOf(
            "build_txn" to "Add one native ETH transfer to this request's transaction proposal; nothing is signed or sent. Call it once per transfer, with the same chain_id for every transfer of the request (1 = Ethereum mainnet, 11155111 = Sepolia). `to` takes a <Resolved…> reference, a registered contract name, or an address; `value` is a decimal ETH amount or a <Resolved…>/calc_… reference. Returns only success. After the last transfer, call simulate_txn.",
            "build_smart_txn" to "Add one smart-contract call (e.g. an ERC-20 transfer) to this request's transaction proposal, alongside any build_txn transfers; nothing is signed or sent. FIRST call get_abi for the same contract (tag 0 for write functions, same chain_id): the call is encoded from that ABI, and the function must exist in it. Use the same chain_id as the other steps. `to` is the contract (a <Resolved…> reference, a registered contract/token name such as \"link\", or an address). `function_name` is the ABI function; `parameters` are its argument values in ABI order; amounts are in the token's base units — compute them with reference_calculator. `input_types` is only needed to pick an overloaded function. `value` is the ETH sent with a payable call (decimal ETH), else null. Returns the step index, the function signature and redacted `to`/`data`/`value`. After the last step, call simulate_txn.",
            "get_sol_code" to "Fetch verified Solidity source, optionally limited to a named function. `contract_address` may be a <Resolved…> reference or a registered contract name. Addresses in the source are redacted to references.",
            "resolve" to "Turn an input-firewall placeholder such as <Placeholder_address_1>, a registered token symbol (e.g. USDC, WETH, LINK, DAI, USDT, UNI), or a saved contract name into a <Resolved…> reference that the other tools accept. For a registered token symbol or saved contract name, use tag public_address and provide chain_id (1 = Ethereum mainnet, 11155111 = Sepolia). Status UNRESOLVED means no resolver found a value.",
            "fiat_fetch" to "Fetch a live exchange rate: how many target_asset one base_asset is worth. Each asset may be a coin ticker or CoinGecko id (ETH, USDC, ethereum), a currency (USD, EUR, INR) or an ether unit (wei, gwei); any direction works (EUR to ETH, ETH to USDC, LINK to UNI). The rate is returned as a <Resolved…> number reference for use with reference_calculator.",
            "reference_calculator" to "Evaluate arithmetic (+ - * / ^ and parentheses) or a comparison (> >= < <= == !=, giving 1 or 0) over <Resolved…> and calc_… references. Raw numbers are not allowed, except powers of ten for unit scaling (100, 1000000000, 10^18, 1e18), e.g. <ResolvedA> / 10^18. For any other number the user gives (\"three times\" → 3), call resolve with it and tag \"number\" first and use the returned reference, e.g. <ResolvedBalance> * <ResolvedThree>. Returns an opaque calc_… reference; an arithmetic value itself is never shown. When the whole expression is a comparison, the output also has `result`: true or false, so you can decide whether a condition holds (e.g. only send if the balance is above a threshold) before building anything.",
            "get_abi" to "Fetch a contract's verified functions: write (tag 0) or read (tag 1). Call it with tag 0 before build_smart_txn for that contract; the call is built from this ABI. Registered tokens (e.g. link, usdc) always return the standard ERC-20 ABI when the explorer is unavailable. `contract_address` may be a <Resolved…> reference or a registered contract/token name.",
            "read_chain" to "Perform a read-only EVM JSON-RPC operation. Address, hash and argument fields may be <Resolved…> references (and contract_address/address also accept registered contract/token names). The output is redacted: addresses, hashes, amounts (balances, values, decoded results) and hex data come back as <Resolved…> references, and amounts are in wei or token base units. Fields per operation: account_read (address, include: balance | nonce | code | code_classification, block_reference); transaction_read (transaction_hash, include: transaction | receipt | confirmations); block_read (block_identifier, include_transactions); contract_read (contract_address, function_name, args, abi, action, block_reference); event_logs (contract_address, from_block, to_block, topics, max_logs: returns at most that many logs, default 100, with truncated true when more matched); storage_read (contract_address, action: raw_slot (default) | mapping_slot | nested_mapping_slot | account_proof, slot in decimal or hex, mapping_base_slot, mapping_keys, block_reference).",
            "swap_tokens" to "Quote and prepare a single-hop Uniswap V3 swap for the connected wallet. Use ETH or a registered ERC-20 symbol as input and an ERC-20 symbol such as USDC or WETH as output. Pass a decimal string or an amount reference. The tool handles ERC-20 approval in the wallet when needed. Execute only the resulting swap proposal ticket.",
            "continue_swap" to "Check an existing swap approval and prepare its separate swap ticket when the approval confirms. Pass the approvalTicketId returned by swap_tokens. Call only when checking an existing pending approval.",
            "simulate_txn" to "Apply policy and simulate the latest proposal. Returns a ticket for passing transfers and the original indexes and reasons for skipped transfers. Takes no arguments.",
            "execute_txn" to "Review the proposal in the app, then open the wallet to approve each retained transfer in turn, and return the wallet's results. Takes the ticketId from simulate_txn. A ticket is single-use: after execute_txn it is invalid whatever the outcome. If the user rejects a transfer in the wallet, the remaining ones are cancelled. Returns execution and skip statuses by original step index. An unconfirmed transfer may have been sent and must never be resent automatically.",
            "wallet_status" to "Ask what the user's wallet did with this chat's latest transfers (or a given ticketId): for each transfer, the wallet's answer (approved_and_sent, rejected_by_user, a wallet error, no answer) and whether the chain shows it broadcast; plus whether the wallet is connected and waiting for an approval. Use it whenever the user asks if a transfer happened.",
            "execution_status" to "Re-check the per-step status of an executed ticket of this chat. Unconfirmed steps are checked against the chain first.",
        )
        return DefaultToolRegistry(names.map { name ->
            DefaultToolRegistry.Entry(
                ToolDescriptor(name, descriptions.getValue(name), schema(name)),
                ToolHandler { args, context -> handlers.call(name, args, context) },
            )
        })
    }

    private fun schema(name: String): JsonObject {
        val string = buildJsonObject { put("type", "string") }
        val integer = buildJsonObject { put("type", "integer") }
        fun arrayOfItems(items: JsonObject) = buildJsonObject { put("type", "array"); put("items", items) }
        val strings = arrayOfItems(string)
        val abiEntries = arrayOfItems(buildJsonObject { put("type", "object") })
        val topics = arrayOfItems(buildJsonObject {
            put("anyOf", buildJsonArray {
                add(string)
                add(buildJsonObject { put("type", "null") })
                add(strings)
            })
        })
        fun ref(description: String) = buildJsonObject { put("type", "string"); put("description", description) }
        val address = ref("A <Resolved…> reference, a registered contract/token name, or a 0x address.")
        val blockReference = "A block tag (latest, earliest, pending, safe, finalized), a decimal or 0x block number, or latest-N for N blocks before the current head. Defaults to latest."
        val refStrings = buildJsonObject { put("type", "array"); put("items", ref("A literal or a <Resolved…>/calc_… reference.")) }
        val definitions: Map<String, Pair<List<String>, Map<String, JsonElement>>> = mapOf(
            "build_txn" to (listOf("to", "value", "chain_id") to mapOf(
                "chain_id" to buildJsonObject { put("type", "integer"); put("enum", buildJsonArray { add(1); add(11155111) }); put("description", "The network: 1 for Ethereum mainnet, 11155111 for Sepolia.") },
                "to" to ref("The recipient. Accepts a <Resolved…> reference, a registered contract name, or a 0x address."),
                "value" to ref("The amount in ETH. Accepts a decimal string or a <Resolved…>/calc_… reference."))),
            "build_smart_txn" to (listOf("to", "value", "function_name", "parameters", "chain_id") to mapOf(
                "chain_id" to buildJsonObject { put("type", "integer"); put("enum", buildJsonArray { add(1); add(11155111) }); put("description", "The network: 1 for Ethereum mainnet, 11155111 for Sepolia.") },
                "to" to ref("The contract to call. Accepts a <Resolved…> reference, a registered contract name, or a 0x address."),
                "value" to buildJsonObject { put("type", buildJsonArray { add("string"); add("null") }); put("description", "The ETH amount to send with the call, as a decimal string or a <Resolved…>/calc_… reference; null for none.") },
                "function_name" to string, "input_types" to strings,
                "output_types" to buildJsonObject { put("oneOf", buildJsonArray { add(strings); add(buildJsonObject { put("type", "null") }) }) }, "parameters" to refStrings)),
            "get_sol_code" to (listOf("contract_address") to mapOf("contract_address" to ref("A <Resolved…> reference, a registered contract name, or a 0x address."), "function_name" to string, "chain_id" to integer)),
            "resolve" to (listOf("placeholder", "tag") to mapOf(
                "placeholder" to ref("The firewall placeholder exactly as written, e.g. <Placeholder_address_1>, or a registered token symbol / saved contract name / literal value."),
                "tag" to enumSchema(*ReferenceFormat.RESOLVE_TAGS.toTypedArray()),
                "chain_id" to buildJsonObject { put("type", "integer"); put("description", "Network chain ID (1 = Ethereum mainnet, 11155111 = Sepolia), used when resolving a token symbol with tag public_address.") })),
            "fiat_fetch" to (listOf("base_asset", "target_asset") to mapOf("base_asset" to string, "target_asset" to string)),
            "reference_calculator" to (listOf("expression") to mapOf("expression" to ref("An arithmetic expression over <Resolved…> and calc_… references, for example <ResolvedA> + calc_b."))),
            "get_abi" to (listOf("contract_address", "tag") to mapOf("contract_address" to address, "tag" to enumSchema(0, 1), "chain_id" to integer)),
            "read_chain" to (listOf("operation", "chain_id") to READ_FIELDS.associateWith { field ->
                when (field) {
                    "chain_id", "max_logs" -> integer
                    "include_transactions" -> buildJsonObject { put("type", "boolean") }
                    "abi" -> abiEntries
                    "include" -> strings
                    "topics" -> topics
                    "args", "mapping_keys" -> refStrings
                    "operation" -> enumSchema("contract_read", "account_read", "transaction_read", "block_read", "event_logs", "storage_read")
                    "contract_address", "address" -> address
                    "transaction_hash" -> ref("A <Resolved…> reference or a 0x transaction hash.")
                    "block_reference", "from_block", "to_block" -> ref(blockReference)
                    "block_identifier" -> ref("$blockReference Also accepts a 0x block hash.")
                    else -> string
                }
            }),
            "swap_tokens" to (listOf("tokenIn", "tokenOut", "amountIn", "chainId") to mapOf(
                "tokenIn" to string, "tokenOut" to string, "amountIn" to ref("How much tokenIn to spend, in whole tokenIn units (0.5 means 0.5 ETH), as a decimal string or an amount reference; not base units and not the amount of tokenOut wanted. To end up with a set amount of tokenOut, first convert it into tokenIn with fiat_fetch and reference_calculator."),
                "chainId" to buildJsonObject { put("type", "integer"); put("minimum", 1); put("maximum", 9_007_199_254_740_991L) },
                "slippageBps" to buildJsonObject { put("type", "integer"); put("minimum", 1); put("maximum", 500); put("default", 50) },
            )),
            "continue_swap" to (listOf("approvalTicketId") to mapOf("approvalTicketId" to string)),
            "simulate_txn" to (emptyList<String>() to emptyMap()),
            "execute_txn" to (listOf("ticketId") to mapOf("ticketId" to ref("A transaction or swap proposal ticketId."))),
            "wallet_status" to (emptyList<String>() to mapOf("ticketId" to ref("Optional: a ticketId; defaults to the latest executed one in this chat."))),
            "execution_status" to (listOf("ticketId") to mapOf("ticketId" to ref("The ticketId of an executed request."))),
        )
        val (required, properties) = definitions.getValue(name)
        return buildJsonObject {
            put("type", "object"); put("properties", JsonObject(if (name == "swap_tokens") properties else nullableOptionals(properties, required))); put("required", JsonArray(required.map(::JsonPrimitive))); put("additionalProperties", false)
        }
    }

    private fun enumSchema(vararg values: Any) = buildJsonObject {
        put("enum", JsonArray(values.map { when (it) { is Number -> JsonPrimitive(it); else -> JsonPrimitive(it.toString()) } }))
    }
}

internal class ToolHandlers(internal val ports: ToolPorts) {
    internal val codec = ReferenceCodec(ports)
    internal val reconciler = ExecutionReconciler(ports)
    /** ABIs fetched by get_abi per chat; build_smart_txn encodes only functions found here. */
    internal val abis = SessionAbiCache()

    suspend fun call(name: String, args: JsonObject, context: ToolCallContext): ToolOutput = when (name) {
        "build_txn" -> buildTxn(args, context)
        "build_smart_txn" -> buildSmartTxn(args, context)
        "get_sol_code" -> getSolCode(args, context)
        "resolve" -> resolve(args, context)
        "fiat_fetch" -> fiatFetch(args, context)
        "reference_calculator" -> referenceCalculator(args, context)
        "get_abi" -> getAbi(args, context)
        "read_chain" -> readChain(args, context)
        "swap_tokens" -> swapTokens(args, context)
        "continue_swap" -> continueSwap(args, context)
        "simulate_txn" -> simulateTxn(args, context)
        "execute_txn" -> executeTxn(args, context)
        "execution_status" -> executionStatus(args, context)
        "wallet_status" -> walletStatus(args, context)
        else -> throw ToolException("INVALID_INPUT", "Unknown tool.")
    }
}
