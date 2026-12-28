package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.*
import kotlinx.serialization.json.*

private const val BUILD_SMART_TXN = "build_smart_txn"
private const val CONTRACT_CALL = "contract_call"
/** Same bound as the simulator's intent rules: a 4-byte selector up to 8 KiB of calldata. */
private val CALLDATA = Regex("^0x[0-9a-f]{8,16384}$")

/**
 * Builds one smart-contract call and adds it to this prompt's proposal, exactly like build_txn adds a
 * native transfer: simulate_txn and execute_txn then consume it with the other steps. Inputs may be
 * references (`<Resolved…>`, `calc_…`). The calldata is the standard Ethereum ABI encoding: `0x`, the
 * 4-byte Keccak-256 selector of the canonical signature, then the 32-byte-word encoded arguments.
 * The output `to`, `value` (decimal wei) and `data` are references.
 */
internal suspend fun ToolHandlers.buildSmartTxn(args: JsonObject, context: ToolCallContext): ToolOutput {
    args.rejectUnknown(setOf("to", "value", "function_name", "input_types", "output_types", "parameters", "chain_id"))
    val chainId = proposalChain(args)
    val resolved = codec.resolveFields(context, args, setOf("to", "value", "parameters"))
    val to = resolveAddress(resolved.requiredString("to").trim(), ports.contractReferences, chainId).lowercase()
    if (to == "0x0000000000000000000000000000000000000000") invalid("The zero address is not a contract.", "to")
    val valueElement = resolved["value"] ?: invalid("value is required.", "value")
    val wei = when (valueElement) {
        JsonNull -> null
        is JsonPrimitive -> if (valueElement.isString) ethToWei(valueElement.content.trim().replace(",", ""), allowZero = true) else invalid("value must be a string or null.", "value")
        else -> invalid("value must be a string or null.", "value")
    }
    val functionName = resolved.requiredString("function_name").trim()
    val parameters = (resolved["parameters"] ?: invalid("parameters is required.", "parameters")).asStringArray("parameters")
    // The call is encoded from the contract's ABI, fetched first with get_abi: the function must exist
    // there, and its canonical parameter types (not the caller's) define the calldata.
    val abi = abis.get(context, chainId, to) ?: throw ToolException(
        "ABI_REQUIRED", "Fetch this contract's ABI first: call get_abi with the same contract_address, tag 0 and chain_id, then build the call.",
        listOf(ToolErrorDetail("to", "no ABI fetched for this contract in this chat")),
    )
    val requestedTypes = resolved["input_types"]?.takeUnless { it is JsonNull }?.asStringArray("input_types")
    val function = selectAbiFunction(abi, functionName, requestedTypes, parameters.size)
    resolved["output_types"]?.takeUnless { it is JsonNull }?.asStringArray("output_types")?.let { outputs ->
        val canonical = try { outputs.map { AbiCodec.parseType(it).canonical } } catch (error: Exception) {
            throw ToolException("INVALID_FUNCTION_SIGNATURE", "The output type is invalid.", cause = error)
        }
        if (canonical != function.outputTypes) invalid("output_types do not match the ABI (${function.outputTypes.joinToString(",")}).", "output_types")
    }
    if (wei != null && wei.signum() > 0 && !function.payable) invalid("${function.signature} is not payable; value must be null.", "value")
    val data = AbiCodec.encodeCall(function.name, function.inputTypes, parameters).lowercase()
    if (!CALLDATA.matches(data)) throw ToolException("ENCODING_FAILED", "The encoded calldata is too large to send.")
    val signature = function.signature
    val stepIndex = appendProposalStep(context, chainId) { index ->
        ProposalStep(index, CONTRACT_CALL, to, (wei ?: java.math.BigInteger.ZERO).toString(), data, call = ContractCall(signature, parameters))
    }
    return ToolOutput.Json(buildJsonObject {
        put("success", true)
        put("stepIndex", stepIndex)
        put("function", signature)
        put("to", codec.redact(context, to, ReferenceFormat.TAG_PUBLIC_ADDRESS, BUILD_SMART_TXN))
        put("data", codec.redact(context, data, ReferenceFormat.TAG_HEX_DATA, BUILD_SMART_TXN))
        // A null value was the caller's own choice of "no ETH", so it is not a secret.
        put("value", wei?.let { codec.redact(context, it.toString(), ReferenceFormat.TAG_NUMBER, BUILD_SMART_TXN) } ?: "0")
        put("value_unit", "wei")
    })
}
