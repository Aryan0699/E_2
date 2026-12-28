package com.ethereumagent.wallet.contract

import java.math.BigInteger
import kotlinx.serialization.SerializationException
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

object TransactionRequests {
    const val MAINNET_CHAIN_ID = 1L
    const val SEPOLIA_CHAIN_ID = 11_155_111L

    private val json = Json {
        ignoreUnknownKeys = false
        explicitNulls = false
    }
    private val address = Regex("^0x[0-9a-fA-F]{40}$")
    private val calldata = Regex("^0x[0-9a-fA-F]{8,16384}$")
    private val deploymentCalldata = Regex("^0x[0-9a-fA-F]{8,102400}$")
    private val decimal = Regex("^(0|[1-9][0-9]*)$")
    private val allowedKeys = setOf(
        "stepIndex",
        "chainId",
        "from",
        "to",
        "value",
        "data",
        "gas",
        "nonce",
        "maxFeePerGas",
        "maxPriorityFeePerGas",
    )

    fun parse(source: String): TransactionRequest {
        try {
            val objectValue = json.parseToJsonElement(source).jsonObject
            if (objectValue.keys.any { it !in allowedKeys }) invalid("Transaction JSON contains unknown fields")
            if (objectValue.values.any { it is JsonNull }) invalid("Optional fields must be omitted instead of null")
            return json.decodeFromString<TransactionRequest>(source).also(::validate)
        } catch (error: WalletException) {
            throw error
        } catch (_: SerializationException) {
            invalid("Transaction JSON is invalid")
        } catch (_: IllegalArgumentException) {
            invalid("Transaction JSON must be an object")
        }
    }

    fun validate(request: TransactionRequest) {
        if (request.stepIndex !in 1..10) invalid("stepIndex must be between 1 and 10")
        if (request.chainId != MAINNET_CHAIN_ID && request.chainId != SEPOLIA_CHAIN_ID) {
            invalid("Only Ethereum Mainnet and Sepolia are supported")
        }
        if (!address.matches(request.from)) invalid("from must be an Ethereum address")
        if (!address.matches(request.to)) invalid("to must be an Ethereum address")
        validateUnsigned("value", request.value)
        if (request.data != "0x" && (request.data.length % 2 != 0 || !(if (request.deployment) deploymentCalldata else calldata).matches(request.data))) {
            invalid("Invalid transaction calldata")
        }
        request.gas?.let {
            validateUnsigned("gas", it)
            if (it == "0") invalid("gas must be positive")
        }
        request.nonce?.let { validateUnsigned("nonce", it) }

        val maxFee = request.maxFeePerGas
        val priority = request.maxPriorityFeePerGas
        if ((maxFee == null) != (priority == null)) {
            invalid("Both EIP-1559 fee fields must be present together")
        }
        if (maxFee != null && priority != null) {
            validateUnsigned("maxFeePerGas", maxFee)
            validateUnsigned("maxPriorityFeePerGas", priority)
            if (BigInteger(priority) > BigInteger(maxFee)) {
                invalid("maxPriorityFeePerGas cannot exceed maxFeePerGas")
            }
        }
    }

    fun validateForAccount(request: TransactionRequest, account: WalletAccount) {
        validate(request)
        if (!request.from.equals(account.address, ignoreCase = true)) {
            throw WalletException(WalletErrorCode.WRONG_ACCOUNT, "The transaction sender does not match the connected wallet")
        }
        if (request.chainId != account.chainId) {
            throw WalletException(WalletErrorCode.WRONG_CHAIN, "Switch the wallet to the transaction network and try again")
        }
    }

    fun toEthereumParams(request: TransactionRequest): String {
        validate(request)
        return buildJsonArray {
            add(buildJsonObject {
                put("from", request.from)
                put("to", request.to)
                put("value", toHexQuantity(request.value))
                put("data", request.data)
                request.gas?.let { put("gas", toHexQuantity(it)) }
                request.nonce?.let { put("nonce", toHexQuantity(it)) }
                request.maxFeePerGas?.let { put("maxFeePerGas", toHexQuantity(it)) }
                request.maxPriorityFeePerGas?.let { put("maxPriorityFeePerGas", toHexQuantity(it)) }
            })
        }.toString()
    }

    fun toHexQuantity(decimalValue: String): String {
        validateUnsigned("quantity", decimalValue)
        return "0x${BigInteger(decimalValue).toString(16)}"
    }

    private fun validateUnsigned(name: String, value: String) {
        if (!decimal.matches(value)) invalid("$name must be a canonical unsigned decimal string")
    }

    private fun invalid(message: String): Nothing =
        throw WalletException(WalletErrorCode.INVALID_REQUEST, message)
}
