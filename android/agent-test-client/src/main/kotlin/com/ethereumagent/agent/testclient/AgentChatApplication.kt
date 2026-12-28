package com.ethereumagent.agent.testclient

import android.app.Application
import com.ethereumagent.wallet.reown.ReownChains
import com.ethereumagent.wallet.reown.ReownWalletClient
import com.reown.android.Core
import com.reown.android.CoreClient
import com.reown.appkit.client.AppKit
import com.reown.appkit.client.Modal
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Initializes the Reown wallet connection (same setup as wallet-test-client) and owns the chat
 * controller for the whole process, so agent turns keep running while the user is in the wallet app.
 */
class AgentChatApplication : Application() {
    private val mutableWallet = MutableStateFlow<WalletRuntime>(WalletRuntime.Initializing)
    val wallet: StateFlow<WalletRuntime> = mutableWallet.asStateFlow()
    @Volatile private var pendingDeepLink: String? = null

    val chat: ChatController by lazy { ChatController(this) }

    fun walletConnector(): ReownWalletClient? = (wallet.value as? WalletRuntime.Ready)?.connector

    /**
     * Brings the connected wallet app forward so it shows the pending request. WalletConnect only
     * delivers the request over the relay; if the wallet app is in the background (or was killed)
     * its approval prompt never appears on its own.
     */
    fun openWallet() {
        val redirect = runCatching { AppKit.getActiveSession()?.redirect }.getOrNull()?.takeIf { it.isNotBlank() }
        if (redirect == null) { android.util.Log.w("AGENT_WALLET", "the wallet session has no redirect link; open the wallet app manually"); return }
        android.util.Log.i("AGENT_WALLET", "openWallet: bringing the wallet app forward ($redirect)")
        runCatching {
            startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(redirect)).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { android.util.Log.w("AGENT_WALLET", "could not open the wallet app (${it.javaClass.simpleName})") }
    }

    override fun onCreate() {
        super.onCreate()
        val projectId = BuildConfig.REOWN_PROJECT_ID.trim()
        if (projectId.isEmpty()) { mutableWallet.value = WalletRuntime.ConfigurationMissing; return }
        try {
            CoreClient.initialize(
                application = this,
                // Some networks reset connections to the default relay (relay.walletconnect.org); the .com relay is equivalent.
                relayServerUrl = "wss://relay.walletconnect.com?projectId=$projectId",
                metaData = Core.Model.AppMetaData(
                    name = "Ethereum Agent Chat",
                    description = "On-device Ethereum agent test client",
                    url = "https://example.org",
                    icons = emptyList(),
                    redirect = "ethereum-agent-chat://request",
                    linkMode = false,
                ),
                // Relay connection errors are not fatal: the SDK keeps reconnecting. Only AppKit's own result decides Ready/Failed.
                onError = { android.util.Log.w("AGENT_WALLET", "relay error (${it.throwable.javaClass.simpleName})") },
            )
            WalletDiagnostics.register(this)
            AppKit.setChains(ReownChains.supported)
            AppKit.initialize(
                init = Modal.Params.Init(core = CoreClient, coinbaseEnabled = false),
                onSuccess = {
                    runCatching { ReownWalletClient() }
                        .onSuccess { mutableWallet.value = WalletRuntime.Ready(it); WalletDiagnostics.logState() }
                        .onFailure { fail("ReownWalletClient: ${it.message}", it) }
                },
                onError = { fail("AppKit: ${it.throwable.message}", it.throwable) },
            )
        } catch (error: Throwable) { fail("init: ${error.message}", error) }
    }

    fun handleOrQueueDeepLink(value: String?) {
        if (value?.contains("wc_ev") != true) return
        if (wallet.value is WalletRuntime.Ready) dispatch(value) else pendingDeepLink = value
    }

    fun dispatchPendingDeepLink() { pendingDeepLink?.also { pendingDeepLink = null; dispatch(it) } }

    private fun dispatch(value: String) {
        runCatching { AppKit.handleDeepLink(value) { mutableWallet.value = WalletRuntime.Failed("The wallet return link could not be processed") } }
            .onFailure { fail("The wallet return link could not be processed") }
    }

    private fun fail(message: String = "Reown AppKit could not be initialized", error: Throwable? = null) {
        android.util.Log.e("AGENT_WALLET", message + (error?.let { " (${it.javaClass.simpleName})" } ?: ""))
        mutableWallet.value = WalletRuntime.Failed(message)
    }
}

sealed interface WalletRuntime {
    data object ConfigurationMissing : WalletRuntime
    data object Initializing : WalletRuntime
    data class Ready(val connector: ReownWalletClient) : WalletRuntime
    data class Failed(val message: String) : WalletRuntime
}
