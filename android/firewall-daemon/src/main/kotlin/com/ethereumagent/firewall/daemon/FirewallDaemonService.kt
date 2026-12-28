package com.ethereumagent.firewall.daemon

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.SystemClock
import com.ethereumagent.firewall.contract.FirewallError
import com.ethereumagent.firewall.pii.core.NON_REVEALABLE_CATEGORIES
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.contract.ModelStatus
import com.ethereumagent.firewall.contract.RedactedEntity
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.firewall.contract.RevealResponse
import com.ethereumagent.firewall.ipc.IFirewallCallback
import com.ethereumagent.firewall.ipc.IFirewallService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json

class FirewallDaemonService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val processMutex = Mutex()
    private val json = Json { ignoreUnknownKeys = true }

    private val binder = object : IFirewallService.Stub() {
        override fun process(requestJson: String, callback: IFirewallCallback) {
            scope.launch {
                val response = processRequest(requestJson)
                runCatching {
                    callback.onResult(json.encodeToString(FirewallResponse.serializer(), response))
                }
            }
        }

        override fun reveal(requestJson: String, callback: IFirewallCallback) {
            scope.launch {
                val response = revealRequest(requestJson)
                runCatching {
                    callback.onResult(json.encodeToString(RevealResponse.serializer(), response))
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder = binder

    private suspend fun revealRequest(requestJson: String): RevealResponse {
        val request = runCatching { json.decodeFromString(RevealRequest.serializer(), requestJson) }
            .getOrElse { return RevealResponse("unknown", "", error = FirewallError("INVALID_REQUEST", "Request JSON is invalid")) }
        if (request.sessionId.isBlank() || request.placeholder.length > 128) {
            return RevealResponse(request.requestId, request.placeholder, error = FirewallError("INVALID_REQUEST", "Session is blank or placeholder is too long"))
        }
        val entry = (application as FirewallDaemonApplication).vault.reveal(request.sessionId, request.placeholder)
        // Wallet secrets (private keys, seed phrases) are redacted but never handed out, not even to the agent's tools.
        if (entry != null && entry.category in NON_REVEALABLE_CATEGORIES) {
            return RevealResponse(request.requestId, request.placeholder, found = false, category = entry.category)
        }
        return RevealResponse(request.requestId, request.placeholder, found = entry != null, category = entry?.category, value = entry?.value)
    }

    private suspend fun processRequest(requestJson: String): FirewallResponse {
        val started = SystemClock.elapsedRealtime()
        val request = runCatching { json.decodeFromString(FirewallRequest.serializer(), requestJson) }
            .getOrElse {
                return errorResponse("unknown", "INVALID_REQUEST", "Request JSON is invalid", started)
            }
        if (request.sessionId.isBlank() || request.text.toByteArray().size > MAX_INPUT_BYTES) {
            return errorResponse(request.requestId, "INVALID_REQUEST", "Session is blank or text exceeds 64 KiB", started)
        }
        return processMutex.withLock {
            runCatching {
                (application as FirewallDaemonApplication).redactor.redact(request.sessionId, request.text)
            }.fold(
                onSuccess = { result ->
                    FirewallResponse(
                        requestId = request.requestId,
                        processedText = result.processedText,
                        entities = result.replacements.map {
                            RedactedEntity(it.placeholder, it.category, it.source, it.confidence)
                        },
                        warnings = result.warnings,
                        modelStatus = ModelStatus.READY,
                        durationMs = SystemClock.elapsedRealtime() - started,
                    )
                },
                onFailure = {
                    errorResponse(
                        request.requestId,
                        "PII_ENGINE_UNAVAILABLE",
                        it.message?.take(160) ?: "PII processing failed",
                        started,
                    )
                },
            )
        }
    }

    private fun errorResponse(requestId: String, code: String, message: String, started: Long) = FirewallResponse(
        requestId = requestId,
        modelStatus = ModelStatus.UNAVAILABLE,
        durationMs = SystemClock.elapsedRealtime() - started,
        error = FirewallError(code, message),
    )

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private companion object { const val MAX_INPUT_BYTES = 65_536 }
}
