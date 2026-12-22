package com.baseapp.android.api

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.BufferedSource
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A finished answer, 2xx or not: the caller reads the status. */
class HttpResponse(val status: Int, val body: String)

/**
 * A long-lived answer from [HttpTransport.stream] (a server-sent event
 * stream). [status] and [retryAfterSeconds] come with the headers; a non-2xx
 * answer has no lines. Read lines until null, and [close] when done.
 */
class HttpStream(
    val status: Int,
    val retryAfterSeconds: Double?,
    private val read: suspend () -> String?,
    private val onClose: () -> Unit = {},
) {
    /** The next line without its terminator (blank lines included); null at the end of the stream. */
    suspend fun readLine(): String? = read()

    fun close() = onClose()
}

/**
 * The app's one way to send an HTTP request: the timeouts, the single retry
 * and the transport error mapping live here and nowhere else. `ApiClient`
 * (the project's own /api), the auth clients, GraphQL, uploads and update
 * downloads all call `send`.
 *
 * - Connect 15 s; read and write 60 s; each attempt's call timeout is what
 *   is left of the call's budget (60 s unless the caller passes one).
 * - OkHttp never resends on its own (`retryOnConnectionFailure(false)`).
 *   `send` retries once, after 0.5 to 1.5 s, when the request was never
 *   sent (no `requestHeadersStart`: DNS, refused, no route, TLS, a connect
 *   timeout), or when it is idempotent and the connection dropped after
 *   sending. An answer, including a 5xx, is never retried.
 * - A failure that is not an answer becomes `ApiException.Offline` (nothing
 *   was sent) or `ApiException.Timeout` (it may have arrived), including an
 *   expired budget. Cancelling the coroutine throws `CancellationException`:
 *   never retried, and `ApiException.messageFor` shows nothing for it.
 *
 * `stream` is the long-lived twin (live/LiveQuery.kt's relay stream): no
 * call timeout, no retry, and a 60 s read timeout (the relay heartbeats
 * every 15 s, so a stream silent for 60 s is dead).
 */
class HttpTransport(
    connectTimeoutMs: Long = CONNECT_TIMEOUT_MS,
    readTimeoutMs: Long = READ_WRITE_TIMEOUT_MS,
    writeTimeoutMs: Long = READ_WRITE_TIMEOUT_MS,
    val budgetMs: Long = BUDGET_MS,
    val retryDelayMs: LongRange = RETRY_DELAY_MS,
) {
    val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(writeTimeoutMs, TimeUnit.MILLISECONDS)
        .retryOnConnectionFailure(false)
        .eventListenerFactory { call -> SentListener(call.request().tag(SendProbe::class.java)) }
        .build()

    /** Sends `request` and returns any answer, with its body read as text. */
    suspend fun send(request: Request, idempotent: Boolean): HttpResponse =
        send(request, idempotent) { response -> HttpResponse(response.code, response.body?.string().orEmpty()) }

    /**
     * Sends `request`, and runs `read` on the answer (2xx or not) inside the
     * call, so the budget covers the body too. `idempotent`: a resend cannot
     * do the work twice (GET, PUT, DELETE, or a call with an Idempotency-Key).
     * `budgetMs`: more than 60 s only for large transfers.
     */
    suspend fun <T> send(
        request: Request,
        idempotent: Boolean,
        budgetMs: Long = this.budgetMs,
        read: (Response) -> T,
    ): T {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(budgetMs)
        var retried = false
        while (true) {
            val probe = SendProbe()
            val call = client.newCall(request.newBuilder().tag(SendProbe::class.java, probe).build())
            call.timeout().timeout(maxOf(remainingMs(deadline), 1), TimeUnit.MILLISECONDS)
            try {
                return call.await(read)
            } catch (error: IOException) {
                // Cancelled by the caller's coroutine: never retried, never shown as offline. (OkHttp's
                // call timeout also cancels the call, so `call.isCanceled()` would turn an expired
                // budget into silence: that stays a Timeout.)
                if (!currentCoroutineContext().isActive) throw CancellationException("The call was cancelled.", error)
                val pause = retryDelayMs.random()
                if (!retried && (!probe.sent || idempotent) && remainingMs(deadline) > pause + 1_000) {
                    retried = true
                    delay(pause)
                    continue
                }
                throw if (probe.sent) ApiException.Timeout(idempotent, error) else ApiException.Offline(error)
            }
        }
    }

    /** [client] without a call timeout, for [stream]; same pool and connect timeout. */
    val streamClient: OkHttpClient by lazy {
        client.newBuilder()
            .readTimeout(STREAM_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    /**
     * Opens a long-lived GET (a server-sent event stream) and returns its
     * status and `Retry-After` at once, then its body line by line. Never
     * retried. Failing to get an answer throws `ApiException.Offline` (not
     * sent) or `ApiException.Timeout`; a read that fails mid-stream throws
     * `ApiException.Timeout`. Cancelling the coroutine, or [HttpStream.close],
     * ends the call.
     */
    suspend fun stream(request: Request): HttpStream {
        val probe = SendProbe()
        val call = streamClient.newCall(request.newBuilder().tag(SendProbe::class.java, probe).build())
        val response = try {
            call.awaitResponse()
        } catch (error: IOException) {
            throw if (probe.sent) ApiException.Timeout(true, error) else ApiException.Offline(error)
        }
        val retryAfter = response.header("Retry-After")?.trim()?.toDoubleOrNull()
        val source = response.body?.source()
        if (response.code !in 200..299 || source == null) {
            response.close()
            return HttpStream(response.code, retryAfter, read = { null })
        }
        return HttpStream(
            status = response.code,
            retryAfterSeconds = retryAfter,
            read = {
                withContext(Dispatchers.IO) {
                    try {
                        source.readBoundedLine(STREAM_MAX_LINE_BYTES)
                    } catch (error: IOException) {
                        if (call.isCanceled()) null else throw ApiException.Timeout(true, error)
                    }
                }
            },
            onClose = {
                call.cancel()
                response.close()
            },
        )
    }

    private fun remainingMs(deadline: Long) = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())

    /** Set once OkHttp starts writing the request: from then on it may have arrived. */
    private class SendProbe {
        @Volatile
        var sent = false
    }

    private class SentListener(private val probe: SendProbe?) : EventListener() {
        override fun requestHeadersStart(call: Call) {
            probe?.sent = true
        }
    }

    companion object {
        /** The shipped defaults (tests assert them). */
        const val CONNECT_TIMEOUT_MS = 15_000L
        const val READ_WRITE_TIMEOUT_MS = 60_000L
        const val BUDGET_MS = 60_000L
        val RETRY_DELAY_MS = 500L..1_500L
        const val STREAM_READ_TIMEOUT_MS = 60_000L

        /** The most one stream line may hold (256 KB); past it the stream fails instead of buffering without bound. */
        const val STREAM_MAX_LINE_BYTES = 256L * 1024

        /** One connection pool for the whole app. */
        val shared = HttpTransport()

        /** Cancelling the coroutine cancels the call. */
        private suspend fun <T> Call.await(read: (Response) -> T): T = suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { cancel() }
            enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)

                override fun onResponse(call: Call, response: Response) {
                    val result = try {
                        response.use(read)
                    } catch (error: Throwable) {
                        continuation.resumeWithException(error)
                        return
                    }
                    continuation.resume(result)
                }
            })
        }

        /** The answer, left open for its body; cancelling the coroutine cancels the call. */
        private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { cancel() }
            enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)

                override fun onResponse(call: Call, response: Response) {
                    // Cancelled after the answer arrived: close it, or the stream stays open unread.
                    continuation.resume(response) { _, unused, _ -> unused.close() }
                }
            })
        }

        /** The next line without "\n" or "\r\n"; null at the end; IOException past [maxBytes]. */
        private fun BufferedSource.readBoundedLine(maxBytes: Long): String? {
            val newline = indexOf('\n'.code.toByte(), 0, maxBytes + 1)
            if (newline == -1L) {
                val buffered = buffer.size
                if (buffered > maxBytes) throw IOException("stream line over $maxBytes bytes")
                return if (buffered == 0L) null else readUtf8().removeSuffix("\r")
            }
            val line = readUtf8(newline)
            skip(1)
            return line.removeSuffix("\r")
        }
    }
}
