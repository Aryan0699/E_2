package com.ethereumagent.firewall.ipc

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import com.ethereumagent.firewall.contract.FirewallClient
import com.ethereumagent.firewall.contract.FirewallRequest
import com.ethereumagent.firewall.contract.FirewallResponse
import com.ethereumagent.firewall.contract.RevealRequest
import com.ethereumagent.firewall.contract.RevealResponse
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class BinderFirewallClient(
    context: Context,
) : FirewallClient {
    private val json = Json { ignoreUnknownKeys = true }
    private val appContext = context.applicationContext
    private val connectMutex = Mutex()
    @Volatile private var service: IFirewallService? = null
    @Volatile private var closed = false
    private var pendingConnection: CompletableDeferred<IFirewallService>? = null

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            IFirewallService.Stub.asInterface(binder).also {
                service = it
                pendingConnection?.complete(it)
            }
        }

        override fun onServiceDisconnected(name: ComponentName) {
            service = null
        }

        override fun onBindingDied(name: ComponentName) {
            service = null
            pendingConnection?.completeExceptionally(IllegalStateException("DAEMON_BINDING_DIED"))
        }

        override fun onNullBinding(name: ComponentName) {
            pendingConnection?.completeExceptionally(IllegalStateException("DAEMON_NULL_BINDING"))
        }
    }

    override suspend fun process(request: FirewallRequest): FirewallResponse {
        val remote = connectedService()
        val payload = json.encodeToString(FirewallRequest.serializer(), request)
        return suspendCancellableCoroutine { continuation ->
            val callback = object : IFirewallCallback.Stub() {
                override fun onResult(responseJson: String) {
                    runCatching { json.decodeFromString(FirewallResponse.serializer(), responseJson) }
                        .onSuccess { if (continuation.isActive) continuation.resume(it) }
                        .onFailure { if (continuation.isActive) continuation.resumeWithException(it) }
                }
            }
            runCatching { remote.process(payload, callback) }
                .onFailure { if (continuation.isActive) continuation.resumeWithException(it) }
        }
    }

    override suspend fun reveal(request: RevealRequest): RevealResponse {
        val remote = connectedService()
        val payload = json.encodeToString(RevealRequest.serializer(), request)
        return suspendCancellableCoroutine { continuation ->
            val callback = object : IFirewallCallback.Stub() {
                override fun onResult(responseJson: String) {
                    runCatching { json.decodeFromString(RevealResponse.serializer(), responseJson) }
                        .onSuccess { if (continuation.isActive) continuation.resume(it) }
                        .onFailure { if (continuation.isActive) continuation.resumeWithException(it) }
                }
            }
            runCatching { remote.reveal(payload, callback) }
                .onFailure { if (continuation.isActive) continuation.resumeWithException(it) }
        }
    }

    private suspend fun connectedService(): IFirewallService {
        check(!closed) { "CLIENT_CLOSED" }
        service?.let { return it }
        val deferred = connectMutex.withLock {
            service?.let { return it }
            pendingConnection?.takeUnless { it.isCompleted } ?: CompletableDeferred<IFirewallService>().also {
                pendingConnection = it
                val intent = Intent().setComponent(ComponentName(DaemonEndpoint.packageName, DaemonEndpoint.serviceClass))
                if (!appContext.bindService(intent, connection, Context.BIND_AUTO_CREATE)) {
                    it.completeExceptionally(IllegalStateException("DAEMON_NOT_INSTALLED_OR_NOT_BINDABLE"))
                }
            }
        }
        return deferred.await()
    }

    override fun close() {
        if (closed) return
        closed = true
        if (service != null || pendingConnection != null) runCatching { appContext.unbindService(connection) }
        service = null
        pendingConnection = null
    }
}
