package com.ethereumagent.agent.core

import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolException
import com.ethereumagent.tools.core.ReferenceFormat
import com.ethereumagent.tools.core.ResolutionProvider
import com.ethereumagent.tools.core.ResolvedValue
import kotlinx.coroutines.CancellationException

/**
 * Lets the `resolve` tool turn a firewall placeholder (e.g. `<Placeholder_address_1>`) into its real
 * value by asking the firewall vault. The session id is shared, so a placeholder only resolves in
 * the chat where the firewall issued it. The raw value is returned to the tool and never logged.
 */
class FirewallResolutionProvider(private val firewall: () -> FirewallClient) : ResolutionProvider {
    override suspend fun resolve(tag: String, value: String, context: ToolCallContext): ResolvedValue? {
        val placeholder = value.trim()
        val category = ReferenceFormat.firewallCategory(placeholder) ?: return null
        if (category.equals("secret", ignoreCase = true)) {
            throw ToolException("INVALID_INPUT", "This placeholder hides a wallet secret and can never be used.", publicHint = "Tell the user never to share private keys or seed phrases.")
        }
        val response = try {
            firewall().reveal(RevealRequest("${context.turnId ?: "resolve"}:$placeholder", context.chatSessionId, placeholder))
        } catch (error: CancellationException) { throw error }
        catch (error: Exception) { throw ToolException("UPSTREAM_ERROR", "The input firewall could not be reached.", cause = error) }
        if (response.error != null) throw ToolException("UPSTREAM_ERROR", "The input firewall rejected the lookup.")
        val revealed = response.value
        if (!response.found || revealed == null) return null
        val expected = ReferenceFormat.tagForFirewallCategory(response.category ?: category)
        if (expected != null && expected != tag) {
            throw ToolException("INVALID_INPUT", "The tag does not match this placeholder.", publicHint = "Call resolve again with tag=$expected.")
        }
        return ResolvedValue(revealed, RESOLVER)
    }

    companion object { const val RESOLVER = "firewall_vault" }
}
