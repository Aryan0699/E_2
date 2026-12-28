package com.ethereumagent.agent.testclient

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import android.util.Log
import com.ethereumagent.tools.storage.KeystoreAead

/**
 * API keys at rest: AES-256-GCM with a non-exportable Android Keystore key, each value bound to its
 * preference name. Values that older builds stored in plaintext in [legacy] are moved in and
 * deleted from there the first time they are read.
 */
class SecretPreferences(context: Context, private val legacy: SharedPreferences) {
    private val prefs = context.getSharedPreferences("agent_chat_secrets", Context.MODE_PRIVATE)
    private val aead = KeystoreAead("agent.settings-secrets")

    fun get(name: String): String {
        legacy.getString(name, null)?.let { plaintext ->
            put(name, plaintext)
            legacy.edit().remove(name).commit()
            return plaintext
        }
        val sealed = prefs.getString(name, null) ?: return ""
        return runCatching { aead.decrypt(Base64.decode(sealed, Base64.NO_WRAP), aad(name)).decodeToString() }
            .getOrElse {
                // Never log the value; the key may be gone (e.g. Keystore reset). The user re-enters it.
                Log.w("AGENT_SETTINGS", "stored secret $name could not be decrypted (${it.javaClass.simpleName})")
                ""
            }
    }

    fun put(name: String, value: String) {
        if (value.isEmpty()) {
            prefs.edit().remove(name).commit()
            return
        }
        val sealed = aead.encrypt(value.toByteArray(), aad(name))
        prefs.edit().putString(name, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()
    }

    private fun aad(name: String) = "agent-settings-secret-v1:$name".toByteArray()
}
