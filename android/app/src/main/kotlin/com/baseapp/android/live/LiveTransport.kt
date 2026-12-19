package com.baseapp.android.live

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.BufferedSource
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

/**
 * An opened (or refused) relay stream. [status] is 200 for a stream; 401
 * (ticket expired, revoked or spent: fetch a new one), 429 (wait
 * [retryAfterSeconds]) and others are refusals.
 */
class LiveConnection(
    val status: Int,
    val retryAfterSeconds: Double?,
    private val read: suspend () -> String?,
    private val onClose: () -> Unit = {},
) {
    /** The next line without its terminator (blank lines included); null when the stream closed. */
    suspend fun readLine(): String? = read()

    fun close() = onClose()
}

fun interface LiveTransport {
    suspend fun open(url: String): LiveConnection
}

/**
 * Opens the relay's SSE stream with OkHttp (already a dependency). No
 * `Origin` header is sent: native tickets open only requests without one.
 */
class OkHttpLiveTransport(
    private val client: OkHttpClient = OkHttpClient.Builder()
        // The relay sends a heartbeat every 15 s on a quiet stream; one silent for 60 s is dead.
        .readTimeout(60, TimeUnit.SECONDS)
        .callTimeout(0, TimeUnit.SECONDS)
        .build(),
) : LiveTransport {
    override suspend fun open(url: String): LiveConnection {
        val request = Request.Builder()
            .url(url)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .build()
        val call = client.newCall(request)
        val response = call.await()
        val retryAfter = response.header("Retry-After")?.toDoubleOrNull()
        if (response.code != 200) {
            response.close()
            return LiveConnection(response.code, retryAfter, read = { null })
        }
        val source = response.body?.source()
        if (source == null) {
            response.close()
            return LiveConnection(response.code, retryAfter, read = { null })
        }
        return LiveConnection(
            status = 200,
            retryAfterSeconds = retryAfter,
            read = {
                withContext(Dispatchers.IO) {
                    try {
                        readLiveLine(source)
                    } catch (error: IOException) {
                        // Includes a line over the limit: the stream ends and the client reconnects.
                        null
                    }
                }
            },
            onClose = {
                call.cancel()
                response.close()
            },
        )
    }
}

/**
 * The next line without its terminator ("\n", or "\r\n"), blank lines
 * included; null at the end of the stream. A line longer than [maxBytes]
 * throws [LiveStreamTooLargeException] instead of buffering without bound
 * (okio's readUtf8Line has no limit).
 */
internal fun readLiveLine(source: BufferedSource, maxBytes: Long = LiveSseParser.MAX_BYTES.toLong()): String? {
    val newline = source.indexOf('\n'.code.toByte(), 0, maxBytes + 1)
    if (newline == -1L) {
        val buffered = source.buffer.size
        if (buffered > maxBytes) throw LiveStreamTooLargeException()
        // The stream ended: a last unterminated line, or nothing.
        return if (buffered == 0L) null else source.readUtf8().removeSuffix("\r")
    }
    val line = source.readUtf8(newline)
    source.skip(1)
    return line.removeSuffix("\r")
}

private suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            continuation.resumeWithException(e)
        }

        override fun onResponse(call: Call, response: Response) {
            // Cancelled after the response arrived but before it was handed
            // over: close it, or the stream stays open unread.
            continuation.resume(response) { _, unused, _ -> unused.close() }
        }
    })
    continuation.invokeOnCancellation { cancel() }
}
