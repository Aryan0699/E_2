package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext

data class NamedAddress(val userId: String?, val name: String, val address: String)

class PhonebookResolutionProvider(private val records: suspend () -> List<NamedAddress>) : ResolutionProvider {
    override suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue? {
        if (tag != "contact_name") return null
        val item = records().firstOrNull { it.userId == context.userId && it.name.equals(value, true) } ?: return null
        return ResolvedValue(item.address, "phonebook")
    }
}

class WalletNameResolutionProvider(private val records: suspend () -> List<NamedAddress>) : ResolutionProvider {
    override suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue? {
        if (tag !in setOf("contact_name", "ethereum_name")) return null
        val item = records().firstOrNull { (it.userId == null || it.userId == context.userId) && it.name.equals(value, true) } ?: return null
        return ResolvedValue(item.address, "wallet_name")
    }
}

class LiteralResolutionProvider : ResolutionProvider {
    override suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue? {
        val valid = when (tag) {
            "public_address" -> ADDRESS.matches(value)
            "transaction_hash" -> HASH.matches(value)
            "email_id" -> Regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$").matches(value)
            "phone_number" -> Regex("^\\+?[0-9 ()-]{7,32}$").matches(value)
            "number" -> value.replace(",", "").toBigDecimalOrNull() != null
            else -> false
        }
        return if (valid) ResolvedValue(value, "literal") else null
    }
}
