package com.ethereumagent.simulator.revm

import com.ethereumagent.simulator.contract.ExecutionIntent
import com.ethereumagent.simulator.contract.SimulatorErrorCode
import com.ethereumagent.simulator.contract.SimulatorException
import com.ethereumagent.simulator.contract.SimulatorStage
import com.ethereumagent.simulator.core.ChainSnapshot
import com.ethereumagent.simulator.core.ForkStateReader
import com.ethereumagent.simulator.core.NativeEngineSession
import com.ethereumagent.simulator.core.NativeSessionEngine
import com.ethereumagent.simulator.core.NativeStepFacts
import com.ethereumagent.simulator.core.SimulatorLogger
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

class RevmNativeEngine : NativeSessionEngine {
    val version: String
        get() = try {
            val v = NativeRevmBridge.nativeVersion()
            SimulatorLogger.i(SimulatorLogger.TAG_REVM, "DBG-JNI-01", "native library loaded — version=$v")
            v
        } catch (error: Throwable) {
            SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR1", "native library FAILED to load ${error.javaClass.simpleName}")
            throw nativeFailure("Native REVM library could not be loaded", error)
        }

    override suspend fun open(snapshot: ChainSnapshot, intent: ExecutionIntent): NativeEngineSession =
        open(snapshot, intent, null)

    override suspend fun openFork(snapshot: ChainSnapshot, intent: ExecutionIntent, state: ForkStateReader) =
        open(snapshot, intent, RevmForkReader(state))

    private suspend fun open(snapshot: ChainSnapshot, intent: ExecutionIntent, reader: RevmForkReader?): NativeEngineSession = withContext(Dispatchers.Default) {
        val input = nativeOpenJson(snapshot, intent)
        SimulatorLogger.d(SimulatorLogger.TAG_REVM, "DBG-JNI-03", "serialized NativeOpenInput length=${input.length} chars")
        val handle = try {
            NativeRevmBridge.nativeOpenSession(input, reader)
        } catch (error: Throwable) {
            SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR2", "nativeOpenSession() threw ${error.javaClass.simpleName}")
            throw nativeFailure("Native REVM session could not be opened", error)
        }
        if (handle <= 0L) {
            SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR3", "nativeOpenSession() returned invalid handle=$handle")
            throw nativeFailure("Native REVM rejected the session")
        }
        SimulatorLogger.i(SimulatorLogger.TAG_REVM, "DBG-JNI-04", "session opened — handle=$handle")
        RevmEngineSession(handle, reader)
    }

    private class RevmEngineSession(
        private val handle: Long,
        private val reader: RevmForkReader?,
    ) : NativeEngineSession {
        private val closed = AtomicBoolean(false)

        override suspend fun runStep(stepIndex: Int): NativeStepFacts = withTimeoutOrNull(60_000) {
            withContext(if (reader == null) Dispatchers.Default else Dispatchers.IO) { runNativeStep(stepIndex) }
        } ?: throw forkFailure("Fork execution timed out")

        private suspend fun runNativeStep(stepIndex: Int): NativeStepFacts {
            SimulatorLogger.d(SimulatorLogger.TAG_REVM, "DBG-JNI-05", "runStep($stepIndex) — handle=$handle closed=${closed.get()}")
            if (closed.get()) throw SimulatorException(
                SimulatorErrorCode.SESSION_INVALID,
                SimulatorStage.SESSION,
                false,
                "Native session is closed",
            )
            val rawJson = try {
                reader?.job = currentCoroutineContext()[Job]
                NativeRevmBridge.nativeRunStep(handle, stepIndex.toLong())
            } catch (error: Throwable) {
                SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR4", "nativeRunStep($stepIndex) threw ${error.javaClass.simpleName}")
                throw nativeFailure("Native REVM returned an invalid result", error)
            } finally {
                reader?.job = null
            }
            currentCoroutineContext().ensureActive()
            SimulatorLogger.d(SimulatorLogger.TAG_REVM, "DBG-JNI-06", "nativeRunStep($stepIndex) raw JSON length=${rawJson.length}")
            val response = try {
                JSON.decodeFromString<NativeEnvelope>(rawJson)
            } catch (error: SimulatorException) {
                throw error
            } catch (error: Throwable) {
                SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR5", "JSON decode of step $stepIndex response failed ${error.javaClass.simpleName}")
                throw nativeFailure("Native REVM returned an invalid result", error)
            }
            return if (response.ok && response.facts != null) {
                val f = response.facts
                f
            } else {
                val errCode = response.error?.code ?: "UNKNOWN"
                val errMsg  = response.error?.message ?: "Native REVM failed"
                SimulatorLogger.e(SimulatorLogger.TAG_REVM, "DBG-JNI-ERR6", "step $stepIndex FAILED — code=$errCode")
                throw when (response.error?.code) {
                    "SESSION_INVALID" -> SimulatorException(
                        SimulatorErrorCode.SESSION_INVALID,
                        SimulatorStage.SESSION,
                        false,
                        errMsg,
                    )
                    "STATE_READ_FAILED" -> forkFailure(errMsg)
                    else -> nativeFailure(errMsg)
                }
            }
        }

        override fun close() {
            if (closed.compareAndSet(false, true)) {
                SimulatorLogger.i(SimulatorLogger.TAG_REVM, "DBG-JNI-08", "close() — handle=$handle")
                runCatching { NativeRevmBridge.nativeCloseSession(handle) }
            } else {
                SimulatorLogger.d(SimulatorLogger.TAG_REVM, "DBG-JNI-09", "close() called on already-closed session — handle=$handle")
            }
        }
    }

    internal companion object {
        val JSON = Json {
            encodeDefaults = true
            explicitNulls = true
            ignoreUnknownKeys = false
        }

        /**
         * Step fields the Rust `StepInput` accepts. It uses `deny_unknown_fields`, so Kotlin-only step metadata
         * (`createdByPriorStep`, `deployment`, used by intent validation and the RPC code check) must not cross the
         * JNI boundary, or every session is rejected. REVM executes steps in order, so it needs neither field.
         */
        private val NATIVE_STEP_FIELDS = setOf("to", "value", "gas", "fees", "nonce", "kind", "data")

        internal fun nativeOpenJson(snapshot: ChainSnapshot, intent: ExecutionIntent): String {
            val encoded = JSON.encodeToJsonElement(NativeOpenInput(snapshot, intent)).jsonObject
            val encodedIntent = encoded.getValue("intent").jsonObject
            val steps = encodedIntent.getValue("steps").jsonArray.map { step ->
                JsonObject(step.jsonObject.filterKeys { it in NATIVE_STEP_FIELDS })
            }
            return JsonObject(encoded + ("intent" to JsonObject(encodedIntent + ("steps" to JsonArray(steps))))).toString()
        }
    }
}

@Serializable
private data class NativeOpenInput(
    val snapshot: ChainSnapshot,
    val intent: ExecutionIntent,
)

@Serializable
private data class NativeEnvelope(
    val ok: Boolean,
    val facts: NativeStepFacts? = null,
    val error: NativeError? = null,
)

@Serializable
private data class NativeError(
    val code: String,
    val message: String,
)

private fun nativeFailure(message: String, cause: Throwable? = null) = SimulatorException(
    SimulatorErrorCode.INTERNAL_ERROR,
    SimulatorStage.NATIVE_OPEN,
    false,
    message,
    cause,
)

/** Called synchronously by REVM from an IO worker. Each read is attached to the simulation's job. */
internal class RevmForkReader(private val state: ForkStateReader) {
    var job: Job? = null

    fun read(method: String, key: String, slot: String?): String? {
        val parent = job ?: return null
        return try {
            runBlocking(parent) {
                try { state.read(method, key, slot) } catch (_: Exception) { null }
            }
        } catch (_: Exception) {
            null
        }
    }
}

private fun forkFailure(message: String) = SimulatorException(
    SimulatorErrorCode.STATE_READ_FAILED,
    SimulatorStage.EXECUTION,
    true,
    message,
)
