package com.ethereumagent.agent.testclient

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject

internal class ContractUnavailable(message: String) : Exception(message)

internal object AderynBridge {
    private val loaded by lazy { System.loadLibrary("ethereum_agent_contracts") }
    private external fun analyzeNative(input: String): String?

    suspend fun analyze(input: JsonObject): JsonObject = withContext(Dispatchers.Default) {
        try {
            loaded
        } catch (_: LinkageError) {
            throw ContractUnavailable("The on-device analyzer could not be loaded.")
        }
        val result = analyzeNative(input.toString()) ?: throw ContractUnavailable("The on-device scan failed.")
        Json.parseToJsonElement(result).jsonObject
    }
}

internal class ContractCompiler(
    private val context: Context,
    private val createView: (Context) -> WebView = ::WebView,
) {
    private val mutex = Mutex()
    private var enabled = true
    private var active: WebView? = null
    private var port: WebMessagePort? = null
    private var answer: CompletableDeferred<String>? = null

    suspend fun compile(input: JsonObject): JsonObject = mutex.withLock {
        val raw = withContext(Dispatchers.Main.immediate) {
            if (!enabled) throw ContractUnavailable("Compilation was interrupted. Resume the build to continue.")
            val result = CompletableDeferred<String>()
            answer = result
            try {
                start(input.toString(), result)
                withTimeout(90_000) { result.await() }
            } finally {
                release()
            }
        }
        withContext(Dispatchers.Default) { Json.parseToJsonElement(raw).jsonObject }
    }

    fun enable(available: Boolean) {
        enabled = available
        if (!available) release()
    }

    /** Called from the main thread by the Activity and by the renderer callback. */
    fun release() {
        answer?.completeExceptionally(ContractUnavailable("Compilation was interrupted. Resume the build to continue."))
        answer = null
        runCatching { port?.close() }
        port = null
        val view = active
        active = null
        view?.destroy()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun start(payload: String, result: CompletableDeferred<String>) {
        val view = createView(context.applicationContext)
        active = view
        view.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            // URL interception returns a response for every HTTP request, including denials.
            // WebView's network-blocking flag can reject the synthetic origin before interception.
            cacheMode = android.webkit.WebSettings.LOAD_NO_CACHE
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val uri = request.url
                val path = uri.path.orEmpty().removePrefix("/")
                if (request.method == "GET" && uri.scheme == "https" && uri.host == HOST &&
                    uri.port == -1 && uri.query == null && ALLOWED_PATH.matches(path) &&
                    path.split('/').none { it == "." || it == ".." }
                ) {
                    try {
                        val mime = when (path.substringAfterLast('.')) {
                            "html" -> "text/html"
                            "js" -> "application/javascript"
                            "json" -> "application/json"
                            else -> "text/plain"
                        }
                        return WebResourceResponse(mime, "UTF-8", context.assets.open("contract-toolchain/$path"))
                    } catch (_: java.io.IOException) {
                        // Block missing assets and every non-local request.
                    }
                }
                return WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (view !== active || url != PAGE || port != null) return
                val (nativePort, scriptPort) = view.createWebMessageChannel()
                port = nativePort
                nativePort.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
                    override fun onMessage(port: WebMessagePort, message: WebMessage) {
                        if (active !== view) return
                        val text = message.data.orEmpty()
                        if (text.isEmpty() || text.length > 26 * 1024 * 1024) {
                            result.completeExceptionally(ContractUnavailable("Compiler output exceeds the device limit."))
                        } else {
                            result.complete(text)
                        }
                    }
                })
                view.postWebMessage(WebMessage("compile", arrayOf(scriptPort)), Uri.parse(ORIGIN))
                nativePort.postMessage(WebMessage(payload))
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (view === active) release()
                return true
            }
        }
        view.loadUrl(PAGE)
    }

    private companion object {
        const val HOST = "contract-toolchain.android.invalid"
        const val ORIGIN = "https://$HOST"
        const val PAGE = "$ORIGIN/index.html"
        val ALLOWED_PATH = Regex("(?:index\\.html|(?:bridge|worker|wizard|soljson)\\.js|(?:catalog|toolchain)\\.json|sources/@openzeppelin/[A-Za-z0-9_.@/-]+\\.sol)")
    }
}
