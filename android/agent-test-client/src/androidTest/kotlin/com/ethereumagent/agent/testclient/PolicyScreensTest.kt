package com.ethereumagent.agent.testclient

import android.content.Context
import androidx.compose.ui.graphics.Color
import com.ethereumagent.agent.testclient.ui.AppTheme
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.PolicyScope
import com.ethereumagent.tools.core.ProposalStep
import com.ethereumagent.tools.core.SimulationStepDecision
import com.ethereumagent.tools.core.SkippedTransfer
import com.ethereumagent.tools.storage.EncryptedPolicyStore
import com.ethereumagent.tools.storage.ToolDatabase
import com.ethereumagent.wallet.contract.WalletAccount
import java.security.KeyStore
import java.security.MessageDigest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PolicyScreensTest {
    @get:Rule val compose = createComposeRule()

    @Test fun policyChangesAreVerifiedByTheStoreNotTheUi() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "policy-screen-test.db"
        val owner = WalletAccount("0x" + "12".repeat(20), 1)
        val passphrase = "instrumentation phrase"
        context.deleteDatabase(name)
        val database = ToolDatabase.open(context, name)
        val store = EncryptedPolicyStore(database, name)
        try {
            runBlocking { store.setup(passphrase.toCharArray()) }
            val form = PolicyForm().apply { perTransfer = "0.002" }
            val policyScope = PolicyScope(LOCAL_USER, owner.address, owner.chainId)
            var saved = false
            compose.setContent {
                AppTheme { PassphraseDialog(onCancel = {}, verify = { store.save(policyScope, form.rules()!!, it) }, onSaved = { saved = true }, refusal = { passphraseRefusal(store) }) }
            }
            input("Policy passphrase", "incorrect test phrase")
            compose.onNodeWithText("Confirm").performClick()
            waitFor("Incorrect policy passphrase. Nothing was changed.")
            compose.onNodeWithText("Try again").assertExists()
            assertEquals(0L, runBlocking { store.read(policyScope).revision })
            // Editing the passphrase clears the error, so the button reads "Confirm" again.
            input("Policy passphrase", passphrase)
            compose.onNodeWithText("Confirm").performClick()
            compose.waitUntil(timeoutMillis = 30_000) { saved }
            assertEquals("2000000000000000", runBlocking { store.read(policyScope).rules.transactionLimitWei })
        } finally {
            database.close()
            context.deleteDatabase(name)
            val digest = MessageDigest.getInstance("SHA-256").digest(name.toByteArray()).joinToString("") { "%02x".format(it) }
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("agent.transfer-policy.$digest")
        }
    }

    @Test fun partialReviewDisplaysSkipReasonAndOriginalIndexes() {
        val to = "0x" + "34".repeat(20)
        val plan = ExecutionPlan(
            ticketId = "ticket-test", userId = LOCAL_USER, sessionId = "s", promptId = "p", chainId = 1L,
            from = "0x" + "12".repeat(20),
            steps = listOf(ExecutionPlanStep(1, to, "1", "21000"), ExecutionPlanStep(3, to, "3", "21000")),
            balanceBefore = "1000000", balanceAfter = "957996", estimatedGasCost = "42000", blockNumber = "24000000",
            skippedSteps = listOf(SkippedTransfer(
                ProposalStep(2, "native_transfer", to, "2"),
                SimulationStepDecision(2, "policy_violated", "post_policy", "GAS_LIMIT_EXCEEDED"),
            )),
        )
        val answer = CompletableDeferred<Boolean>()
        compose.setContent { AppTheme { ReviewSheet(PendingReview(plan, "Device test", answer), 0, { Color.Blue }, advanced = true) } }
        compose.onNodeWithText("2 · skipped — gas estimate over your limit").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Blocked by policy").assertExists()
        compose.onNodeWithText("Show review JSON").performScrollTo().performClick()
        compose.onNodeWithText("GAS_LIMIT_EXCEEDED", substring = true).assertExists()
        compose.onNodeWithText("Confirm").performClick()
        assertTrue(runBlocking { withTimeout(5_000) { answer.await() } })
    }

    private fun waitFor(text: String) = compose.waitUntil(timeoutMillis = 30_000) {
        compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
    }

    private fun input(label: String, value: String) {
        compose.onNode(hasContentDescription(label) and hasSetTextAction()).performTextInput(value)
    }
}
