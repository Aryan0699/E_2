package com.ethereumagent.agent.testclient

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Alignment
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ethereumagent.agent.core.PromptInjectionReview
import com.ethereumagent.agent.core.PromptInjectionVerdict
import com.ethereumagent.agent.testclient.ui.App
import com.ethereumagent.agent.testclient.ui.AppButton
import com.ethereumagent.agent.testclient.ui.AppDialog
import com.ethereumagent.agent.testclient.ui.AppIcon
import com.ethereumagent.agent.testclient.ui.AppIcons
import com.ethereumagent.agent.testclient.ui.AppType
import com.ethereumagent.agent.testclient.ui.ButtonVariant
import com.ethereumagent.agent.testclient.ui.T
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

private class PendingInjectionReview(val review: PromptInjectionReview) {
    val decision = CompletableDeferred<Boolean>()
}

internal class PromptInjectionReviews {
    private val pending = mutableStateListOf<PendingInjectionReview>()
    val current: PromptInjectionReview? get() = pending.firstOrNull()?.review

    suspend fun request(review: PromptInjectionReview): Boolean {
        val request = PendingInjectionReview(review)
        try {
            withContext(Dispatchers.Main.immediate) { pending.add(request) }
            return request.decision.await()
        } finally {
            withContext(NonCancellable + Dispatchers.Main.immediate) { pending.remove(request) }
        }
    }

    fun decide(review: PromptInjectionReview, allow: Boolean) {
        pending.firstOrNull { it.review == review }?.decision?.complete(allow)
    }

    fun cancel(sessionId: String): Boolean =
        pending.firstOrNull { it.review.sessionId == sessionId }?.decision?.complete(false) == true

    fun cancelAll() { pending.toList().forEach { it.decision.complete(false) } }
}

@Composable
internal fun PromptInjectionWarning(reviews: PromptInjectionReviews, currentSessionId: String, chatTitle: (String) -> String) {
    val review = reviews.current ?: return
    val highRisk = review.verdict == PromptInjectionVerdict.HIGH_RISK
    val title = if (highRisk) "Possible prompt injection" else "Safety check unavailable"
    val detail = if (highRisk) "This message may contain instructions that try to override the agent."
        else "The app could not check this message for prompt injection."

    key(review.promptId) {
        AppDialog(onDismiss = { reviews.decide(review, allow = false) }) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AppIcon(AppIcons.Alert, if (highRisk) App.colors.danger else App.colors.warning, 22.dp)
                T(title, AppType.TitleM)
            }
            if (review.sessionId != currentSessionId) {
                T(chatTitle(review.sessionId), AppType.Label, App.colors.text2)
            }
            T("$detail Allow sends the redacted message to the LLM.", AppType.Body, App.colors.text2)
            Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                AppButton("Cancel", { reviews.decide(review, allow = false) }, variant = ButtonVariant.Secondary, fill = false)
                AppButton("Allow", { reviews.decide(review, allow = true) }, variant = if (highRisk) ButtonVariant.Danger else ButtonVariant.Primary, fill = false)
            }
        }
    }
}
