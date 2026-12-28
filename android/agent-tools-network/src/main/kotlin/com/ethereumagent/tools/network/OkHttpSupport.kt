package com.ethereumagent.tools.network

import com.ethereumagent.tools.contract.ToolException
import java.io.IOException
import java.net.SocketTimeoutException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Response
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isCancelled) return
            continuation.resumeWithException(
                if (e is SocketTimeoutException) ToolException("TIMEOUT", "The remote service timed out.", cause = e)
                else ToolException("UPSTREAM_ERROR", "The remote service could not be reached.", cause = e)
            )
        }
        override fun onResponse(call: Call, response: Response) { continuation.resume(response) }
    })
}

internal fun httpFailure(code: Int): ToolException = when (code) {
    408, 504 -> ToolException("TIMEOUT", "The remote service timed out.")
    429 -> ToolException("RATE_LIMITED", "The remote service rate limit was reached.")
    else -> ToolException("UPSTREAM_ERROR", "The remote service returned an error.")
}
