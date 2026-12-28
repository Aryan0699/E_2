package com.ethereumagent.firewall.pii.onnx

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import com.ethereumagent.firewall.pii.api.DetectedSpan
import com.ethereumagent.firewall.pii.api.PiiDetector
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.nio.LongBuffer
import kotlin.math.exp

class GraviteeOnnxPiiDetector(
    private val provisioner: ModelProvisioner,
    private val confidenceThreshold: Float = 0.50f,
) : PiiDetector, AutoCloseable {
    private val initializeMutex = Mutex()
    private val inferenceMutex = Mutex()
    private var runtime: Runtime? = null

    override suspend fun detect(text: String): List<DetectedSpan> = withContext(Dispatchers.Default) {
        if (text.isBlank()) return@withContext emptyList()
        val active = initialize()
        inferenceMutex.withLock { active.detect(text, confidenceThreshold) }
    }

    private suspend fun initialize(): Runtime = runtime ?: initializeMutex.withLock {
        runtime ?: provisioner.ensureAvailable().let { model ->
            val environment = OrtEnvironment.getEnvironment()
            val options = OrtSession.SessionOptions().apply {
                setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
                setIntraOpNumThreads(2)
            }
            Runtime(
                environment,
                environment.createSession(model.model.absolutePath, options),
                BertWordPieceTokenizer.fromFile(model.vocab),
                GraviteeLabelMap.fromFile(model.config),
            ).also { runtime = it }
        }
    }

    override fun close() {
        runtime?.close()
        runtime = null
    }

    private class Runtime(
        private val environment: OrtEnvironment,
        private val session: OrtSession,
        private val tokenizer: BertWordPieceTokenizer,
        private val labels: Map<Int, String>,
    ) : AutoCloseable {
        fun detect(text: String, threshold: Float): List<DetectedSpan> {
            val candidates = tokenizer.encodeWindows(text).flatMap { encoded -> runWindow(text, encoded, threshold) }
            return candidates
                .groupBy { Triple(it.start, it.endExclusive, it.category) }
                .map { (_, duplicates) -> duplicates.maxBy { it.confidence ?: 0f } }
                .sortedBy { it.start }
        }

        private fun runWindow(text: String, encoded: EncodedInput, threshold: Float): List<DetectedSpan> {
            val shape = longArrayOf(1, encoded.inputIds.size.toLong())
            OnnxTensor.createTensor(environment, LongBuffer.wrap(encoded.inputIds), shape).use { inputIds ->
                OnnxTensor.createTensor(environment, LongBuffer.wrap(encoded.attentionMask), shape).use { attention ->
                    session.run(mapOf("input_ids" to inputIds, "attention_mask" to attention)).use { output ->
                        @Suppress("UNCHECKED_CAST")
                        val logits = output[0].value as Array<Array<FloatArray>>
                        return aggregate(text, encoded.offsets, logits[0], threshold)
                    }
                }
            }
        }

        private fun aggregate(
            text: String,
            offsets: List<TokenOffset?>,
            logits: Array<FloatArray>,
            threshold: Float,
        ): List<DetectedSpan> {
            val results = mutableListOf<DetectedSpan>()
            var active: Entity? = null
            for (index in offsets.indices) {
                val offset = offsets[index] ?: continue
                val scores = logits[index]
                val labelIndex = scores.indices.maxByOrNull { scores[it] } ?: 0
                val confidence = softmaxProbability(scores, labelIndex)
                val label = labels[labelIndex] ?: error("MODEL_LABEL_MISSING_$labelIndex")
                if (label == "O" || confidence < threshold) {
                    active?.let { results += it.toSpan(text) }
                    active = null
                    continue
                }
                val prefix = label.substringBefore('-')
                val rawCategory = label.substringAfter('-', label)
                val category = category(rawCategory)
                if (prefix == "I" && active?.category == category && offset.start <= active!!.endExclusive + 1) {
                    active = active!!.extend(offset.endExclusive, confidence)
                } else {
                    active?.let { results += it.toSpan(text) }
                    active = Entity(offset.start, offset.endExclusive, category, confidence, 1)
                }
            }
            active?.let { results += it.toSpan(text) }
            return results
        }

        private fun softmaxProbability(values: FloatArray, selected: Int): Float {
            val max = values.maxOrNull() ?: return 0f
            var denominator = 0.0
            values.forEach { denominator += exp((it - max).toDouble()) }
            return (exp((values[selected] - max).toDouble()) / denominator).toFloat()
        }

        override fun close() = session.close()
    }

    private data class Entity(
        val start: Int,
        val endExclusive: Int,
        val category: String,
        val confidenceTotal: Float,
        val tokens: Int,
    ) {
        fun extend(end: Int, confidence: Float) = copy(
            endExclusive = maxOf(endExclusive, end),
            confidenceTotal = confidenceTotal + confidence,
            tokens = tokens + 1,
        )

        fun toSpan(text: String) = DetectedSpan(
            start = start,
            endExclusive = endExclusive,
            category = category,
            source = "gravitee_bert_small_onnx_quantized",
            confidence = confidenceTotal / tokens,
            normalizedValue = text.substring(start, endExclusive).trim().lowercase(),
            priority = 50,
        )
    }

    companion object {
        private fun category(label: String): String = when (label) {
            "FINANCIAL" -> "val"
            "EMAIL_ADDRESS" -> "email"
            "PHONE_NUMBER" -> "phone"
            else -> label.lowercase()
        }
    }
}
