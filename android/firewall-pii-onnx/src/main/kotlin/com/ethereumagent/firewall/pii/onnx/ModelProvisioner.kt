package com.ethereumagent.firewall.pii.onnx

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest

data class ProvisionedModel(val model: File, val vocab: File, val config: File)

fun interface ModelProvisioner {
    suspend fun ensureAvailable(): ProvisionedModel
}

class VerifiedHttpModelProvisioner(
    context: Context,
) : ModelProvisioner {
    private val client = OkHttpClient()
    private val modelDirectory = File(context.noBackupFilesDir, "models/gravitee-bert-small/$REVISION")
    private val mutex = Mutex()

    override suspend fun ensureAvailable(): ProvisionedModel = mutex.withLock {
        withContext(Dispatchers.IO) {
            modelDirectory.mkdirs()
            val model = ensureArtifact(GraviteeModelManifest.model)
            val vocab = ensureArtifact(GraviteeModelManifest.vocab)
            val config = ensureArtifact(GraviteeModelManifest.config)
            ProvisionedModel(model, vocab, config)
        }
    }

    private fun ensureArtifact(artifact: RemoteArtifact): File {
        val destination = File(modelDirectory, artifact.name)
        if (destination.isFile && destination.sha256() == artifact.sha256) return destination
        if (destination.exists()) destination.delete()

        val partial = File(modelDirectory, "${artifact.name}.part")
        if (partial.exists()) partial.delete()
        val request = Request.Builder().url(artifact.url).get().build()
        client.newCall(request).execute().use { response ->
            check(response.isSuccessful) { "MODEL_DOWNLOAD_HTTP_${response.code}" }
            val body = checkNotNull(response.body) { "MODEL_DOWNLOAD_EMPTY_BODY" }
            partial.outputStream().buffered().use { output -> body.byteStream().use { it.copyTo(output) } }
        }
        check(partial.sha256() == artifact.sha256) { "MODEL_CHECKSUM_MISMATCH_${artifact.name}" }
        check(partial.renameTo(destination)) { "MODEL_INSTALL_FAILED_${artifact.name}" }
        return destination
    }

    private fun File.sha256(): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(this).use { input ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private companion object { const val REVISION = GraviteeModelManifest.revision }
}
