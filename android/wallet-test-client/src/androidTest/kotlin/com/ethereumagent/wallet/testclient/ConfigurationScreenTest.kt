package com.ethereumagent.wallet.testclient

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assume.assumeTrue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConfigurationScreenTest {
    @Test
    fun missingProjectIdShowsSetupWithoutCrashing() {
        assumeTrue(BuildConfig.REOWN_PROJECT_ID.isBlank())
        ActivityScenario.launch(MainActivity::class.java).use {
            it.onActivity { activity ->
                val application = activity.application as WalletTestApplication
                assertEquals(WalletRuntime.ConfigurationMissing, application.runtime.value)
                assertFalse(activity.isFinishing)
            }
        }
    }
}
