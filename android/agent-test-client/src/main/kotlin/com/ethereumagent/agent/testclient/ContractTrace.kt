package com.ethereumagent.agent.testclient

import com.ethereumagent.agent.core.LlmException
import com.ethereumagent.agent.testclient.ui.TraceKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.time.TimeSource

internal const val CONTRACT_TRACE_ROLE = "contract.trace"

internal enum class ContractStage(val label: String, val phase: String?, val kind: TraceKind = TraceKind.Tool) {
    REDACTION("firewall.redact", "Checking your message on-device…", TraceKind.Firewall),
    INJECTION("firewall.prompt_injection", "Checking for prompt injection…", TraceKind.Firewall),
    ROUTING("contract.route", "Selecting a contract builder…", TraceKind.Model),
    CATALOG("contract.catalog", "Validating OpenZeppelin options…"),
    REQUIREMENTS("contract.requirements", "Extracting contract requirements…", TraceKind.Model),
    GENERATION("contract.generate", "Generating Solidity…", TraceKind.Model),
    WIZARD_COMPILE("contract.wizard_compile", "Running OpenZeppelin Wizard and compiling…"),
    COMPILATION("contract.compile", "Compiling Solidity on-device…"),
    ANALYSIS("contract.aderyn", "Running on-device security analysis…"),
    MAPPING("contract.mapping", "Checking the requirement mapping…"),
    CLARIFICATION("contract.clarification", "Checking the draft against your requirements…", TraceKind.Model),
    RETRY("contract.repair", null),
    RESUME("contract.resume", "Resuming the contract build…"),
    FINISH("contract.finished", null),
}

internal enum class ContractTraceStatus(val label: String, val marker: String) {
    STARTED("started", "…"),
    PASSED("completed", "✓"),
    FAILED("failed", "✕"),
    CANCELLED("cancelled", "✕"),
    TIMED_OUT("timed out", "✕"),
    INFO("", ""),
}

internal data class ContractTraceEvent(
    val stage: ContractStage,
    val status: ContractTraceStatus,
    val durationMs: Long? = null,
    val detail: String? = null,
    val timeMs: Long = System.currentTimeMillis(),
) {
    // Details are fixed status labels, counts and codes supplied by the pipeline.
    fun line() = TraceLine(
        kind = if (status in setOf(ContractTraceStatus.FAILED, ContractTraceStatus.CANCELLED, ContractTraceStatus.TIMED_OUT)) {
            TraceKind.Error
        } else stage.kind,
        title = listOf(stage.label, status.marker).filter(String::isNotEmpty).joinToString(" "),
        detail = listOfNotNull(status.label.takeIf(String::isNotEmpty), durationMs?.let { "$it ms" }, detail).joinToString(" · "),
        timeMs = timeMs,
    )

    fun encode() = buildJsonObject {
        put("status", status.name)
        durationMs?.let { put("durationMs", it) }
        detail?.let { put("detail", it) }
    }.toString()

    companion object {
        fun decode(stage: String?, payload: String?, timeMs: Long): ContractTraceEvent? {
            val kind = ContractStage.entries.firstOrNull { it.label == stage } ?: return null
            val data = runCatching { Json.parseToJsonElement(payload.orEmpty()) as? JsonObject }.getOrNull() ?: return null
            val status = ContractTraceStatus.entries.firstOrNull { it.name == data.text("status") } ?: return null
            return ContractTraceEvent(kind, status, data.text("durationMs")?.toLongOrNull(), data.text("detail"), timeMs)
        }
    }
}

internal fun interface ContractTrace {
    suspend fun record(event: ContractTraceEvent)

    companion object {
        val None = ContractTrace {}
    }
}

internal suspend fun ContractTrace.note(stage: ContractStage, detail: String, failed: Boolean = false) =
    record(ContractTraceEvent(stage, if (failed) ContractTraceStatus.FAILED else ContractTraceStatus.INFO, detail = detail))

internal suspend fun <T> ContractTrace.measure(
    stage: ContractStage,
    summarize: (T) -> Pair<Boolean, String?> = { true to null },
    action: suspend () -> T,
): T {
    record(ContractTraceEvent(stage, ContractTraceStatus.STARTED))
    val started = TimeSource.Monotonic.markNow()
    fun event(status: ContractTraceStatus, detail: String? = null) =
        ContractTraceEvent(stage, status, started.elapsedNow().inWholeMilliseconds, detail)

    val value = try {
        action()
    } catch (error: CancellationException) {
        val status = if (error is TimeoutCancellationException) ContractTraceStatus.TIMED_OUT else ContractTraceStatus.CANCELLED
        withContext(NonCancellable) { record(event(status)) }
        throw error
    } catch (error: Exception) {
        val detail = (error as? LlmException)?.httpCode?.let { "Model HTTP $it" }
        record(event(ContractTraceStatus.FAILED, detail))
        throw error
    }
    val (ok, detail) = summarize(value)
    record(event(if (ok) ContractTraceStatus.PASSED else ContractTraceStatus.FAILED, detail))
    return value
}
