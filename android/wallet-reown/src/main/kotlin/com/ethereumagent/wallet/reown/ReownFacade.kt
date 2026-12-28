package com.ethereumagent.wallet.reown

import android.util.Log
import com.ethereumagent.wallet.contract.WalletAccount
import com.reown.appkit.client.AppKit
import com.reown.appkit.client.Modal
import com.reown.appkit.client.models.request.Request
import com.reown.appkit.client.models.request.SentRequestResult

internal data class SentWalletRequest(
    val requestId: Long,
    val chainId: Long,
)

sealed interface WalletResponse {
    data class Success(val value: String) : WalletResponse
    data class Error(val code: Int, val message: String) : WalletResponse
}

internal interface ReownEventListener {
    fun onAccountChanged(account: WalletAccount?)
    fun onResponse(requestId: Long, chainId: Long?, response: WalletResponse)
    fun onRequestExpired(requestId: Long)
    fun onFailure()
}

internal interface ReownFacade {
    fun setListener(listener: ReownEventListener)
    fun currentAccount(): WalletAccount?
    fun request(
        params: String,
        onSent: (SentWalletRequest) -> Unit,
        onError: () -> Unit,
    )
    fun disconnect(onSuccess: () -> Unit, onError: () -> Unit)
}

@Suppress("OVERRIDE_DEPRECATION")
internal class AppKitFacade : ReownFacade, AppKit.ModalDelegate {
    private var listener: ReownEventListener? = null

    override fun setListener(listener: ReownEventListener) {
        this.listener = listener
        AppKit.setDelegate(this)
    }

    override fun currentAccount(): WalletAccount? = runCatching {
        val account = AppKit.getAccount() ?: return null
        // A wallet can update the session to grant a network without any account on it (MetaMask does this
        // when it adds a network permission). AppKit then reports an empty address: that is not a connection.
        if (!WALLET_ADDRESS.matches(account.address)) {
            Log.w(TAG, "session has no account on ${account.chain.id}; reconnect the wallet and allow an account on this network")
            return null
        }
        WalletAccount(account.address, account.chain.chainReference.toLong())
    }.getOrNull()

    override fun request(
        params: String,
        onSent: (SentWalletRequest) -> Unit,
        onError: () -> Unit,
    ) {
        val session = runCatching { AppKit.getActiveSession() }.getOrNull()
        Log.i(TAG, "request: dispatching $ETH_SEND_TRANSACTION topic=${session?.topic?.take(8)} wallet=${session?.redirect}")
        AppKit.request(
            request = Request(method = ETH_SEND_TRANSACTION, params = params),
            onSuccess = { sent ->
                when (sent) {
                    is SentRequestResult.WalletConnect -> {
                        val chainId = sent.chainId.substringAfter(':', sent.chainId).toLongOrNull()
                        Log.i(TAG, "request: published to relay id=${sent.requestId} chain=${sent.chainId} topic=${sent.sessionTopic.take(8)}")
                        if (chainId == null) onError()
                        else onSent(SentWalletRequest(sent.requestId, chainId))
                    }
                    is SentRequestResult.Coinbase -> { Log.w(TAG, "request: unexpected Coinbase result"); onError() }
                }
            },
            onError = { Log.w(TAG, "request: publish failed (${it.javaClass.simpleName})"); onError() },
        )
    }

    override fun disconnect(onSuccess: () -> Unit, onError: () -> Unit) {
        AppKit.disconnect(onSuccess = onSuccess, onError = { onError() })
    }

    override fun onSessionApproved(approvedSession: Modal.Model.ApprovedSession) { Log.i(TAG, "session approved"); refreshAccount() }
    override fun onSessionRejected(rejectedSession: Modal.Model.RejectedSession) = refreshAccount()
    override fun onSessionUpdate(updatedSession: Modal.Model.UpdatedSession) {
        updatedSession.namespaces.forEach { (ns, value) -> Log.i(TAG, "session update $ns: chains=${value.chains} accounts=${value.accounts.size}") }
        refreshAccount()
    }
    @Suppress("DEPRECATION")
    override fun onSessionEvent(sessionEvent: Modal.Model.SessionEvent) = refreshAccount()
    override fun onSessionEvent(sessionEvent: Modal.Model.Event) { Log.i(TAG, "session event ${sessionEvent.name} chain=${sessionEvent.chainId}"); refreshAccount() }
    override fun onSessionExtend(session: Modal.Model.Session) = refreshAccount()

    override fun onSessionDelete(deletedSession: Modal.Model.DeletedSession) {
        Log.i(TAG, "session deleted")
        listener?.onAccountChanged(null)
    }

    override fun onSessionRequestResponse(response: Modal.Model.SessionRequestResponse) {
        Log.i(TAG, "response: method=${response.method} id=${response.result.id} chain=${response.chainId} ok=${response.result is Modal.Model.JsonRpcResponse.JsonRpcResult}")
        if (response.method != ETH_SEND_TRANSACTION) return
        val responseChainId = response.chainId
        val chainId = responseChainId?.substringAfter(':', responseChainId)?.toLongOrNull()
        val mapped = when (val result = response.result) {
            is Modal.Model.JsonRpcResponse.JsonRpcResult -> WalletResponse.Success(result.result)
            is Modal.Model.JsonRpcResponse.JsonRpcError -> WalletResponse.Error(result.code, result.message)
        }
        listener?.onResponse(response.result.id, chainId, mapped)
    }

    override fun onProposalExpired(proposal: Modal.Model.ExpiredProposal) = Unit

    override fun onRequestExpired(request: Modal.Model.ExpiredRequest) {
        Log.w(TAG, "request: expired id=${request.id}")
        listener?.onRequestExpired(request.id)
    }

    override fun onConnectionStateChange(state: Modal.Model.ConnectionState) { Log.i(TAG, "relay: available=${state.isAvailable}") }

    override fun onError(error: Modal.Model.Error) {
        Log.w(TAG, "appkit error (${error.throwable.javaClass.simpleName})")
        listener?.onFailure()
    }

    private fun refreshAccount() {
        listener?.onAccountChanged(currentAccount())
    }

    private companion object {
        const val ETH_SEND_TRANSACTION = "eth_sendTransaction"
        const val TAG = "AGENT_WALLET"
        val WALLET_ADDRESS = Regex("^0x[0-9a-fA-F]{40}$")
    }
}
