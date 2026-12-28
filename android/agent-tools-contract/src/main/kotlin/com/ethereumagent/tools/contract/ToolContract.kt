package com.ethereumagent.tools.contract

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
data class ToolCallContext(
    val userId: String,
    val chatSessionId: String,
    val walletAddress: String? = null,
    val turnId: String? = null,
)

@Serializable
data class ToolDescriptor(
    val name: String,
    val description: String,
    val inputSchema: JsonObject,
)

@Serializable
sealed interface ToolOutput {
    @Serializable
    data class Json(val value: JsonElement) : ToolOutput

    @Serializable
    data class Text(val value: String) : ToolOutput
}

@Serializable
sealed interface ToolOutcome {
    @Serializable
    data class Success(val output: ToolOutput) : ToolOutcome

    @Serializable
    data class Failure(val error: ToolErrorPayload) : ToolOutcome
}

interface AgentToolRegistry {
    fun descriptors(allowlist: Set<String>? = null): List<ToolDescriptor>

    suspend fun invoke(
        name: String,
        arguments: JsonObject,
        context: ToolCallContext,
    ): ToolOutcome
}

fun interface ToolHandler {
    suspend fun invoke(arguments: JsonObject, context: ToolCallContext): ToolOutput
}
