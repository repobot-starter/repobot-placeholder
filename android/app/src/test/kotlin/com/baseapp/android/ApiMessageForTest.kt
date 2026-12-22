package com.baseapp.android

import com.baseapp.android.api.ApiClient
import com.baseapp.android.api.ApiException
import com.baseapp.android.api.HttpTransport
import com.baseapp.android.api.SessionTokenProviding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/**
 * `ApiException.messageFor`: a cancelled call shows nothing (the NotesApp
 * class: a screen's scope went away mid-request and its catch-all showed the
 * offline banner); a real connectivity error still shows the offline text.
 */
class ApiMessageForTest {
    @Serializable
    data class Me(val id: String)

    private val server = MockWebServer()
    private val offline = ApiException.Offline().userMessage

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test(timeout = 30_000)
    fun aCoroutineCancelledMidRequestShowsNoMessage() = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) // holds the request open
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        val api = ApiClient("http://127.0.0.1:${server.port}", Tokens())
        var banner: String? = "unset"
        var caught: Throwable? = null

        // A screen's load, written the one documented way.
        val screen = launch(Dispatchers.IO) {
            try {
                api.get<Me>("/api/me")
                banner = "loaded"
            } catch (e: Exception) {
                caught = e
                banner = ApiException.messageFor(e)
            }
        }
        assertNotNull("the request reached the server", server.takeRequest(5, TimeUnit.SECONDS))
        screen.cancelAndJoin() // the screen goes away mid-request

        assertTrue("caught $caught", caught is CancellationException)
        assertNull(banner)
        assertEquals(1, server.requestCount) // a cancel is never retried
    }

    @Test(timeout = 30_000)
    fun aRefusedConnectionShowsTheOfflineMessage() = runBlocking {
        val port = ServerSocket(0).use { it.localPort } // closed: connects are refused
        val transport = HttpTransport(budgetMs = 1_500)
        var banner: String? = null
        try {
            ApiClient("http://127.0.0.1:$port", Tokens(), transport).get<Me>("/api/me")
        } catch (e: Exception) {
            banner = ApiException.messageFor(e)
        }
        assertEquals(offline, banner)
    }

    /** OkHttp's call timeout cancels the call underneath: an expired budget is a Timeout, never silence. */
    @Test(timeout = 30_000)
    fun anExpiredBudgetShowsTheTimeoutMessageNotSilence() = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) // stalls after the request
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        val api = ApiClient("http://127.0.0.1:${server.port}", Tokens(), HttpTransport(budgetMs = 1_000))
        var caught: Throwable? = null
        var banner: String? = null
        try {
            api.post<Me, Me>("/api/me", Me("x")) // unkeyed: not safe to resend
        } catch (e: Exception) {
            caught = e
            banner = ApiException.messageFor(e)
        }
        assertTrue("caught $caught", caught is ApiException.Timeout)
        assertEquals(false, (caught as ApiException.Timeout).safeToRetry)
        assertEquals(caught.userMessage, banner)
        assertTrue(banner!!.contains("Check before trying again"))
        // OkHttp's own shape of it: InterruptedIOException("timeout") caused by IOException("Canceled").
        val okHttpTimeout = java.io.InterruptedIOException("timeout").apply { initCause(IOException("Canceled")) }
        assertNotNull(ApiException.messageFor(okHttpTimeout))
        assertNotNull(ApiException.messageFor(ApiException.Timeout(false, okHttpTimeout)))
    }

    @Test
    fun cancellationIsNeverAMessage() {
        assertNull(ApiException.messageFor(CancellationException("scope cancelled")))
        assertNull(ApiException.messageFor(java.util.concurrent.CancellationException()))
        // OkHttp's Call.cancel(): an IOException "Canceled", bare or wrapped.
        assertNull(ApiException.messageFor(IOException("Canceled")))
        assertNull(ApiException.messageFor(IllegalStateException("wrapped", IOException("Canceled"))))
        assertNull(ApiException.messageFor(IllegalStateException("wrapped", CancellationException("x"))))
    }

    @Test
    fun onlyConnectivityErrorsReadOffline() {
        assertEquals(offline, ApiException.messageFor(UnknownHostException("example.invalid")))
        assertEquals(offline, ApiException.messageFor(java.net.ConnectException("refused")))
        assertEquals(offline, ApiException.messageFor(ApiException.Offline()))
        assertNotEquals(offline, ApiException.messageFor(IOException("unexpected end of stream")))
        assertNotEquals(offline, ApiException.messageFor(ApiException.Server(503, safeToRetry = true)))
        assertEquals("Pick a pickup point.", ApiException.messageFor(ApiException.Validation(422, "Pick a pickup point.")))
        assertEquals("Sign-in failed.", ApiException.messageFor(RuntimeException(), "Sign-in failed."))
        assertEquals("Bad code.", ApiException.messageFor(RuntimeException("Bad code."), "Sign-in failed."))
    }

    private class Tokens : SessionTokenProviding {
        override suspend fun accessToken(): String? = "token-1"

        override suspend fun refreshedAccessToken(rejected: String): String? = null
    }
}
