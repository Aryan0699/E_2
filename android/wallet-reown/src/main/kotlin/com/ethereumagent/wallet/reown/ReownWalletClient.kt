package com.ethereumagent.wallet.reown

import com.ethereumagent.wallet.contract.TransactionRequest
import com.ethereumagent.wallet.contract.TransactionRequests
import com.ethereumagent.wallet.contract.WalletAccount
import com.ethereumagent.wallet.contract.WalletConnector
import com.ethereumagent.wallet.contract.WalletErrorCode
import com.ethereumagent.wallet.contract.WalletErrorReason
import com.ethereumagent.wallet.contract.WalletException
import com.ethereumagent.wallet.contract.WalletState
import com.ethereumagent.wallet.contract.WalletSubmission
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

class ReownWalletClient internal constructor(
    private val facade: ReownFacade,
) : WalletConnector, ReownEventListener {
    constructor() : this(AppKitFacade())

    private val lock = Any()
    private val mutableState = MutableStateFlow<WalletState>(WalletState.Initializing)
    private var pending: PendingRequest? = null
    private var closed = false

    override val state: StateFlow<WalletState> = mutableState.asStateFlow()

    init {
        facade.setListener(this)
        mutableState.value = facade.currentAccount()?.let(WalletState::Connected) ?: WalletState.Disconnected
    }

    /** AppKit can change its selected chain locally without sending a session event. */
    fun refreshAccount() = synchronized(lock) {
        val account = facade.currentAccount()
        val previous = mutableState.value
        if (previous is WalletState.Failed && previous.account == account) return@synchronized
        onAccountChanged(account)
    }

    override suspend fun sendTransaction(request: TransactionRequest): WalletSubmission {
        val account = facade.currentAccount()
            ?: throw WalletException(WalletErrorCode.NOT_CONNECTED, "Connect a wallet before requesting payment")
        TransactionRequests.validateForAccount(request, account)
        val params = TransactionRequests.toEthereumParams(request)

        return suspendCancellableCoroutine { continuation ->
            synchronized(lock) {
                if (closed) {
                    continuation.resumeFailure(WalletErrorCode.INTERNAL_ERROR, "Wallet connection is closed")
                    return@suspendCancellableCoroutine
                }
                if (pending != null) {
                    continuation.resumeFailure(WalletErrorCode.REQUEST_IN_FLIGHT, "Another wallet request is still pending")
                    return@suspendCancellableCoroutine
                }
                pending = PendingRequest(request, account, continuation)
                mutableState.value = WalletState.AwaitingWallet(account)
            }

            continuation.invokeOnCancellation {
                // The WalletConnect request remains live. It is cleared only by a wallet response,
                // expiry, disconnection, or close; cancelling this coroutine cannot recall it.
            }

            try {
                facade.request(
                    params = params,
                    onSent = ::onRequestSent,
                    onError = { finishWithError(WalletErrorCode.WALLET_FAILURE, "The wallet request could not be sent") },
                )
            } catch (_: Throwable) {
                finishWithError(WalletErrorCode.WALLET_FAILURE, "The wallet request could not be sent")
            }
        }
    }

    override suspend fun disconnect() {
        suspendCancellableCoroutine<Unit> { continuation ->
            try {
                facade.disconnect(
                    onSuccess = {
                        onAccountChanged(null)
                        if (continuation.isActive) continuation.resumeWith(Result.success(Unit))
                    },
                    onError = {
                        if (continuation.isActive) {
                            continuation.resumeWith(
                                Result.failure(WalletException(WalletErrorCode.WALLET_FAILURE, "The wallet could not be disconnected")),
                            )
                        }
                    },
                )
            } catch (_: Throwable) {
                if (continuation.isActive) {
                    continuation.resumeWith(
                        Result.failure(WalletException(WalletErrorCode.WALLET_FAILURE, "The wallet could not be disconnected")),
                    )
                }
            }
        }
    }

    override fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
        }
        finishWithError(WalletErrorCode.INTERNAL_ERROR, "Wallet connection closed before the request completed")
        mutableState.value = WalletState.Disconnected
    }

    override fun onAccountChanged(account: WalletAccount?) = synchronized(lock) {
        if (closed) return@synchronized
        val active = pending
        if (account == null) {
            if (active != null) finishWithError(WalletErrorCode.NOT_CONNECTED, "The wallet disconnected before responding")
            mutableState.value = WalletState.Disconnected
            return@synchronized
        }
        if (active != null) {
            when {
                !active.request.from.equals(account.address, ignoreCase = true) ->
                    finishWithError(WalletErrorCode.WRONG_ACCOUNT, "The connected wallet changed before responding")
                active.request.chainId != account.chainId ->
                    finishWithError(WalletErrorCode.WRONG_CHAIN, "The wallet network changed before responding")
                else -> mutableState.value = WalletState.AwaitingWallet(account, active.requestId)
            }
        } else {
            mutableState.value = WalletState.Connected(account)
        }
    }

    override fun onResponse(requestId: Long, chainId: Long?, response: WalletResponse) {
        val active = synchronized(lock) { pending } ?: return
        if (active.requestId != null && active.requestId != requestId) return
        if (chainId != null && chainId != active.request.chainId) {
            finishWithError(WalletErrorCode.INVALID_RESPONSE, "The wallet responded on an unexpected network")
            return
        }
        when (response) {
            is WalletResponse.Error -> {
                // Wallets signal rejection in several ways (EIP-1193 4001, WalletConnect 5000, or only a message).
                val reason = WalletErrorReason.classify(response.code, response.message)
                val code = if (response.code == USER_REJECTED_CODE || reason == WalletErrorReason.USER_REJECTED) WalletErrorCode.USER_REJECTED else WalletErrorCode.WALLET_FAILURE
                val message = if (code == WalletErrorCode.USER_REJECTED) {
                    "The transaction was rejected in the wallet"
                } else {
                    "The wallet returned an error"
                }
                finishWithError(code, message, response.code, reason)
            }
            is WalletResponse.Success -> {
                val hash = extractTransactionHash(response.value)
                if (hash == null) finishWithError(WalletErrorCode.INVALID_RESPONSE, "The wallet returned an invalid transaction hash")
                else finishWithSuccess(requestId, hash)
            }
        }
    }

    override fun onRequestExpired(requestId: Long) {
        val active = synchronized(lock) { pending } ?: return
        if (active.requestId == null || active.requestId == requestId) {
            finishWithError(WalletErrorCode.REQUEST_EXPIRED, "The wallet request expired")
        }
    }

    override fun onFailure() {
        if (synchronized(lock) { pending } != null) {
            finishWithError(WalletErrorCode.WALLET_FAILURE, "The wallet connection failed")
        } else {
            mutableState.value = WalletState.Failed(
                WalletErrorCode.WALLET_FAILURE,
                "The wallet connection failed",
                facade.currentAccount(),
            )
        }
    }

    private fun onRequestSent(sent: SentWalletRequest) {
        val account: WalletAccount
        synchronized(lock) {
            val active = pending ?: return
            if (sent.chainId != active.request.chainId) {
                // Complete outside the synchronized section.
                account = active.account
            } else {
                active.requestId = sent.requestId
                mutableState.value = WalletState.AwaitingWallet(active.account, sent.requestId)
                return
            }
        }
        mutableState.value = WalletState.Failed(
            WalletErrorCode.INVALID_RESPONSE,
            "The wallet request used an unexpected network",
            account,
        )
        finishWithError(WalletErrorCode.INVALID_RESPONSE, "The wallet request used an unexpected network")
    }

    private fun finishWithSuccess(requestId: Long, hash: String) {
        val active = takePending() ?: return
        if (active.continuation.isActive) {
            active.continuation.resumeWith(Result.success(WalletSubmission(requestId, hash)))
        }
        mutableState.value = WalletState.Connected(facade.currentAccount() ?: active.account)
    }

    private fun finishWithError(code: WalletErrorCode, message: String, walletCode: Int? = null, walletReason: WalletErrorReason? = null) {
        val active = takePending() ?: return
        if (active.continuation.isActive) active.continuation.resumeWith(Result.failure(WalletException(code, message, walletCode = walletCode, walletReason = walletReason)))
        mutableState.value = WalletState.Failed(code, message, facade.currentAccount())
    }

    private fun takePending(): PendingRequest? = synchronized(lock) {
        pending.also { pending = null }
    }

    private fun extractTransactionHash(raw: String): String? {
        val candidate = runCatching { Json.parseToJsonElement(raw).jsonPrimitive.contentOrNull }
            .getOrNull()
            ?: raw
        return candidate.takeIf(TRANSACTION_HASH::matches)?.lowercase()
    }

    private data class PendingRequest(
        val request: TransactionRequest,
        val account: WalletAccount,
        val continuation: CancellableContinuation<WalletSubmission>,
        var requestId: Long? = null,
    )

    private fun <T> CancellableContinuation<T>.resumeFailure(code: WalletErrorCode, message: String) {
        if (isActive) resumeWith(Result.failure(WalletException(code, message)))
    }

    private companion object {
        const val USER_REJECTED_CODE = 4001
        val TRANSACTION_HASH = Regex("^0x[0-9a-fA-F]{64}$")
    }
}
