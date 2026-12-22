package com.baseapp.android.api

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import kotlin.coroutines.cancellation.CancellationException

/**
 * Every way an `api` call fails, split by what is safe to do next. Show
 * `ApiException.messageFor(e)` (null when the call was cancelled); offer a
 * retry when `safeToRetry`.
 */
sealed class ApiException(
    val safeToRetry: Boolean,
    val userMessage: String,
    cause: Throwable? = null,
) : Exception(userMessage, cause) {
    /** Not sent: no network, DNS, refused, TLS, or a connect that never finished. */
    class Offline(cause: Throwable? = null) :
        ApiException(true, "Couldn't reach the server. Nothing was sent; try again.", cause)

    /** The budget ran out, or the connection dropped after sending: it may have arrived. */
    class Timeout(safeToRetry: Boolean, cause: Throwable? = null) :
        ApiException(safeToRetry, unconfirmed(safeToRetry), cause)

    /** A 5xx, or a body that does not decode. Same rule as Timeout. */
    class Server(val status: Int, safeToRetry: Boolean) : ApiException(safeToRetry, unconfirmed(safeToRetry))

    /** 401 after a refresh, 403, or signed out: sign in. */
    class Auth(val status: Int) : ApiException(false, "Your session has ended. Sign in again.")

    /** Any other 4xx, with the endpoint's `{ error }` text: fix the input. */
    class Validation(val status: Int, val text: String) :
        ApiException(false, text.ifEmpty { "The request was not accepted ($status)." })

    companion object {
        const val GENERIC_MESSAGE = "Something went wrong. Try again."

        /**
         * The one way to turn a caught error into text on screen:
         * `catch (e: Exception) { banner = ApiException.messageFor(e) }`.
         *
         * null for a cancelled call (a coroutine's `CancellationException`,
         * or OkHttp's "Canceled" from `Call.cancel()`, also as a cause): a
         * screen that goes away cancels its work, and that is not a failure.
         * The offline text only for a real connectivity error; [fallback]
         * for an error that carries no text of its own.
         */
        fun messageFor(error: Throwable, fallback: String = GENERIC_MESSAGE): String? = when {
            isCancellation(error) -> null
            error is ApiException -> error.userMessage
            error is UnknownHostException || error is ConnectException || error is NoRouteToHostException ->
                Offline().userMessage
            error is SocketTimeoutException -> unconfirmed(false)
            error is IOException -> fallback
            else -> error.message?.takeIf { it.isNotBlank() } ?: fallback
        }

        /**
         * A cancelled call, here or anywhere in the cause chain: nothing to show.
         * An [ApiException] never is (an expired budget is a Timeout, even though
         * OkHttp's call timeout cancels the call underneath), nor is a timeout.
         */
        fun isCancellation(error: Throwable): Boolean {
            var current: Throwable? = error
            var depth = 0
            while (current != null && depth < 8) {
                when {
                    current is CancellationException -> return true
                    current is ApiException || current is InterruptedIOException -> return false
                    current is IOException && current.message.equals("Canceled", ignoreCase = true) -> return true
                }
                current = current.cause.takeIf { it !== current }
                depth++
            }
            return false
        }

        private fun unconfirmed(safe: Boolean) =
            if (safe) {
                "We couldn't confirm this went through. It is safe to try again."
            } else {
                "We couldn't confirm this went through. Check before trying again."
            }

        /** The error for a non-2xx answer, or null for a 2xx. */
        fun from(status: Int, body: String, idempotent: Boolean): ApiException? = when (status) {
            in 200..299 -> null
            401, 403 -> Auth(status)
            in 400..499 -> Validation(status, errorText(body))
            else -> Server(status, safeToRetry = idempotent)
        }

        /** `{ "error": "text" }` or `{ "error": { "message": "text" } }`. */
        private fun errorText(body: String): String {
            val error = runCatching { Json.parseToJsonElement(body).jsonObject["error"] }.getOrNull()
            val text = when (error) {
                is JsonPrimitive -> error.contentOrNull
                is JsonObject -> runCatching { error["message"]?.jsonPrimitive?.contentOrNull }.getOrNull()
                else -> null
            }
            return text?.trim().orEmpty()
        }
    }
}
