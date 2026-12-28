package com.ethereumagent.tools.core

import com.ethereumagent.tools.contract.ToolCallContext

/** Session-scoped in-memory resolutions, calculations and contract names, mirroring RoomToolStore. */
class InMemoryReferenceStore : ResolutionRepository, CalculatorRepository, ContractReferenceRepository {
    private val resolutions = mutableListOf<Pair<Pair<String, String>, StoredResolution>>()
    private val calculations = mutableMapOf<Triple<String, String, String>, String>()
    val contracts = mutableMapOf<String, String>()
    private var counter = 0

    val ids = IdGenerator { prefix -> "$prefix-${(++counter).toString().padStart(12, '0')}" }

    fun ports(): ToolPorts = ToolPorts(this, this, this, ids = ids)

    private fun ToolCallContext.key() = userId to chatSessionId

    override suspend fun addressFor(name: String) = contracts[name.lowercase()]

    override suspend fun find(context: ToolCallContext, placeholder: String, tag: String) =
        resolutions.firstOrNull { it.first == context.key() && it.second.placeholder == placeholder && it.second.tag == tag }?.second

    override suspend fun save(context: ToolCallContext, resolution: StoredResolution) {
        resolutions.removeAll { it.first == context.key() && it.second.placeholder == resolution.placeholder && it.second.tag == resolution.tag }
        resolutions += context.key() to resolution
    }

    override suspend fun value(context: ToolCallContext, reference: String) =
        resolutions.firstOrNull { it.first == context.key() && it.second.resolvedPlaceholder == reference }?.second?.value

    override suspend fun findByValue(context: ToolCallContext, value: String) =
        resolutions.firstOrNull { it.first == context.key() && it.second.value.equals(value, ignoreCase = true) }?.second

    override suspend fun get(context: ToolCallContext, reference: String) =
        calculations[Triple(context.userId, context.chatSessionId, reference)]

    override suspend fun save(context: ToolCallContext, reference: String, value: String, expression: String) {
        calculations[Triple(context.userId, context.chatSessionId, reference)] = value
    }

    /** Test helper: the raw value behind a `<Resolved…>` or `calc_…` reference. */
    suspend fun valueOf(context: ToolCallContext, reference: String): String? =
        if (reference.startsWith("calc_")) get(context, reference) else value(context, reference)

    fun allRawValues(): List<String> = resolutions.map { it.second.value } + calculations.values
}
