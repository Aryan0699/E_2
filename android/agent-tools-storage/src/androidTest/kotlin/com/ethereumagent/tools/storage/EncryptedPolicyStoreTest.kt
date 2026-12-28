package com.ethereumagent.tools.storage

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.tools.core.PolicyScope
import com.ethereumagent.tools.core.TransferPolicy
import java.security.KeyStore
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class EncryptedPolicyStoreTest {
    @Test fun policiesRequirePassphraseSurviveRestartAndAuthenticateCiphertext() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "encrypted-policy-test.db"
        context.deleteDatabase(name)
        val scope = PolicyScope("test-user", "0x" + "ab".repeat(20), 1)
        val rules = TransferPolicy(
            transactionLimitWei = "98765432123456789",
            blockedRecipients = setOf("0x" + "dd".repeat(20)),
        )
        var database = ToolDatabase.open(context, name)
        try {
            val store = EncryptedPolicyStore(database, name)
            assertFalse(store.configured())
            store.setup("test-only passphrase".toCharArray())
            assertTrue(store.configured())
            assertFalse(store.save(scope, rules, "incorrect passphrase".toCharArray()))
            assertEquals(0L, store.read(scope).revision)
            assertTrue(store.save(scope, rules, "test-only passphrase".toCharArray()))
            val saved = database.policies().policy(scope.userId, scope.wallet, scope.chainId)!!
            assertFalse(saved.ciphertext.decodeToString().contains(rules.transactionLimitWei!!))
            database.close()

            database = ToolDatabase.open(context, name)
            val reopened = EncryptedPolicyStore(database, name)
            assertTrue(reopened.configured())
            assertEquals(rules, reopened.read(scope).rules)
            assertEquals(0L, reopened.read(scope.copy(chainId = 11_155_111)).revision)
            assertEquals(0L, reopened.read(scope.copy(wallet = "0x" + "12".repeat(20))).revision)
            assertFalse(reopened.save(scope, TransferPolicy(), "incorrect passphrase".toCharArray()))
            assertEquals(rules, reopened.read(scope).rules)
            val corrupt = saved.ciphertext.copyOf().apply { this[0] = (this[0].toInt() xor 1).toByte() }
            database.policies().savePolicy(saved.copy(ciphertext = corrupt))
            assertTrue(runCatching { reopened.read(scope) }.isFailure)
        } finally {
            database.close()
            context.deleteDatabase(name)
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(name.toByteArray()).joinToString("") { "%02x".format(it) }
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("agent.transfer-policy.$digest")
        }
    }

    @Test fun wrongPassphrasesLockOutThenChangeAndResetWork() = runTest {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "policy-lockout-test.db"
        context.deleteDatabase(name)
        var now = 1_000_000_000L
        val scope = PolicyScope("test-user", "0x" + "ab".repeat(20), 1)
        val rules = TransferPolicy(transactionLimitWei = "1000")
        val correct = "correct test passphrase"
        val wrong = "wrong test passphrase"
        val database = ToolDatabase.open(context, name, null)
        try {
            val store = EncryptedPolicyStore(database, name) { now }
            store.setup(correct.toCharArray())
            assertEquals(0L, store.read(scope).revision) // no policy saved yet: the tools refuse transfers

            repeat(EncryptedPolicyStore.FREE_ATTEMPTS - 1) { assertFalse(store.save(scope, rules, wrong.toCharArray())) }
            assertEquals(0L, store.lockedForMs())
            assertFalse(store.save(scope, rules, wrong.toCharArray()))
            assertEquals(30_000L, store.lockedForMs())
            assertFalse("even the right passphrase is refused while locked", store.save(scope, rules, correct.toCharArray()))
            assertEquals(0L, store.read(scope).revision)
            now -= 60_000 // clock set back: the lockout must not end early
            assertEquals(30_000L, store.lockedForMs())
            now += 60_000 + 30_000
            assertEquals(0L, store.lockedForMs())
            assertTrue(store.save(scope, rules, correct.toCharArray()))
            assertEquals(0, database.policies().credential()!!.failedAttempts)

            val replacement = "replacement test phrase"
            assertEquals(PassphraseCheck.REJECTED, store.changePassphrase(wrong.toCharArray(), replacement.toCharArray()))
            assertEquals(PassphraseCheck.ACCEPTED, store.changePassphrase(correct.toCharArray(), replacement.toCharArray()))
            assertFalse(store.save(scope, TransferPolicy(), correct.toCharArray()))
            assertTrue(store.save(scope, TransferPolicy(), replacement.toCharArray()))
            assertEquals(2L, store.read(scope).revision) // the policy saved before the change still decrypted

            store.resetForgottenPassphrase()
            assertFalse(store.configured())
            assertEquals(0L, store.read(scope).revision)
            store.setup("a brand new passphrase".toCharArray())
            assertEquals(0L, store.read(scope).revision)
            assertTrue(store.save(scope, rules, "a brand new passphrase".toCharArray()))
            assertEquals(rules, store.read(scope).rules)
        } finally {
            database.close()
            context.deleteDatabase(name)
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(name.toByteArray()).joinToString("") { "%02x".format(it) }
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("agent.transfer-policy.$digest")
        }
    }

    @Test fun lockoutGrowsAndIsCapped() {
        assertEquals(0L, EncryptedPolicyStore.lockoutMs(4))
        assertEquals(30_000L, EncryptedPolicyStore.lockoutMs(5))
        assertEquals(60_000L, EncryptedPolicyStore.lockoutMs(6))
        assertEquals(3_600_000L, EncryptedPolicyStore.lockoutMs(40))
    }
}
