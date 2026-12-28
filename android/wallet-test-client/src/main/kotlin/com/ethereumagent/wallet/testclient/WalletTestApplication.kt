package com.ethereumagent.wallet.testclient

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

class WalletTestApplication : Application() {
    private val mutableRuntime = MutableStateFlow<WalletRuntime>(WalletRuntime.Initializing)
    val runtime: StateFlow<WalletRuntime> = mutableRuntime.asStateFlow()

    @Volatile
    private var pendingDeepLink: String? = null

    override fun onCreate() {
        super.onCreate()
        val projectId = BuildConfig.REOWN_PROJECT_ID.trim()
        if (projectId.isEmpty()) {
            mutableRuntime.value = WalletRuntime.ConfigurationMissing
            return
        }

        try {
            val metadata = Core.Model.AppMetaData(
                name = "Ethereum Agent Wallet Test",
                description = "Android Reown payment-request feasibility client",
                url = "https://example.org",
                icons = emptyList(),
                redirect = "ethereum-agent-wallet://request",
                linkMode = false,
            )
            CoreClient.initialize(
                application = this,
                projectId = projectId,
                metaData = metadata,
                onError = { failInitialization() },
            )
            AppKit.setChains(ReownChains.supported)
            AppKit.initialize(
                init = Modal.Params.Init(core = CoreClient, coinbaseEnabled = false),
                onSuccess = {
                    runCatching { ReownWalletClient() }
                        .onSuccess { mutableRuntime.value = WalletRuntime.Ready(it) }
                        .onFailure { failInitialization() }
                },
                onError = { failInitialization() },
            )
        } catch (_: Throwable) {
            failInitialization()
        }
    }

    fun handleOrQueueDeepLink(value: String?) {
        if (value?.contains("wc_ev") != true) return
        if (runtime.value is WalletRuntime.Ready) dispatchDeepLink(value)
        else pendingDeepLink = value
    }

    fun dispatchPendingDeepLink() {
        val value = pendingDeepLink ?: return
        pendingDeepLink = null
        dispatchDeepLink(value)
    }

    private fun dispatchDeepLink(value: String) {
        runCatching {
            AppKit.handleDeepLink(value) {
                mutableRuntime.value = WalletRuntime.Failed("The wallet return link could not be processed")
            }
        }.onFailure { failInitialization("The wallet return link could not be processed") }
    }

    private fun failInitialization(message: String = "Reown AppKit could not be initialized") {
        mutableRuntime.value = WalletRuntime.Failed(message)
    }
}

sealed interface WalletRuntime {
    data object ConfigurationMissing : WalletRuntime
    data object Initializing : WalletRuntime
    data class Ready(val connector: ReownWalletClient) : WalletRuntime
    data class Failed(val message: String) : WalletRuntime
}
