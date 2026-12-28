package com.ethereumagent.agent.testclient

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.ethereumagent.agent.testclient.ui.ThemeMode

/** UI preferences kept on this device. Advanced mode is OFF by default and only reveals traces. */
class AppPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("agent_app_prefs", Context.MODE_PRIVATE)

    var onboardingDone by mutableStateOf(prefs.getBoolean(ONBOARDING_DONE, false))
        private set
    var advancedMode by mutableStateOf(prefs.getBoolean(ADVANCED_MODE, false))
        private set
    /** Light / Dark / System default (the default). Applies immediately; System follows the device live. */
    var themeMode by mutableStateOf(prefs.getString(THEME_MODE, null)?.let { runCatching { ThemeMode.valueOf(it) }.getOrNull() } ?: ThemeMode.System)
        private set

    /** The chat that was open last, so a restart (e.g. Android killing the app while the wallet is open) returns to it. */
    var lastSessionId: String?
        get() = prefs.getString(LAST_SESSION, null)
        set(v) { prefs.edit().putString(LAST_SESSION, v).apply() }

    fun completeOnboarding() { onboardingDone = true; prefs.edit().putBoolean(ONBOARDING_DONE, true).apply() }
    fun updateAdvancedMode(on: Boolean) { advancedMode = on; prefs.edit().putBoolean(ADVANCED_MODE, on).apply() }
    fun updateThemeMode(mode: ThemeMode) { themeMode = mode; prefs.edit().putString(THEME_MODE, mode.name).apply() }

    private companion object {
        const val ONBOARDING_DONE = "onboarding_done"
        const val ADVANCED_MODE = "advanced_mode"
        const val THEME_MODE = "theme_mode"
        const val LAST_SESSION = "last_session_id"
    }
}
