package com.ethereumagent.firewall.injection.onnx

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import java.io.File
import java.nio.LongBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import kotlin.math.exp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Classifies redacted prompts using model assets bundled into the APK. Runs without network access. */
class ProtectAiOnnxClassifier(context: Context) {
    private val app = context.applicationContext
    private val mutex = Mutex()
    private var runtime: Runtime? = null
    private var closed = false

    suspend fun warmUp() = withContext(Dispatchers.IO) {
        mutex.withLock { loadIfNeeded() }
        Unit
    }

    suspend fun score(redactedText: String): Double = withContext(Dispatchers.IO) {
        mutex.withLock {
            val active = loadIfNeeded()
            val windows = NativeInjectionTokenizer.encodeWindows(active.tokenizer, redactedText.encodeToByteArray())
            windows.maxOf { ids ->
                currentCoroutineContext().ensureActive()
                active.score(ids)
            }
        }
    }

    suspend fun close() = withContext(Dispatchers.IO) {
        mutex.withLock {
            closed = true
            runtime?.close()
            runtime = null
        }
    }

    private fun loadIfNeeded(): Runtime {
        check(!closed)
        return runtime ?: load().also { runtime = it }
    }

    private fun load(): Runtime = try {
        val manifest = app.assets.open("$ASSETS/manifest.json").bufferedReader().use {
            Json.parseToJsonElement(it.readText()).jsonObject
        }
        val hashes = manifest.getValue("sha256").jsonObject
        val model = install("model.onnx", hashes.getValue("model.onnx").jsonPrimitive.content)
        val tokenizerFile = install("tokenizer.json", hashes.getValue("tokenizer.json").jsonPrimitive.content)
        val environment = OrtEnvironment.getEnvironment()
        val session = OrtSession.SessionOptions().use { options ->
            options.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
            options.setIntraOpNumThreads(2)
            environment.createSession(model.absolutePath, options)
        }
        try {
            check(session.inputNames == setOf("input_ids", "attention_mask"))
            check(session.outputNames == setOf("logits"))
            Runtime(environment, session, NativeInjectionTokenizer.open(tokenizerFile.absolutePath))
        } catch (error: Throwable) {
            session.close()
            throw error
        }
    } catch (error: LinkageError) {
        throw IllegalStateException("Prompt injection runtime could not load", error)
    }

    private fun install(name: String, expectedHash: String): File {
        require(expectedHash.matches(Regex("[0-9a-f]{64}")))
        val directory = File(app.noBackupFilesDir, "models/$ASSETS").apply { mkdirs() }
        val file = File(directory, name)
        if (file.isFile && file.sha256() == expectedHash) return file

        val temporary = File.createTempFile(name, ".part", directory)
        try {
            app.assets.open("$ASSETS/$name").use { input ->
                temporary.outputStream().use { output -> input.copyTo(output) }
            }
            check(temporary.sha256() == expectedHash) { "Prompt injection asset failed checksum verification" }
            Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            return file
        } finally {
            temporary.delete()
        }
    }

    private class Runtime(val environment: OrtEnvironment, val session: OrtSession, val tokenizer: Long) : AutoCloseable {
        fun score(ids: LongArray): Double {
            require(ids.size in 1..512)
            val shape = longArrayOf(1, ids.size.toLong())
            val mask = LongBuffer.wrap(LongArray(ids.size) { 1L })
            OnnxTensor.createTensor(environment, LongBuffer.wrap(ids), shape).use { inputIds ->
                OnnxTensor.createTensor(environment, mask, shape).use { attention ->
                    session.run(mapOf("input_ids" to inputIds, "attention_mask" to attention)).use { output ->
                        val logits = (output[0].value as Array<*>).single() as FloatArray
                        check(logits.size == 2 && logits.all { it.isFinite() })
                        // Class 0 is benign and class 1 is injection in the pinned model.
                        return 1.0 / (1.0 + exp(logits[0].toDouble() - logits[1]))
                    }
                }
            }
        }

        override fun close() {
            NativeInjectionTokenizer.close(tokenizer)
            session.close()
        }
    }

    private companion object {
        const val ASSETS = "prompt-injection"
    }
}

private object NativeInjectionTokenizer {
    init { System.loadLibrary("ethereum_agent_injection") }

    external fun open(path: String): Long
    external fun encodeWindows(handle: Long, utf8: ByteArray): Array<LongArray>
    external fun close(handle: Long)
}

private fun File.sha256(): String {
    val digest = MessageDigest.getInstance("SHA-256")
    inputStream().use { input ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}
