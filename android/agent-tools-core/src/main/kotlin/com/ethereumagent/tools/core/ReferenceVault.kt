package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext
import com.ethereumagent.tools.contract.ToolException

/**
 * Issues `<Resolved…>` references for raw values, scoped to one chat. A value that already has a
 * reference in the chat keeps it (hex compared case-insensitively), so the same address is always
 * the same reference. Used by the tools' output redaction and by host code that must mention a raw
 * value to the LLM (e.g. the connected wallet address).
 */
class ReferenceVault(
    private val resolutions: ResolutionRepository,
    private val ids: IdGenerator = IdGenerator { prefix -> "$prefix-${java.util.UUID.randomUUID()}" },
) {
    suspend fun referenceFor(context: ToolCallContext, value: String, tag: String, source: String): String {
        if (ReferenceFormat.isReference(value)) return value
        resolutions.findByValue(context, value)?.let { return it.resolvedPlaceholder }
        val reference = ReferenceFormat.mintResolved(ids)
        try {
            resolutions.save(context, StoredResolution(reference, tag, value, reference, source))
        } catch (error: ToolException) { throw error }
        catch (error: Exception) { throw ToolException("RESULT_SAVE_FAILED", "A redacted value could not be saved.", cause = error) }
        return reference
    }
}
