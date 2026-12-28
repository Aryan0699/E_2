package com.ethereumagent.firewall.contract

import kotlinx.serialization.Serializable

@Serializable
data class FirewallRequest(
    val requestId: String,
    val sessionId: String,
    val text: String,
)

@Serializable
data class FirewallResponse(
    val requestId: String,
    val processedText: String? = null,
    val entities: List<RedactedEntity> = emptyList(),
    val warnings: List<String> = emptyList(),
    val modelStatus: ModelStatus = ModelStatus.READY,
    val durationMs: Long = 0,
    val error: FirewallError? = null,
)

@Serializable
data class RedactedEntity(
    val placeholder: String,
    val category: String,
    val source: String,
    val confidence: Float? = null,
)

@Serializable
data class FirewallError(val code: String, val message: String)

@Serializable
enum class ModelStatus { READY, DOWNLOADING, UNAVAILABLE }

/** Asks the daemon for the original value behind a placeholder it issued in the same session. */
@Serializable
data class RevealRequest(
    val requestId: String,
    val sessionId: String,
    val placeholder: String,
)

@Serializable
data class RevealResponse(
    val requestId: String,
    val placeholder: String,
    val found: Boolean = false,
    val category: String? = null,
    val value: String? = null,
    val error: FirewallError? = null,
)

interface FirewallClient : AutoCloseable {
    suspend fun process(request: FirewallRequest): FirewallResponse
    suspend fun reveal(request: RevealRequest): RevealResponse
}
