package com.ethereumagent.agent.testclient

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.FirewallError
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.contract.ModelStatus
import com.ethereumagent.firewall.contract.RedactedEntity
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.firewall.contract.RevealResponse
import com.ethereumagent.firewall.pii.api.PlaceholderVault
import com.ethereumagent.firewall.pii.core.CompositePiiRedactor
import com.ethereumagent.firewall.pii.core.CryptoValueDetector
import com.ethereumagent.firewall.pii.core.EnsNameDetector
import com.ethereumagent.firewall.pii.core.EthereumAddressDetector
import com.ethereumagent.firewall.pii.core.HashDetector
import com.ethereumagent.firewall.pii.core.InMemoryPlaceholderVault
import com.ethereumagent.firewall.pii.core.NON_REVEALABLE_CATEGORIES
import com.ethereumagent.firewall.pii.core.SecretDetector
import com.ethereumagent.firewall.pii.onnx.GraviteeOnnxPiiDetector
import com.ethereumagent.firewall.pii.onnx.VerifiedHttpModelProvisioner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * The input firewall running inside this app (single-APK build). Same detectors and rules as the
 * firewall daemon: redaction happens on-device before anything reaches the LLM, and wallet secrets
 * are never revealed, not even to tools.
 */
class InProcessFirewall(
    context: Context,
    /**
     * Where placeholders live. The app passes a persistent vault so a chat never gets the same
     * placeholder number for two different values, even across restarts. Created on first use,
     * so it may depend on a database opened after this firewall.
     */
    vaultProvider: () -> PlaceholderVault = { InMemoryPlaceholderVault() },
) : FirewallClient {
    private val vault by lazy(vaultProvider)
    private val onnx = GraviteeOnnxPiiDetector(VerifiedHttpModelProvisioner(context.applicationContext))
    private val redactor by lazy {
        CompositePiiRedactor(
            detectors = listOf(SecretDetector(), HashDetector(), EnsNameDetector(), EthereumAddressDetector(), CryptoValueDetector(), onnx),
            vault = vault,
        )
    }
    private val mutex = Mutex()

    override suspend fun process(request: FirewallRequest): FirewallResponse = withContext(Dispatchers.Default) {
        val started = SystemClock.elapsedRealtime()
        fun error(code: String, message: String) = FirewallResponse(
            requestId = request.requestId, modelStatus = ModelStatus.UNAVAILABLE,
            durationMs = SystemClock.elapsedRealtime() - started, error = FirewallError(code, message),
        )
        if (request.sessionId.isBlank() || request.text.toByteArray().size > MAX_INPUT_BYTES) {
            Log.w(TAG, "stage=redact request=${request.requestId} code=INVALID_REQUEST")
            return@withContext error("INVALID_REQUEST", "Session is blank or text exceeds 64 KiB")
        }
        mutex.withLock {
            runCatching { redactor.redact(request.sessionId, request.text) }.fold(
                onSuccess = { result ->
                    // Never log text or values: only counts, categories and detector sources.
                    Log.i(TAG, "stage=redact request=${request.requestId} entities=${result.replacements.size} " +
                        "categories=${result.replacements.groupingBy { it.category }.eachCount()} " +
                        "sources=${result.replacements.map { it.source }.toSet()} warnings=${result.warnings.size} " +
                        "ms=${SystemClock.elapsedRealtime() - started}")
                    FirewallResponse(
                        requestId = request.requestId, processedText = result.processedText,
                        entities = result.replacements.map { RedactedEntity(it.placeholder, it.category, it.source, it.confidence) },
                        warnings = result.warnings, modelStatus = ModelStatus.READY,
                        durationMs = SystemClock.elapsedRealtime() - started,
                    )
                },
                onFailure = {
                    if (it is CancellationException) throw it
                    Log.e(TAG, "stage=redact request=${request.requestId} code=PII_ENGINE_UNAVAILABLE type=${it.javaClass.simpleName}")
                    error("PII_ENGINE_UNAVAILABLE", it.message?.take(160) ?: "PII processing failed")
                },
            )
        }
    }

    override suspend fun reveal(request: RevealRequest): RevealResponse {
        if (request.sessionId.isBlank() || request.placeholder.length > 128) {
            return RevealResponse(request.requestId, request.placeholder, error = FirewallError("INVALID_REQUEST", "Session is blank or placeholder is too long"))
        }
        val entry = vault.reveal(request.sessionId, request.placeholder)
        if (entry != null && entry.category in NON_REVEALABLE_CATEGORIES) {
            return RevealResponse(request.requestId, request.placeholder, found = false, category = entry.category)
        }
        return RevealResponse(request.requestId, request.placeholder, found = entry != null, category = entry?.category, value = entry?.value)
    }

    /** Downloads/verifies and loads the on-device model ahead of the first message. */
    suspend fun warmUp() {
        val started = SystemClock.elapsedRealtime()
        val response = process(FirewallRequest("warmup", "warmup", "warm up"))
        Log.i(TAG, "stage=warmup status=${response.modelStatus} error=${response.error?.code} ms=${SystemClock.elapsedRealtime() - started}")
    }

    override fun close() { runCatching { onnx.close() } }

    private companion object {
        const val MAX_INPUT_BYTES = 65_536
        const val TAG = "INPUT_FIREWALL"
    }
}
