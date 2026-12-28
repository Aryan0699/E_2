package com.ethereumagent.tools.core

/**
 * Single source of truth for every opaque value format that flows between the input firewall,
 * the tools, and the LLM.
 *
 * - `<Placeholder_{category}_{n}>` is issued by the input firewall for a value it redacted.
 * - `<Resolved{suffix}>` is issued by the tools (the `resolve` tool, or output redaction) for a
 *   value stored in `tool_resolutions`.
 * - `calc_{id}` is issued by `reference_calculator` for a value stored in `tool_calculations`.
 */
object ReferenceFormat {
    const val TAG_PUBLIC_ADDRESS = "public_address"
    const val TAG_TRANSACTION_HASH = "transaction_hash"
    const val TAG_NUMBER = "number"
    const val TAG_HEX_DATA = "hex_data"

    /** Tags the `resolve` tool accepts. */
    val RESOLVE_TAGS = setOf("ethereum_name", "contact_name", "phone_number", "email_id", TAG_PUBLIC_ADDRESS, TAG_TRANSACTION_HASH, TAG_NUMBER)

    val RESOLVED = Regex("<Resolved[A-Za-z0-9]+>")
    val CALC = Regex("(?<![A-Za-z0-9_])calc_[A-Za-z0-9_]+")
    val FIREWALL_PLACEHOLDER = Regex("<Placeholder_([A-Za-z0-9_]+?)_(\\d+)>")

    val ADDRESS = Regex("^0x[0-9a-fA-F]{40}$")
    val HASH = Regex("^0x[0-9a-fA-F]{64}$")
    val HEX_QUANTITY = Regex("^0x[0-9a-fA-F]+$")
    val DECIMAL = Regex("^-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?$")

    /** A 0x-prefixed hex run of at least address length inside free text. */
    val EMBEDDED_HEX = Regex("(?<![0-9A-Za-z_])0x[0-9a-fA-F]{40,}(?![0-9A-Za-z_])")

    fun mintResolved(ids: IdGenerator): String =
        "<Resolved${ids.next("").filter(Char::isLetterOrDigit).takeLast(12)}>"

    fun isReference(value: String): Boolean = RESOLVED.matches(value) || CALC.matches(value)

    /**
     * Maps an input-firewall entity category onto the `resolve` tag vocabulary.
     * `address` and `val` are the firewall's fixed regex categories; the rest are model labels.
     */
    fun tagForFirewallCategory(category: String): String? {
        val c = category.lowercase()
        return when {
            c == "address" -> TAG_PUBLIC_ADDRESS
            c == "val" -> TAG_NUMBER
            c == "hash" -> TAG_TRANSACTION_HASH
            c == "ens" -> "ethereum_name"
            c == "secret" -> null // never resolvable
            "email" in c -> "email_id"
            "phone" in c || "telephone" in c -> "phone_number"
            "name" in c || "person" in c -> "contact_name"
            else -> null
        }
    }

    /** Category part of a firewall placeholder, e.g. `address` for `<Placeholder_address_1>`. */
    fun firewallCategory(placeholder: String): String? = FIREWALL_PLACEHOLDER.matchEntire(placeholder.trim())?.groupValues?.get(1)
}
