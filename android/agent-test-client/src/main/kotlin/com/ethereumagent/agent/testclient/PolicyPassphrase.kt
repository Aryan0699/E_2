package com.ethereumagent.agent.testclient

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.util.Log
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.testclient.ui.*
import com.ethereumagent.tools.storage.EncryptedPolicyStore
import com.ethereumagent.tools.storage.PassphraseCheck
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine

/** "45 s", "2 min", "1 h": how long a passphrase lockout still lasts. */
fun lockoutText(ms: Long): String {
    val seconds = (ms + 999) / 1000
    return when {
        seconds < 60 -> "$seconds s"
        seconds < 3600 -> "${(seconds + 59) / 60} min"
        else -> "${(seconds + 3599) / 3600} h"
    }
}

/** The message for a passphrase the store did not accept. */
suspend fun passphraseRefusal(store: EncryptedPolicyStore): String {
    val locked = store.lockedForMs()
    return if (locked > 0) "Too many wrong passphrases. Try again in ${lockoutText(locked)}. Nothing was changed."
    else "Incorrect policy passphrase. Nothing was changed."
}

internal fun matchesNewPassphrase(passphrase: String, confirmation: String): Boolean =
    passphrase.length >= EncryptedPolicyStore.MIN_LENGTH && passphrase.isNotBlank() && passphrase == confirmation

enum class OwnerCheck { CONFIRMED, DENIED, NO_SCREEN_LOCK }

/**
 * Asks the device owner to confirm with the screen lock (PIN, pattern, password, or a strong
 * biometric). A phone without a secure screen lock cannot confirm anything.
 */
suspend fun confirmDeviceOwner(context: Context, title: String, subtitle: String): OwnerCheck {
    if (context.getSystemService(KeyguardManager::class.java)?.isDeviceSecure != true) return OwnerCheck.NO_SCREEN_LOCK
    return suspendCancellableCoroutine { continuation ->
        val signal = CancellationSignal()
        continuation.invokeOnCancellation { signal.cancel() }
        val prompt = BiometricPrompt.Builder(context)
            .setTitle(title)
            .setSubtitle(subtitle)
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
            .build()
        prompt.authenticate(signal, context.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                if (continuation.isActive) continuation.resume(OwnerCheck.CONFIRMED)
            }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                if (continuation.isActive) continuation.resume(OwnerCheck.DENIED)
            }
        })
    }
}

/** Current passphrase + new passphrase twice. The store checks the current one (with the lockout). */
@Composable
fun ChangePassphraseDialog(store: EncryptedPolicyStore, onDone: () -> Unit, onCancel: () -> Unit) {
    val scope = rememberCoroutineScope()
    var current by remember { mutableStateOf("") }
    var first by remember { mutableStateOf("") }
    var second by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val tooShort = first.isNotEmpty() && first.length < EncryptedPolicyStore.MIN_LENGTH
    val valid = current.isNotEmpty() && first.length <= EncryptedPolicyStore.MAX_LENGTH &&
        matchesNewPassphrase(first, second) && first != current
    AppDialog({ if (!busy) onCancel() }) {
        Tile(AppIcons.Lock, fill = App.colors.primarySubtle, tint = App.colors.primaryText, shape = CircleShape)
        T("Change policy passphrase", AppType.TitleM)
        T("Your saved limits stay as they are. Never use a wallet recovery phrase or private key here.", AppType.Body, App.colors.text2)
        AppTextField("Current passphrase", current, { current = it; error = null }, secret = true, enabled = !busy, error = error)
        AppTextField("New passphrase", first, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) first = it }, secret = true, enabled = !busy,
            helper = "${first.length} / ${EncryptedPolicyStore.MAX_LENGTH} characters",
            error = when {
                tooShort -> "At least ${EncryptedPolicyStore.MIN_LENGTH} characters"
                first.isNotEmpty() && first == current -> "Choose a different passphrase"
                else -> null
            })
        AppTextField("Confirm new passphrase", second, { if (it.length <= EncryptedPolicyStore.MAX_LENGTH) second = it }, secret = true, enabled = !busy,
            error = if (second.isNotEmpty() && second != first) "Passphrases don’t match" else null)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("Cancel", onCancel, Modifier.weight(1f), ButtonVariant.Secondary, enabled = !busy)
            AppButton("Change", {
                val old = current.toCharArray(); val replacement = first.toCharArray()
                current = ""; first = ""; second = ""; busy = true
                scope.launch {
                    try {
                        when (store.changePassphrase(old, replacement)) {
                            PassphraseCheck.ACCEPTED -> { Log.i("TRANSFER_POLICY", "stage=settings code=PASSPHRASE_CHANGED"); onDone() }
                            else -> error = passphraseRefusal(store)
                        }
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { error = "Could not change the passphrase. Nothing was changed." }
                    finally { old.fill('\u0000'); replacement.fill('\u0000'); busy = false }
                }
            }, Modifier.weight(1f), enabled = valid, loading = busy)
        }
    }
}

/**
 * Forgotten passphrase: after the screen-lock check, deletes the passphrase and every saved policy.
 * Transfers are then refused for every wallet until a new passphrase and new limits are saved.
 */
@Composable
fun ResetPassphraseDialog(store: EncryptedPolicyStore, onReset: () -> Unit, onCancel: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    AppDialog({ if (!busy) onCancel() }) {
        Tile(AppIcons.Alert, fill = App.colors.dangerSubtle, tint = App.colors.danger, shape = CircleShape)
        T("Forgot your policy passphrase?", AppType.TitleM)
        T("It can’t be recovered. Resetting deletes the passphrase and all saved transfer limits and blocked addresses, for every wallet. " +
            "Transfers have no limits until you create a new passphrase and save new limits.", AppType.Body, App.colors.text2)
        T("You’ll confirm with your phone’s screen lock.", AppType.Caption, App.colors.text2)
        error?.let { Banner(BannerTone.Error, "Not reset", it) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("Cancel", onCancel, Modifier.weight(1f), ButtonVariant.Secondary, enabled = !busy)
            AppButton("Reset", {
                busy = true; error = null
                scope.launch {
                    try {
                        when (confirmDeviceOwner(context, "Reset policy passphrase", "Deletes all transfer limits")) {
                            OwnerCheck.CONFIRMED -> {
                                store.resetForgottenPassphrase()
                                Log.i("TRANSFER_POLICY", "stage=settings code=PASSPHRASE_RESET")
                                onReset()
                            }
                            OwnerCheck.DENIED -> error = "Screen lock not confirmed. Nothing was changed."
                            OwnerCheck.NO_SCREEN_LOCK -> error = "Set a screen lock (PIN, pattern or password) on this phone first. Nothing was changed."
                        }
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { error = "Could not complete the reset. Reopen this screen to see the current state." }
                    finally { busy = false }
                }
            }, Modifier.weight(1f), loading = busy)
        }
    }
}
