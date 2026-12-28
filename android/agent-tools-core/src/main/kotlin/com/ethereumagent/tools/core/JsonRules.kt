package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolErrorDetail
import com.ethereumagent.tools.contract.ToolException
import java.math.BigDecimal
import java.math.BigInteger
import kotlinx.serialization.json.*

internal val ADDRESS = ReferenceFormat.ADDRESS
internal val HASH = ReferenceFormat.HASH
internal val DECIMAL_ETH = Regex("^\\d+(?:\\.\\d{1,18})?$")

internal fun invalid(message: String, field: String? = null): Nothing =
    throw ToolException("INVALID_INPUT", message, field?.let { listOf(ToolErrorDetail(it, message)) } ?: emptyList())

internal fun JsonObject.rejectUnknown(allowed: Set<String>) {
    val unknown = keys.firstOrNull { it !in allowed }
    if (unknown != null) invalid("Unknown field.", unknown)
}

internal fun JsonObject.requiredString(name: String, allowBlank: Boolean = false): String {
    val value = this[name] as? JsonPrimitive ?: invalid("$name must be a string.", name)
    if (!value.isString) invalid("$name must be a string.", name)
    return value.content.also { if (!allowBlank && it.trim().isEmpty()) invalid("$name must not be empty.", name) }
}

internal fun JsonObject.optionalString(name: String): String? {
    val element = this[name] ?: return null
    if (element is JsonNull) invalid("$name must be omitted instead of null.", name)
    val value = element as? JsonPrimitive ?: invalid("$name must be a string.", name)
    if (!value.isString) invalid("$name must be a string.", name)
    return value.content
}

internal fun JsonObject.requiredLong(name: String): Long {
    val primitive = this[name] as? JsonPrimitive ?: invalid("$name must be an integer.", name)
    return primitive.longOrNull ?: invalid("$name must be an integer.", name)
}

internal fun ethToWei(raw: String, allowZero: Boolean): BigInteger {
    // Accept how people write amounts (".5", "5e-3", "1,000"), as the firewall reveals them verbatim.
    val compact = raw.trim().replace(",", "")
    val value = when {
        Regex("^\\d*\\.?\\d+[eE][-+]?\\d+$").matches(compact) -> runCatching { BigDecimal(compact).stripTrailingZeros().toPlainString() }.getOrDefault(compact)
        compact.startsWith(".") -> "0$compact"
        else -> compact
    }
    if (!DECIMAL_ETH.matches(value)) invalid("value must be a decimal ETH amount with at most 18 decimals.", "value")
    val parts = value.split('.', limit = 2)
    val wei = BigInteger(parts[0]).multiply(BigInteger.TEN.pow(18)) +
        BigInteger((parts.getOrNull(1) ?: "").padEnd(18, '0').ifEmpty { "0" })
    if (!allowZero && wei == BigInteger.ZERO) invalid("value must be greater than zero.", "value")
    return wei
}

internal fun BigInteger.hexQuantity(): String = "0x${toString(16)}"

internal suspend fun resolveAddress(raw: String, refs: ContractReferenceRepository, chainId: Long? = null): String {
    if (ADDRESS.matches(raw)) return raw
    val stored = try { refs.addressFor(raw.lowercase()) } catch (error: Exception) {
        throw ToolException("REFERENCE_LOOKUP_FAILED", "The recipient reference could not be read.", cause = error)
    }
    if (stored != null) {
        if (!ADDRESS.matches(stored)) throw ToolException("REFERENCE_DATA_INVALID", "The stored recipient reference is invalid.")
        return stored
    }
    val token = chainId?.let { registeredTokenAddress(raw, it) }
    if (token != null) return token
    throw ToolException("REFERENCE_NOT_FOUND", "The recipient reference is not registered.")
}

internal fun JsonElement.asStringArray(field: String): List<String> {
    val array = this as? JsonArray ?: invalid("$field must be an array.", field)
    return array.mapIndexed { index, element ->
        val primitive = element as? JsonPrimitive
        if (primitive == null || !primitive.isString) invalid("$field[$index] must be a string.", field)
        primitive.content
    }
}

internal fun safeReasonCode(value: String?): String? = value?.takeIf { Regex("^[A-Za-z0-9_.-]{1,64}$").matches(it) }
