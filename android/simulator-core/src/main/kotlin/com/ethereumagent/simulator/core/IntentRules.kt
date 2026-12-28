package com.ethereumagent.simulator.core

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulatorConfig
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.contract.SimulatorStage
import java.math.BigInteger
import org.bouncycastle.jcajce.provider.digest.Keccak

object IntentRules {
    private val addressPattern = Regex("^0x[0-9a-fA-F]{40}$")
    private val uintPattern = Regex("^(0|[1-9][0-9]*)$")
    private val positiveUintPattern = Regex("^[1-9][0-9]*$")
    private val deploymentData = Regex("^0x[0-9a-fA-F]{8,102400}$")
    private val contractData = Regex("^0x[0-9a-fA-F]{8,16384}$")
    private val maxU64 = BigInteger("18446744073709551615")

    fun validate(intent: ExecutionIntent, config: SimulatorConfig? = null) {
        requireIntent(intent.version == "1", "Intent version must be 1")
        requireIntent(intent.requestId.isNotEmpty() && intent.requestId.length <= 100, "Invalid request id")
        requireIntent(intent.chainId == 1L || intent.chainId == 11_155_111L, "Unsupported chain")
        if (config != null) {
            requireIntent(config.expectedChainId == 1L || config.expectedChainId == 11_155_111L, "Unsupported configured chain")
            requireIntent(intent.chainId == config.expectedChainId, "Intent and configured chain differ")
            requireIntent(config.rpcUrl.isNotBlank(), "RPC endpoint is required")
            requireIntent(config.rpcTimeoutMs in 1..60_000 && config.overallTimeoutMs in 1..120_000, "Invalid timeout")
        }
        requireIntent(intent.account.type == "eoa", "Only EOA accounts are supported")
        validateAddress(intent.account.address, "sender")
        // An ordered deployment can run additional local verification probes after the wallet steps.
        val maxSteps = if (intent.steps.all { it.deployment }) 14 else 10
        requireIntent(intent.steps.size in 1..maxSteps, "Intent exceeds the step limit")

        val nonces = intent.steps.map { it.nonce }
        requireIntent(nonces.all { it == null } || nonces.all { it != null }, "Nonces must be present on every step or omitted from every step")

        intent.steps.forEachIndexed { index, step ->
            requireIntent(step.kind == "native_transfer" || step.kind == "contract_call", "Unsupported transaction kind")
            validateAddress(step.to, "recipient")
            requireIntent(!isZeroOrPrecompile(step.to), "Zero address and precompile recipients are unsupported")
            val contract = step.kind == "contract_call"
            step.createdByPriorStep?.let { prior ->
                requireIntent(contract && step.deployment && prior in 1..index, "Invalid deployment prerequisite")
            }
            requireIntent((if (contract) uintPattern else positiveUintPattern).matches(step.value), "Invalid step value")
            parseUint(step.value, "value", allowU256 = true)
            requireIntent(
                if (contract) step.data.length % 2 == 0 && (if (step.deployment) deploymentData else contractData).matches(step.data) else step.data == "0x",
                "Invalid step calldata",
            )
            step.gas?.let {
                requireIntent(positiveUintPattern.matches(it), "Gas must be a positive decimal integer")
                parseUint(it, "gas", allowU256 = false)
            }
            step.fees?.let { fees ->
                requireIntent(uintPattern.matches(fees.maxFeePerGas), "Invalid max fee")
                requireIntent(uintPattern.matches(fees.maxPriorityFeePerGas), "Invalid priority fee")
                val max = parseUint(fees.maxFeePerGas, "max fee", allowU256 = true)
                val priority = parseUint(fees.maxPriorityFeePerGas, "priority fee", allowU256 = true)
                requireIntent(priority <= max, "Priority fee cannot exceed max fee")
            }
            step.nonce?.let {
                requireIntent(uintPattern.matches(it), "Invalid nonce")
                parseUint(it, "nonce", allowU256 = false)
            }
            if (index > 0 && step.nonce != null) {
                val previous = BigInteger(intent.steps[index - 1].nonce!!)
                requireIntent(BigInteger(step.nonce) == previous + BigInteger.ONE, "Explicit nonces must be consecutive")
            }
        }
    }

    fun canonicalize(intent: ExecutionIntent): String {
        val steps = intent.steps.joinToString(",") { step ->
            buildString {
                append("{\"kind\":\"").append(step.kind).append("\"")
                append(",\"to\":\"").append(step.to.lowercase()).append("\"")
                append(",\"value\":\"").append(step.value).append("\"")
                append(",\"data\":\"").append(step.data.lowercase()).append("\"")
                step.gas?.let { append(",\"gas\":\"").append(it).append("\"") }
                step.fees?.let {
                    append(",\"fees\":{\"maxFeePerGas\":\"").append(it.maxFeePerGas)
                    append("\",\"maxPriorityFeePerGas\":\"").append(it.maxPriorityFeePerGas).append("\"}")
                }
                step.nonce?.let { append(",\"nonce\":\"").append(it).append("\"") }
                append('}')
            }
        }
        return buildString {
            append("{\"domain\":\"wallet-agent.execution-intent.v1\",\"intent\":{")
            append("\"version\":\"").append(jsonEscape(intent.version)).append("\",")
            append("\"requestId\":\"").append(jsonEscape(intent.requestId)).append("\",")
            append("\"chainId\":").append(intent.chainId).append(',')
            append("\"account\":{\"type\":\"").append(intent.account.type).append("\",\"address\":\"")
            append(intent.account.address.lowercase()).append("\"},\"steps\":[").append(steps).append("]}}")
        }
    }

    fun hash(intent: ExecutionIntent): String {
        val canonical = canonicalize(intent)
        val digest = Keccak.Digest256().digest(canonical.toByteArray(Charsets.UTF_8))
        val hex = "0x" + digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return hex
    }

    fun isZeroOrPrecompile(address: String): Boolean {
        if (!addressPattern.matches(address)) return false
        val value = BigInteger(address.removePrefix("0x"), 16)
        return value == BigInteger.ZERO || value in BigInteger.ONE..BigInteger("10")
    }

    private fun validateAddress(value: String, role: String) {
        requireIntent(addressPattern.matches(value), "Invalid $role address")
    }

    private fun parseUint(value: String, field: String, allowU256: Boolean): BigInteger {
        val parsed = runCatching { BigInteger(value) }.getOrNull()
            ?: throw invalid("Invalid $field")
        requireIntent(parsed.signum() >= 0, "Invalid $field")
        val max = if (allowU256) BigInteger.ONE.shiftLeft(256) - BigInteger.ONE else maxU64
        requireIntent(parsed <= max, "$field is out of range")
        return parsed
    }

    private fun requireIntent(condition: Boolean, message: String) {
        if (!condition) {
            SimulatorLogger.e(SimulatorLogger.TAG_INTENT, "DBG-INT-ERR", "VALIDATION FAILED: $message")
            throw invalid(message)
        }
    }

    private fun invalid(message: String) = SimulatorException(
        code = SimulatorErrorCode.INVALID_INTENT,
        stage = SimulatorStage.VALIDATION,
        retryable = false,
        message = message,
    )

    private fun jsonEscape(value: String): String = buildString {
        value.forEach { character ->
            when (character) {
                '\\' -> append("\\\\")
                '"' -> append("\\\"")
                '\b' -> append("\\b")
                '\u000c' -> append("\\f")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                else -> if (character.code < 0x20) append("\\u%04x".format(character.code)) else append(character)
            }
        }
    }

}
