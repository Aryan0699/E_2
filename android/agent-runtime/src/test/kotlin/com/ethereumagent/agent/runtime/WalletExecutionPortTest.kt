package com.ethereumagent.agent.runtime

import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.StepOutcome
import com.ethereumagent.wallet.contract.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class WalletExecutionPortTest {
    private val from = "0x1000000000000000000000000000000000000000"
    private val account = WalletAccount(from, 11155111)

    /**
     * Behaves like ReownWalletClient: validation errors are thrown before dispatch; a dispatched
     * request sets AwaitingWallet until answered; a second request meanwhile is REQUEST_IN_FLIGHT;
     * cancelling the caller does NOT clear the in-flight request.
     */
    private inner class FakeConnector(var answer: suspend (TransactionRequest) -> WalletSubmission = { WalletSubmission(1, "0x" + "a".repeat(64)) }) : WalletConnector {
        override val state = MutableStateFlow<WalletState>(WalletState.Connected(account))
        val requests = mutableListOf<TransactionRequest>()
        var invalid = false
        override suspend fun sendTransaction(request: TransactionRequest): WalletSubmission {
            if (invalid) throw WalletException(WalletErrorCode.INVALID_REQUEST, "bad")
            if (state.value is WalletState.AwaitingWallet) throw WalletException(WalletErrorCode.REQUEST_IN_FLIGHT, "busy")
            state.value = WalletState.AwaitingWallet(account, 1L)
            requests += request
            try {
                return answer(request).also { state.value = WalletState.Connected(account) }
            } catch (error: WalletException) {
                state.value = WalletState.Failed(error.code, "x", account); throw error
            }
            // On cancellation the state intentionally stays AwaitingWallet (the request is still live).
        }
        override suspend fun disconnect() = Unit
        override fun close() = Unit
    }

    private fun plan(session: String, steps: Int) = ExecutionPlan(
        "ticket-$session", "u", session, "p", 11155111, from,
        (1..steps).map { ExecutionPlanStep(it, "0x2000000000000000000000000000000000000000", "$it", "0") }, "0", "0", "0", "1",
    )

    @Test fun mapsWalletOutcomes() = runTest {
        var rejectNext = false
        val connector = FakeConnector({ if (rejectNext) throw WalletException(WalletErrorCode.USER_REJECTED, "no") else WalletSubmission(1, "0x" + "a".repeat(64)) })
        val port = WalletExecutionPort({ connector }, { true })
        val p = plan("chat-a", 2)
        assertTrue(port.send(p, p.steps[0]) is StepOutcome.Sent)
        rejectNext = true
        assertEquals(StepOutcome.Rejected, port.send(p, p.steps[1]))
        assertEquals(StepOutcome.Failed("NOT_CONNECTED"), WalletExecutionPort({ null }, { true }).send(p, p.steps[0]))
        assertEquals(TransactionRequest(1, 11155111, from, "0x2000000000000000000000000000000000000000", "1", "0x"), connector.requests[0])
    }

    @Test fun theWalletsClassifiedAnswerDecidesTheOutcome() = runTest {
        val p = plan("chat-a", 1)
        suspend fun outcome(code: WalletErrorCode, walletCode: Int?, reason: WalletErrorReason?) =
            WalletExecutionPort({ FakeConnector({ throw WalletException(code, "x", walletCode = walletCode, walletReason = reason) }) }, { true }).send(p, p.steps[0])
        assertEquals(StepOutcome.Rejected, outcome(WalletErrorCode.USER_REJECTED, 5000, WalletErrorReason.USER_REJECTED))
        assertEquals(StepOutcome.Failed("WALLET_INSUFFICIENT_FUNDS"), outcome(WalletErrorCode.WALLET_FAILURE, -32000, WalletErrorReason.INSUFFICIENT_FUNDS))
        assertEquals(StepOutcome.Unconfirmed("WALLET_OTHER_-32603"), outcome(WalletErrorCode.WALLET_FAILURE, -32603, WalletErrorReason.OTHER))
        assertEquals(StepOutcome.Unconfirmed("WALLET_FAILURE"), outcome(WalletErrorCode.WALLET_FAILURE, null, null))
    }

    @Test fun anErrorBeforeDispatchIsCertainlyNotSent() = runTest {
        val connector = FakeConnector().apply { invalid = true }
        val p = plan("chat-a", 1)
        assertEquals(StepOutcome.Failed("INVALID_REQUEST"), WalletExecutionPort({ connector }, { true }).send(p, p.steps[0]))
    }

    @Test fun aDispatchedRequestThatExpiresIsUnconfirmed() = runTest {
        val connector = FakeConnector({ throw WalletException(WalletErrorCode.REQUEST_EXPIRED, "expired") })
        val p = plan("chat-a", 1)
        assertEquals(StepOutcome.Unconfirmed("REQUEST_EXPIRED"), WalletExecutionPort({ connector }, { true }).send(p, p.steps[0]))
    }

    @Test fun aWalletThatNeverAnswersTimesOutAsUnconfirmedAndTheWalletWasOpened() = runTest {
        val connector = FakeConnector({ awaitCancellation() })
        var opened = 0
        val port = WalletExecutionPort({ connector }, { true }, openWallet = { opened++ }, stepTimeoutMs = 1_000)
        val p = plan("chat-a", 1)
        assertEquals(StepOutcome.Unconfirmed("WALLET_TIMEOUT"), port.send(p, p.steps[0]))
        assertEquals(1, opened)
    }

    @Test fun stoppingBeforeOrDuringARequestIsCancelledOrUnconfirmed() = runTest {
        val stop = CompletableDeferred<Unit>()
        val connector = FakeConnector({ awaitCancellation() })
        val port = WalletExecutionPort({ connector }, { true }, stopSignal = { stop.await() })
        val p = plan("chat-a", 2)
        val inFlight = async { port.send(p, p.steps[0]) }
        delay(100); stop.complete(Unit)
        assertEquals(StepOutcome.Unconfirmed("ABANDONED"), inFlight.await()) // it reached the wallet
        // The abandoned request is still live; with the stop already requested the next step is not asked.
        assertEquals(StepOutcome.Cancelled, port.send(p, p.steps[1]))
        assertEquals(1, connector.requests.size)
    }

    @Test fun theNextStepWaitsForAnAbandonedRequestToEnd() = runTest {
        val connector = FakeConnector({ awaitCancellation() })
        val port = WalletExecutionPort({ connector }, { true }, stepTimeoutMs = 1_000)
        val p = plan("chat-a", 2)
        assertEquals(StepOutcome.Unconfirmed("WALLET_TIMEOUT"), port.send(p, p.steps[0])) // still AwaitingWallet
        connector.answer = { WalletSubmission(2, "0x" + "b".repeat(64)) }
        launch { delay(500); connector.state.value = WalletState.Failed(WalletErrorCode.REQUEST_EXPIRED, "expired", account) }
        val second = port.send(p, p.steps[1])
        assertTrue("waited for the wallet to be free, not REQUEST_IN_FLIGHT: $second", second is StepOutcome.Sent)
    }

    @Test fun concurrentChatsQueueOnTheSingleWallet() = runTest {
        val connector = FakeConnector({ delay(50); WalletSubmission(1, "0x" + "a".repeat(64)) })
        val port = WalletExecutionPort({ connector }, { true })
        val chats = listOf(plan("chat-a", 3), plan("chat-b", 3))
        val outcomes = chats.map { p -> async { p.steps.map { port.send(p, it) } } }.awaitAll().flatten()
        assertTrue("no send failed with REQUEST_IN_FLIGHT: $outcomes", outcomes.all { it is StepOutcome.Sent })
        assertEquals(6, connector.requests.size)
    }

    @Test fun accountPortReadsTheLiveWalletState() = runTest {
        val connector = FakeConnector()
        val ctx = com.ethereumagent.tools.contract.ToolCallContext("u", "s")
        val found = walletAccountPort { connector }.account(ctx)
        assertEquals(from, found!!.address); assertEquals(11155111L, found.chainId)
        connector.state.value = WalletState.Disconnected
        assertNull(walletAccountPort { connector }.account(ctx))
    }
}
