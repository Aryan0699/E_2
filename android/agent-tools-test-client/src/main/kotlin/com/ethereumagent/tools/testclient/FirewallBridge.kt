package com.ethereumagent.tools.testclient

import android.util.Log
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.core.ResolutionProvider
import com.ethereumagent.tools.core.ResolvedValue
import java.util.UUID

private val FIREWALL_PLACEHOLDER = Regex("^<Placeholder_([A-Za-z0-9_]+?)_\\d+>$")

/** Maps a firewall entity category onto the resolve tool's tag vocabulary; null when there is no fit. */
fun resolveTagFor(category: String): String? {
    val c = category.lowercase()
    return when {
        c == "address" -> "public_address"
        c == "val" -> "number"
        "email" in c -> "email_id"
        "phone" in c || "telephone" in c -> "phone_number"
        "name" in c || "person" in c -> "contact_name"
        else -> null
    }
}

/**
 * Lets the resolve tool turn a firewall placeholder (e.g. `<Placeholder_val_1>`) into its real value
 * by asking the firewall daemon's vault. The tool then persists it in tool_resolutions under a fresh
 * `<Resolved…>` reference, exactly as it does for ENS or literal values.
 *
 * The chat session id doubles as the firewall session id, so a placeholder only resolves in the chat
 * where the firewall issued it.
 */
class FirewallVaultResolutionProvider(
    private val client: () -> FirewallClient,
) : ResolutionProvider {
    override suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue? {
        val placeholder = value.trim()
        val category = FIREWALL_PLACEHOLDER.matchEntire(placeholder)?.groupValues?.get(1) ?: return null
        val response = try {
            client().reveal(RevealRequest(UUID.randomUUID().toString(), context.chatSessionId, placeholder))
        } catch (error: Throwable) {
            Log.w(TAG, "[FW-REV-ERR] firewall reveal failed: ${error.javaClass.simpleName}")
            throw ToolException("UPSTREAM_ERROR", "The input firewall could not be reached.", cause = error)
        }
        response.error?.let { throw ToolException("UPSTREAM_ERROR", "The input firewall rejected the lookup.") }
        val revealed = response.value
        if (!response.found || revealed == null) {
            Log.i(TAG, "[FW-REV-01] placeholder not found in firewall session")
            return null
        }
        val expected = resolveTagFor(response.category ?: category)
        if (expected != null && expected != tag) {
            Log.i(TAG, "[FW-REV-02] placeholder category does not match tag")
            return null
        }
        // The raw value is deliberately not logged.
        Log.i(TAG, "[FW-REV-03] placeholder revealed by firewall")
        return ResolvedValue(revealed, "firewall_vault")
    }
}
