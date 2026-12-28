package com.ethereumagent.tools.storage

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.room.withTransaction
import com.ethereumagent.tools.core.PolicyScope
import com.ethereumagent.tools.core.PolicySnapshot
import com.ethereumagent.tools.core.PolicySource
import com.ethereumagent.tools.core.TransferPolicy
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

/** Outcome of a policy passphrase check. */
enum class PassphraseCheck {
    ACCEPTED,
    /** Wrong passphrase. Nothing was changed; the attempt counts towards the lockout. */
    REJECTED,
    /** Too many wrong passphrases: refused without being checked until the lockout ends. */
    LOCKED,
}

/**
 * The verifier authorizes edits. Keystore provides automatic, authenticated reads for enforcement.
 *
 * A scope without a saved policy reads as revision 0; the transaction tools refuse transfers for it.
 * Wrong passphrases are counted: after [FREE_ATTEMPTS] in a row every check is refused for a lockout
 * that doubles from 30 s up to 1 h, without running the key derivation.
 */
class EncryptedPolicyStore(
    private val database: ToolDatabase,
    databaseName: String,
    private val clock: () -> Long = System::currentTimeMillis,
) : PolicySource {
    private val dao get() = database.policies()
    private val keyAlias = "agent.transfer-policy." + MessageDigest.getInstance("SHA-256")
        .digest(databaseName.toByteArray()).joinToString("") { "%02x".format(it) }

    suspend fun configured(): Boolean {
        if (dao.credential() == null) {
            check(dao.policyCount() == 0)
            return false
        }
        withContext(Dispatchers.IO) { existingKey() }
        return true
    }

    suspend fun setup(passphrase: CharArray) {
        try {
            require(acceptable(passphrase))
            val salt = ByteArray(32).also(SecureRandom()::nextBytes)
            val verifier = withContext(Dispatchers.Default) { derive(passphrase, salt) }
            try {
                database.withTransaction {
                    check(dao.credential() == null && dao.policyCount() == 0)
                    withContext(Dispatchers.IO) { createKeyForSetup() }
                    dao.insertCredential(PolicyPassphraseEntity(version = 1, salt = salt, verifier = verifier))
                }
            } finally {
                verifier.fill(0)
            }
        } finally {
            passphrase.fill('\u0000')
        }
    }

    /** Revision 0 (no limits chosen) when no policy, or no passphrase at all, exists for [scope]. */
    override suspend fun read(scope: PolicyScope): PolicySnapshot {
        if (dao.credential() == null) return PolicySnapshot(0, TransferPolicy())
        val stored = dao.policy(scope.userId, scope.wallet.lowercase(), scope.chainId)
        return withContext(Dispatchers.IO) {
            val key = existingKey()
            if (stored == null) PolicySnapshot(0, TransferPolicy()) else {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, stored.iv))
                cipher.updateAAD(aad(scope, stored.revision))
                val plaintext = cipher.doFinal(stored.ciphertext)
                try {
                    PolicySnapshot(stored.revision, Json.decodeFromString(TransferPolicy.serializer(), plaintext.decodeToString()))
                } finally {
                    plaintext.fill(0)
                }
            }
        }
    }

    /**
     * Returns false for an incorrect passphrase or during a lockout ([lockedForMs] tells them apart).
     * Every successful edit creates a new revision.
     */
    suspend fun save(scope: PolicyScope, rules: TransferPolicy, passphrase: CharArray): Boolean {
        try {
            if (verify(passphrase) != PassphraseCheck.ACCEPTED) return false
            val wallet = scope.wallet.lowercase()
            return database.withTransaction {
                val previous = dao.policy(scope.userId, wallet, scope.chainId)
                if (previous != null) read(scope) // require an authenticated current revision before replacing it
                val revision = Math.addExact(previous?.revision ?: 0, 1)
                val record = withContext(Dispatchers.IO) {
                    val cipher = Cipher.getInstance(TRANSFORMATION)
                    cipher.init(Cipher.ENCRYPT_MODE, existingKey())
                    cipher.updateAAD(aad(scope, revision))
                    val plaintext = Json.encodeToString(TransferPolicy.serializer(), rules).encodeToByteArray()
                    try {
                        TransferPolicyEntity(scope.userId, wallet, scope.chainId, revision, cipher.iv, cipher.doFinal(plaintext))
                    } finally {
                        plaintext.fill(0)
                    }
                }
                dao.savePolicy(record)
                true
            }
        } finally {
            passphrase.fill('\u0000')
        }
    }

    /** Milliseconds until passphrase checks are accepted again; 0 when not locked. */
    suspend fun lockedForMs(): Long = dao.credential()?.let { remainingLock(it, clock()) } ?: 0

    /** Replaces the passphrase. Saved policies are unaffected (they are encrypted with the Keystore key). */
    suspend fun changePassphrase(current: CharArray, replacement: CharArray): PassphraseCheck {
        try {
            require(acceptable(replacement)) { "The new passphrase must have $MIN_LENGTH to $MAX_LENGTH characters." }
            val result = verify(current)
            if (result != PassphraseCheck.ACCEPTED) return result
            val salt = ByteArray(32).also(SecureRandom()::nextBytes)
            val verifier = withContext(Dispatchers.Default) { derive(replacement, salt) }
            try {
                database.withTransaction { check(dao.replaceCredential(salt, verifier) == 1) }
            } finally {
                verifier.fill(0)
            }
            return PassphraseCheck.ACCEPTED
        } finally {
            current.fill('\u0000'); replacement.fill('\u0000')
        }
    }

    /**
     * For a forgotten passphrase: deletes the passphrase, every saved policy and the policy key.
     * Afterwards no wallet has a policy, so transfers are refused until a new passphrase and new
     * limits are saved. Callers must first re-authenticate the device owner (screen lock).
     */
    suspend fun resetForgottenPassphrase() {
        database.withTransaction {
            dao.deleteAllPolicies()
            dao.deleteCredential()
        }
        withContext(Dispatchers.IO) { store().deleteEntry(keyAlias) }
    }

    /** Checks [passphrase] against the stored verifier, enforcing and updating the lockout. Does not wipe it. */
    private suspend fun verify(passphrase: CharArray): PassphraseCheck {
        val credential = checkNotNull(dao.credential())
        check(credential.version == 1)
        if (remainingLock(credential, clock()) > 0) return PassphraseCheck.LOCKED
        val accepted = passphrase.size in MIN_LENGTH..MAX_LENGTH && run {
            val candidate = withContext(Dispatchers.Default) { derive(passphrase, credential.salt) }
            try { MessageDigest.isEqual(candidate, credential.verifier) } finally { candidate.fill(0) }
        }
        database.withTransaction {
            val current = dao.credential() ?: return@withTransaction
            if (accepted) {
                if (current.failedAttempts != 0 || current.lockedUntilMs != 0L) dao.updateAttempts(0, 0, current.lastFailureMs)
            } else {
                val failures = current.failedAttempts + 1
                val now = clock()
                val lockout = lockoutMs(failures)
                dao.updateAttempts(failures, if (lockout > 0) now + lockout else 0, now)
            }
        }
        return if (accepted) PassphraseCheck.ACCEPTED else PassphraseCheck.REJECTED
    }

    /** A clock set back before the last failure keeps the full lockout instead of lifting it. */
    private fun remainingLock(credential: PolicyPassphraseEntity, now: Long): Long = when {
        credential.lockedUntilMs == 0L -> 0
        now < credential.lastFailureMs -> credential.lockedUntilMs - credential.lastFailureMs
        else -> credential.lockedUntilMs - now
    }.coerceAtLeast(0)

    private fun acceptable(passphrase: CharArray) = passphrase.size in MIN_LENGTH..MAX_LENGTH && passphrase.any { !it.isWhitespace() }

    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun existingKey() = checkNotNull(store().getKey(keyAlias, null) as? SecretKey)

    private fun createKeyForSetup() {
        if (store().containsAlias(keyAlias)) return
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        generator.generateKey()
    }

    private fun derive(passphrase: CharArray, salt: ByteArray): ByteArray {
        val spec = PBEKeySpec(passphrase, salt, 600_000, 256)
        return try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
    }

    private fun aad(scope: PolicyScope, revision: Long): ByteArray {
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use {
            it.writeUTF("agent-transfer-policy-v1")
            it.writeUTF(scope.userId)
            it.writeUTF(scope.wallet.lowercase())
            it.writeLong(scope.chainId)
            it.writeLong(revision)
        }
        return bytes.toByteArray()
    }

    companion object {
        const val MIN_LENGTH = 12
        const val MAX_LENGTH = 128
        /** Wrong passphrases allowed in a row before the lockout starts. */
        const val FREE_ATTEMPTS = 5
        private const val FIRST_LOCKOUT_MS = 30_000L
        private const val MAX_LOCKOUT_MS = 60 * 60_000L

        /** 0 for the first [FREE_ATTEMPTS] - 1 failures, then 30 s, 1 min, 2 min, … capped at 1 h. */
        fun lockoutMs(failures: Int): Long =
            if (failures < FREE_ATTEMPTS) 0 else minOf(FIRST_LOCKOUT_MS shl minOf(failures - FREE_ATTEMPTS, 7), MAX_LOCKOUT_MS)
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
