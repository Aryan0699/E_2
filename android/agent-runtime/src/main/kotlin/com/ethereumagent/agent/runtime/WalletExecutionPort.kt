package com.ethereumagent.agent.runtime

import com.ethereumagent.tools.core.ConnectedAccount
import com.ethereumagent.tools.core.ConnectedAccountPort
import com.ethereumagent.tools.core.ExecutionPlan
import com.ethereumagent.tools.core.ExecutionPlanStep
import com.ethereumagent.tools.core.StepOutcome
import com.ethereumagent.tools.core.TransactionExecutionPort
import com.ethereumagent.wallet.contract.TransactionRequest
import com.ethereumagent.wallet.contract.WalletConnector
import com.ethereumagent.wallet.contract.WalletErrorCode
import com.ethereumagent.wallet.contract.WalletErrorReason
import com.ethereumagent.wallet.contract.WalletException
import com.ethereumagent.wallet.contract.WalletState
import com.ethereumagent.wallet.contract.WalletSubmission
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

/**
 * [TransactionExecutionPort] on the user's wallet connection.
 *
 * Reliability rules:
 * - One wallet, one request in flight: sends from every chat queue on a process-wide lock, and a
 *   request abandoned earlier (still live in the wallet) is waited out instead of failing the next step.
 * - Every wait is bounded ([stepTimeoutMs]) and the user can stop ([stopSignal]).
 * - The outcome is honest: a request that never reached the wallet is `Failed`/`Cancelled` (certainly
 *   not sent); one that reached it without a definite answer is `Unconfirmed` (maybe sent), to be
 *   settled later from the chain. It is never reported as failed.
 * - Once the request is dispatched, [openWallet] brings the wallet app forward so its approval prompt
 *   is actually shown (WalletConnect only delivers it; nothing else opens the wallet).
 */
class WalletExecutionPort(
    private val connector: () -> WalletConnector?,
    private val reviewer: suspend (ExecutionPlan) -> Boolean,
    /** Progress for the UI: called with a null outcome when a step is handed to the wallet, then with its outcome. */
    private val onStep: (ExecutionPlan, ExecutionPlanStep, StepOutcome?) -> Unit = { _, _, _ -> },
    /** Asks the user to switch the wallet session to a chain; true once the wallet reports it. */
    private val chainSwitcher: suspend (sessionId: String, chainId: Long) -> Boolean = { _, _ -> false },
    /** Brings the wallet app to the foreground so it shows the request. */
    private val openWallet: () -> Unit = {},
    /** Returns when the user stops the execution of this chat (never, by default). */
    private val stopSignal: suspend (sessionId: String) -> Unit = { awaitCancellation() },
    /** Longest wait for one wallet answer; just above WalletConnect's 5-minute request expiry. */
    private val stepTimeoutMs: Long = 330_000,
) : TransactionExecutionPort {

    override suspend fun review(plan: ExecutionPlan): Boolean = reviewer(plan)

    override suspend fun reviewRevertingSwap(plan: ExecutionPlan): Boolean = reviewer(plan)

    override suspend fun ensureChain(sessionId: String, chainId: Long): Boolean = chainSwitcher(sessionId, chainId)

    override suspend fun send(plan: ExecutionPlan, step: ExecutionPlanStep): StepOutcome =
        sendChecked(plan, step) { null }

    override suspend fun sendChecked(
        plan: ExecutionPlan,
        step: ExecutionPlanStep,
        beforeDispatch: suspend () -> String?,
    ): StepOutcome = WALLET_LOCK.withLock {
        val wallet = connector() ?: return@withLock StepOutcome.Failed(WalletErrorCode.NOT_CONNECTED.name).also { onStep(plan, step, it) }
        val outcome = coroutineScope {
            val stop = async { stopSignal(plan.sessionId) }
            try {
                // A request abandoned earlier is still live in the wallet: wait until it ends.
                if (wallet.state.value is WalletState.AwaitingWallet) {
                    val released = async { wallet.state.first { it !is WalletState.AwaitingWallet } }
                    val freed = withTimeoutOrNull(stepTimeoutMs) {
                        select<Boolean> {
                            released.onAwait { true }
                            stop.onAwait { false }
                        }
                    }
                    released.cancel()
                    if (freed == null) return@coroutineScope StepOutcome.Failed(WalletErrorCode.REQUEST_IN_FLIGHT.name)
                    if (!freed) return@coroutineScope StepOutcome.Cancelled
                }
                if (stop.isCompleted) return@coroutineScope StepOutcome.Cancelled
                beforeDispatch()?.let { return@coroutineScope StepOutcome.TicketInvalid(it) }
                if (stop.isCompleted) return@coroutineScope StepOutcome.Cancelled
                onStep(plan, step, null)
                sendOnce(wallet, plan, step, stop)
            } finally {
                stop.cancel()
            }
        }
        onStep(plan, step, outcome)
        outcome
    }

    private suspend fun sendOnce(wallet: WalletConnector, plan: ExecutionPlan, step: ExecutionPlanStep, stop: kotlinx.coroutines.Deferred<Unit>): StepOutcome = coroutineScope {
        val dispatched = AtomicBoolean(false)
        // Unconfined: observe AwaitingWallet the moment the client sets it (just before dispatching).
        val watcher = launch(Dispatchers.Unconfined) {
            wallet.state.first { it is WalletState.AwaitingWallet }
            dispatched.set(true)
            // Open the wallet only once the relay accepted the request (it then carries a request id).
            // Opening it earlier brings the wallet forward before the request exists, so no prompt appears.
            wallet.state.first { it is WalletState.AwaitingWallet && it.requestId != null }
            runCatching { openWallet() }
        }
        val request = TransactionRequest(
            stepIndex = step.stepIndex, chainId = plan.chainId, from = plan.from, to = step.to, value = step.value,
            data = step.data, gas = step.gas, maxFeePerGas = step.maxFeePerGas, maxPriorityFeePerGas = step.maxPriorityFeePerGas,
            deployment = step.deployment != null,
        )
        val sending = async { runCatching { wallet.sendTransaction(request) } }
        val result: Any? = withTimeoutOrNull(stepTimeoutMs) {
            select {
                sending.onAwait { it }
                stop.onAwait { STOPPED }
            }
        }
        watcher.cancel()
        when {
            result == null -> { sending.cancel(); if (dispatched.get()) StepOutcome.Unconfirmed("WALLET_TIMEOUT") else StepOutcome.Failed("WALLET_TIMEOUT") }
            result === STOPPED -> { sending.cancel(); if (dispatched.get()) StepOutcome.Unconfirmed("ABANDONED") else StepOutcome.Cancelled }
            else -> @Suppress("UNCHECKED_CAST") classify(result as Result<WalletSubmission>, dispatched.get())
        }
    }

    companion object {
        /** One wallet per process, one request in flight. */
        private val WALLET_LOCK = Mutex()
        private val STOPPED = Any()

        private val REFUSED_BEFORE_SIGNING = setOf(WalletErrorReason.INSUFFICIENT_FUNDS, WalletErrorReason.UNSUPPORTED)

        /** e.g. WALLET_INSUFFICIENT_FUNDS or WALLET_OTHER_-32603: the wallet's own answer, classified. */
        private fun walletErrorCode(error: WalletException) =
            "WALLET_${error.walletReason!!.name}" + (error.walletCode?.takeIf { error.walletReason == WalletErrorReason.OTHER }?.let { "_$it" } ?: "")

        /** Errors raised before anything could reach the wallet. */
        private val NEVER_SENT = setOf(WalletErrorCode.INVALID_REQUEST, WalletErrorCode.REQUEST_IN_FLIGHT)

        internal fun classify(result: Result<WalletSubmission>, dispatched: Boolean): StepOutcome {
            result.getOrNull()?.let { return StepOutcome.Sent(it.txHash) }
            val error = result.exceptionOrNull()
            if (error is CancellationException) throw error
            return when {
                error is WalletException && error.code == WalletErrorCode.USER_REJECTED -> StepOutcome.Rejected
                error is WalletException && (error.code in NEVER_SENT || !dispatched) -> StepOutcome.Failed(error.code.name)
                // The wallet answered with an error. These reasons mean it refused before signing: not sent.
                error is WalletException && error.walletReason in REFUSED_BEFORE_SIGNING -> StepOutcome.Failed(walletErrorCode(error))
                error is WalletException && error.walletReason != null -> StepOutcome.Unconfirmed(walletErrorCode(error))
                error is WalletException -> StepOutcome.Unconfirmed(error.code.name) // reached the wallet, no definite answer
                dispatched -> StepOutcome.Unconfirmed(WalletErrorCode.INTERNAL_ERROR.name)
                else -> StepOutcome.Failed(WalletErrorCode.INTERNAL_ERROR.name)
            }
        }
    }
}

/** The connected account and its current chain, read from the wallet's live state. */
fun walletAccountPort(connector: () -> WalletConnector?): ConnectedAccountPort = ConnectedAccountPort {
    val account = when (val state = connector()?.state?.value) {
        is WalletState.Connected -> state.account
        is WalletState.AwaitingWallet -> state.account
        is WalletState.Failed -> state.account
        else -> null
    }
    account?.let { ConnectedAccount("eoa", it.address, it.chainId) }
}

/** The wallet connection as the user's wallet reports it right now (for the wallet_status tool). */
fun walletStatePort(connector: () -> WalletConnector?): com.ethereumagent.tools.core.WalletStatePort = com.ethereumagent.tools.core.WalletStatePort {
    when (val state = connector()?.state?.value) {
        null -> com.ethereumagent.tools.core.WalletSnapshot(available = false, connected = false)
        is WalletState.Connected -> com.ethereumagent.tools.core.WalletSnapshot(true, true, state.account.chainId)
        is WalletState.AwaitingWallet -> com.ethereumagent.tools.core.WalletSnapshot(true, true, state.account.chainId, awaitingApproval = true)
        is WalletState.Failed -> com.ethereumagent.tools.core.WalletSnapshot(true, state.account != null, state.account?.chainId, lastError = state.code.name)
        else -> com.ethereumagent.tools.core.WalletSnapshot(available = true, connected = false)
    }
}
