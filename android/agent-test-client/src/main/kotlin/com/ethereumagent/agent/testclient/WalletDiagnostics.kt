package com.ethereumagent.agent.testclient

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.util.Log
import androidx.core.content.ContextCompat
import com.reown.appkit.client.AppKit
import com.reown.appkit.client.Modal
import com.reown.appkit.client.models.Session
import com.reown.appkit.client.models.request.Request
import com.reown.appkit.client.models.request.SentRequestResult

/**
 * Debug-only probes for the WalletConnect path, driven over adb:
 *
 *   adb shell am broadcast -a com.ethereumagent.agent.testclient.WALLET_DIAG --es op state
 *   adb shell am broadcast -a com.ethereumagent.agent.testclient.WALLET_DIAG --es op ping
 *   adb shell am broadcast -a com.ethereumagent.agent.testclient.WALLET_DIAG --es op switch --el chain 11155111
 *   adb shell am broadcast -a com.ethereumagent.agent.testclient.WALLET_DIAG --es op sign
 *     (asks the wallet to sign a fixed test message, then opens it, like a transaction; reject it there)
 *
 * Results are logged under AGENT_WALLET. Nothing here signs or sends a transaction.
 */
internal object WalletDiagnostics {
    private const val TAG = "AGENT_WALLET"
    const val ACTION = "com.ethereumagent.agent.testclient.WALLET_DIAG"

    fun register(app: AgentChatApplication) {
        if (!BuildConfig.DEBUG) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                runCatching {
                    when (intent.getStringExtra("op") ?: "state") {
                        "state" -> logState()
                        "ping" -> ping()
                        "switch" -> switchChain(app, intent.getLongExtra("chain", 11_155_111L))
                        "sign" -> signTest(app)
                        else -> Log.w(TAG, "diag: unknown op")
                    }
                }.onFailure { Log.w(TAG, "diag failed: ${it.javaClass.simpleName}") }
            }
        }
        ContextCompat.registerReceiver(app, receiver, IntentFilter(ACTION), ContextCompat.RECEIVER_EXPORTED)
    }

    fun logState() {
        Log.i(TAG, "diag state: selectedChain=${AppKit.getSelectedChain()?.id} account=${AppKit.getAccount()?.let { "${it.address.take(6)}…@${it.chain.id}" }}")
        when (val session = AppKit.getSession()) {
            is Session.WalletConnectSession -> {
                Log.i(TAG, "diag session: topic=${session.topic.take(8)} wallet=${session.metaData?.name} redirect=${session.redirect} expiresInH=${(session.expiry - System.currentTimeMillis() / 1000) / 3600}")
                session.namespaces.forEach { (ns, value) ->
                    Log.i(TAG, "diag namespace $ns: chains=${value.chains} accounts=${value.accounts.map { it.substringBeforeLast(':') + ":" + it.substringAfterLast(':').take(6) }} methods=${value.methods} events=${value.events}")
                }
            }
            null -> Log.w(TAG, "diag session: none")
            else -> Log.i(TAG, "diag session: ${session.javaClass.simpleName}")
        }
    }

    private fun ping() {
        Log.i(TAG, "diag ping: sending wc_sessionPing")
        AppKit.ping(object : Modal.Listeners.SessionPing {
            override fun onSuccess(pingSuccess: Modal.Model.Ping.Success) { Log.i(TAG, "diag ping: wallet answered topic=${pingSuccess.topic.take(8)}") }
            override fun onError(pingError: Modal.Model.Ping.Error) { Log.w(TAG, "diag ping: no answer ($pingError)") }
        })
    }

    private fun switchChain(app: AgentChatApplication, chainId: Long) {
        val params = """[{"chainId":"0x${chainId.toString(16)}"}]"""
        Log.i(TAG, "diag switch: sending wallet_switchEthereumChain $params")
        AppKit.request(
            Request(method = "wallet_switchEthereumChain", params = params),
            onSuccess = { sent ->
                val id = (sent as? SentRequestResult.WalletConnect)?.let { "id=${it.requestId} chain=${it.chainId}" } ?: sent.toString()
                Log.i(TAG, "diag switch: published $id")
                app.openWallet()
            },
            onError = { Log.w(TAG, "diag switch: publish failed: ${it.javaClass.simpleName}") },
        )
    }

    /** personal_sign of a fixed message: shows a wallet prompt without any transaction. */
    private fun signTest(app: AgentChatApplication) {
        val address = AppKit.getAccount()?.address ?: run { Log.w(TAG, "diag sign: no account"); return }
        val message = "0x" + "E2 wallet prompt test - reject me".toByteArray().joinToString("") { "%02x".format(it) }
        Log.i(TAG, "diag sign: sending personal_sign")
        AppKit.request(
            Request(method = "personal_sign", params = """["$message","$address"]"""),
            onSuccess = { sent ->
                val id = (sent as? SentRequestResult.WalletConnect)?.let { "id=${it.requestId} chain=${it.chainId}" } ?: sent.toString()
                Log.i(TAG, "diag sign: published $id")
                app.openWallet()
            },
            onError = { Log.w(TAG, "diag sign: publish failed: ${it.javaClass.simpleName}") },
        )
    }
}
