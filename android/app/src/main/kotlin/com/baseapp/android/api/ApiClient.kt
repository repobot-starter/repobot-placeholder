package com.baseapp.android.api

import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.serializer
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * What `api` needs from sign-in: the token to send now, and a fresh one
 * after the server rejected it. Tokens only, so this package depends on
 * nothing in `auth/` (the session refresher there implements it).
 */
interface SessionTokenProviding {
    /** The current access token (refreshed first when near expiry), or null when signed out. */
    suspend fun accessToken(): String?

    /** After a 401 for `rejected`: a new token, or null when the session is gone. */
    suspend fun refreshedAccessToken(rejected: String): String?
}

/** Request and response JSON: unknown response fields are ignored, null fields are left out. */
val ApiJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
}

/**
 * Calls the project's own `/api` routes (the phone form of web's
 * `authenticatedFetch`): a relative path on the app's origin, the session
 * token attached, one refresh-and-resend on a 401, JSON both ways, and the
 * retry and error rules of `HttpTransport.send`.
 *
 * ```
 * try {
 *     val ride: Ride = api.post("/api/rides", NewRide(pickup = p), idempotencyKey = tapKey)
 * } catch (e: Exception) { banner = ApiException.messageFor(e) } // null if cancelled
 * ```
 *
 * `idempotencyKey`: make one per user intent and reuse it when the person
 * taps again; it goes out as `Idempotency-Key`, and a POST carrying one is
 * retried like a GET. `signedIn = false` is for public routes. A call
 * answered with nothing to decode returns `Unit`.
 */
class ApiClient(
    private val origin: String,
    private val sessionProvider: SessionTokenProviding?,
    private val transport: HttpTransport = HttpTransport.shared,
) {
    suspend inline fun <reified R> get(path: String, signedIn: Boolean = true): R =
        call("GET", path, null, null, signedIn, serializer<R>())

    suspend inline fun <reified B, reified R> post(
        path: String,
        body: B,
        idempotencyKey: String? = null,
        signedIn: Boolean = true,
    ): R = call("POST", path, ApiJson.encodeToString(serializer<B>(), body), idempotencyKey, signedIn, serializer<R>())

    suspend inline fun <reified B, reified R> put(
        path: String,
        body: B,
        idempotencyKey: String? = null,
        signedIn: Boolean = true,
    ): R = call("PUT", path, ApiJson.encodeToString(serializer<B>(), body), idempotencyKey, signedIn, serializer<R>())

    suspend inline fun <reified B, reified R> patch(
        path: String,
        body: B,
        idempotencyKey: String? = null,
        signedIn: Boolean = true,
    ): R = call("PATCH", path, ApiJson.encodeToString(serializer<B>(), body), idempotencyKey, signedIn, serializer<R>())

    suspend inline fun <reified R> delete(path: String, idempotencyKey: String? = null, signedIn: Boolean = true): R =
        call("DELETE", path, null, idempotencyKey, signedIn, serializer<R>())

    @PublishedApi
    internal suspend fun <R> call(
        method: String,
        path: String,
        body: String?,
        idempotencyKey: String?,
        signedIn: Boolean,
        result: KSerializer<R>,
    ): R {
        require(path.startsWith("/")) { "api paths are relative to the app's origin, like \"/api/rides\"." }
        val idempotent = method in IDEMPOTENT_METHODS || idempotencyKey != null
        val request = Request.Builder()
            .url(origin.trimEnd('/') + path)
            .header("Accept", "application/json")
            .method(method, body?.toRequestBody(JSON_MEDIA_TYPE))
            .apply { if (idempotencyKey != null) header("Idempotency-Key", idempotencyKey) }
            .build()

        val response = if (signedIn) {
            val token = sessionProvider?.accessToken() ?: throw ApiException.Auth(401)
            val first = transport.send(request.signed(token), idempotent)
            // A 401 is answered before any work is done, so resending is safe.
            val fresh = if (first.status == 401) sessionProvider.refreshedAccessToken(token) else null
            if (fresh != null) transport.send(request.signed(fresh), idempotent) else first
        } else {
            transport.send(request, idempotent)
        }

        ApiException.from(response.status, response.body, idempotent)?.let { throw it }
        @Suppress("UNCHECKED_CAST")
        if (result.descriptor == Unit.serializer().descriptor) return Unit as R
        return try {
            ApiJson.decodeFromString(result, response.body)
        } catch (_: IllegalArgumentException) { // malformed JSON or the wrong shape
            throw ApiException.Server(response.status, safeToRetry = idempotent)
        }
    }

    private fun Request.signed(token: String) = newBuilder().header("Authorization", "Bearer $token").build()

    private companion object {
        val JSON_MEDIA_TYPE = "application/json".toMediaType()
        val IDEMPOTENT_METHODS = setOf("GET", "PUT", "DELETE")
    }
}
