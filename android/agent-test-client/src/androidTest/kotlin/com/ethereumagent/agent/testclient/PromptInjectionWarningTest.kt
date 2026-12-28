package com.ethereumagent.agent.testclient

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.agent.core.PromptInjectionReview
import com.ethereumagent.agent.core.PromptInjectionVerdict.HIGH_RISK
import com.ethereumagent.agent.core.PromptInjectionVerdict.UNAVAILABLE
import com.ethereumagent.agent.testclient.ui.AppTheme
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PromptInjectionWarningTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val reviews = PromptInjectionReviews()

    @Test fun decisionsStayWithTheirTurnAcrossActivityRecreation() = runBlocking {
        showWarnings()
        val first = async(start = CoroutineStart.UNDISPATCHED) {
            reviews.request(PromptInjectionReview("first", "prompt-1", HIGH_RISK))
        }
        val second = async(start = CoroutineStart.UNDISPATCHED) {
            reviews.request(PromptInjectionReview("second", "prompt-2", UNAVAILABLE))
        }
        try {
            compose.onNodeWithText("Possible prompt injection").assertIsDisplayed()
            compose.onNodeWithText("Chat first").assertIsDisplayed()

            compose.activityRule.scenario.recreate()
            showWarnings()
            compose.onNodeWithText("Possible prompt injection").assertIsDisplayed()
            assertFalse(first.isCompleted)
            assertFalse(second.isCompleted)

            compose.onNodeWithText("Allow").performClick()
            assertTrue(withTimeout(5_000) { first.await() })
            compose.onNodeWithText("Safety check unavailable").assertIsDisplayed()
            compose.onNodeWithText("Chat second").assertIsDisplayed()
            assertFalse(second.isCompleted)
            compose.onNodeWithText("Cancel").performClick()
            assertFalse(withTimeout(5_000) { second.await() })
        } finally {
            first.cancel()
            second.cancel()
        }
    }

    @Test fun cancellingAQueuedChatLeavesTheVisibleWarningPending() = runBlocking {
        showWarnings()
        val first = async(start = CoroutineStart.UNDISPATCHED) {
            reviews.request(PromptInjectionReview("first", "prompt-1", HIGH_RISK))
        }
        val second = async(start = CoroutineStart.UNDISPATCHED) {
            reviews.request(PromptInjectionReview("second", "prompt-2", UNAVAILABLE))
        }
        try {
            compose.onNodeWithText("Possible prompt injection").assertIsDisplayed()
            compose.runOnIdle { assertTrue(reviews.cancel("second")) }
            assertFalse(withTimeout(5_000) { second.await() })
            assertFalse(first.isCompleted)
            compose.onNodeWithText("Cancel").performClick()
            assertFalse(withTimeout(5_000) { first.await() })
        } finally {
            first.cancel()
            second.cancel()
        }
    }

    private fun showWarnings() {
        compose.activityRule.scenario.onActivity { activity ->
            activity.setContent { AppTheme { PromptInjectionWarning(reviews, "active") { "Chat $it" } } }
        }
    }
}
