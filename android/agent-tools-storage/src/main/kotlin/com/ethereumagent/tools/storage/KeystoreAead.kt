package com.ethereumagent.tools.storage

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.ByteBuffer
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AES-256-GCM with a non-exportable Android Keystore key. The ciphertext layout is
 * `version (1) | iv length (1) | iv | ciphertext+tag`. [aad] binds a ciphertext to its purpose
 * (e.g. the preference name), so ciphertexts cannot be swapped between slots.
 */
class KeystoreAead(private val alias: String) {
    fun encrypt(plaintext: ByteArray, aad: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key(create = true))
        cipher.updateAAD(aad)
        val sealed = cipher.doFinal(plaintext)
        val iv = cipher.iv
        return ByteBuffer.allocate(2 + iv.size + sealed.size).put(VERSION).put(iv.size.toByte()).put(iv).put(sealed).array()
    }

    /** Throws if the key is gone or the ciphertext was altered, swapped or truncated. */
    fun decrypt(sealed: ByteArray, aad: ByteArray): ByteArray {
        require(sealed.size > 2 && sealed[0] == VERSION) { "Unknown ciphertext format" }
        val ivLength = sealed[1].toInt()
        require(ivLength in 12..16 && sealed.size > 2 + ivLength) { "Truncated ciphertext" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, sealed, 2, ivLength))
        cipher.updateAAD(aad)
        return cipher.doFinal(sealed, 2 + ivLength, sealed.size - 2 - ivLength)
    }

    fun hasKey(): Boolean = store().containsAlias(alias)

    fun deleteKey() { store().deleteEntry(alias) }

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(create: Boolean): SecretKey {
        (store().getKey(alias, null) as? SecretKey)?.let { return it }
        check(create) { "Keystore key $alias is missing" }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    private companion object {
        const val VERSION: Byte = 1
        const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
