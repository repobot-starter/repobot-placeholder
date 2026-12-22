package com.baseapp.android

import com.baseapp.android.api.ApiClient
import com.baseapp.android.api.ApiException
import com.baseapp.android.api.HttpTransport
import com.baseapp.android.api.SessionTokenProviding
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.channels.SocketChannel
import kotlin.concurrent.thread

/**
 * `api` and `HttpTransport.send` against a real local server: what is
 * retried, what is not, and which error each failure becomes.
 */
class ApiClientTest {
    @Serializable
    data class Ride(val id: String)

    @Serializable
    data class NewRide(val pickup: String)

    private val server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun shippedDefaults() {
        val transport = HttpTransport.shared
        assertEquals(15_000, transport.client.connectTimeoutMillis)
        assertEquals(60_000, transport.client.readTimeoutMillis)
        assertEquals(60_000, transport.client.writeTimeoutMillis)
        assertFalse(transport.client.retryOnConnectionFailure)
        assertEquals(60_000L, transport.budgetMs)
        assertEquals(500L..1_500L, transport.retryDelayMs)
    }

    @Test(timeout = 30_000)
    fun aRefusedFirstConnectionIsRetriedForAnUnkeyedPost() = runBlocking {
        val port = ServerSocket(0).use { it.localPort }
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"id":"ride-1"}"""))
        val starter = thread {
            Thread.sleep(250)
            server.start(InetAddress.getByName("127.0.0.1"), port)
        }
        try {
            val ride: Ride = api("http://127.0.0.1:$port").post("/api/rides", NewRide(pickup = "Dock 4"))
            assertEquals(Ride("ride-1"), ride)
            assertEquals(1, server.requestCount)
            assertEquals("Bearer token-1", server.takeRequest().getHeader("Authorization"))
        } finally {
            starter.join()
        }
    }

    @Test(timeout = 30_000)
    fun anUnkeyedPostDroppedAfterSendingIsNotRetried() = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"id":"ride-2"}"""))
        start()

        try {
            api().post<NewRide, Ride>("/api/rides", NewRide(pickup = "Dock 4"))
            fail("expected a timeout")
        } catch (error: ApiException.Timeout) {
            assertFalse(error.safeToRetry)
            assertTrue(error.userMessage.contains("couldn't confirm"))
        }
        assertEquals(1, server.requestCount)
    }

    @Test(timeout = 30_000)
    fun aKeyedPostDroppedAfterSendingIsRetriedWithTheSameKey() = runBlocking {
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"id":"ride-3"}"""))
        start()

        val ride: Ride = api().post("/api/rides", NewRide(pickup = "Dock 4"), idempotencyKey = "tap-1")

        assertEquals(Ride("ride-3"), ride)
        assertEquals(2, server.requestCount)
        assertEquals("tap-1", server.takeRequest().getHeader("Idempotency-Key"))
        assertEquals("tap-1", server.takeRequest().getHeader("Idempotency-Key"))
    }

    @Test(timeout = 30_000)
    fun a503IsAServerErrorAndIsNotRetried() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
        start()

        try {
            api().post<NewRide, Ride>("/api/rides", NewRide(pickup = "Dock 4"))
            fail("expected a server error")
        } catch (error: ApiException.Server) {
            assertEquals(503, error.status)
            assertFalse(error.safeToRetry)
        }
        assertEquals(1, server.requestCount)
    }

    @Test(timeout = 30_000)
    fun a401RefreshesOnceAndResends() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(401).setBody("{}"))
        server.enqueue(MockResponse().setBody("""{"id":"ride-4"}"""))
        start()

        val ride: Ride = api().get("/api/rides/ride-4")

        assertEquals(Ride("ride-4"), ride)
        assertEquals("Bearer token-1", server.takeRequest().getHeader("Authorization"))
        assertEquals("Bearer token-2", server.takeRequest().getHeader("Authorization"))
    }

    @Test(timeout = 30_000)
    fun a422IsAValidationErrorWithTheEndpointsText() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(422).setBody("""{"error":"Pick a pickup point."}"""))
        start()

        try {
            api().post<NewRide, Ride>("/api/rides", NewRide(pickup = ""))
            fail("expected a validation error")
        } catch (error: ApiException.Validation) {
            assertEquals(422, error.status)
            assertEquals("Pick a pickup point.", error.userMessage)
        }
    }

    @Test(timeout = 30_000)
    fun signedOutIsAnAuthErrorAndSendsNothing() = runBlocking {
        start()
        val api = ApiClient("http://127.0.0.1:${server.port}", Tokens(token = null))

        try {
            api.get<Ride>("/api/rides/ride-5")
            fail("expected an auth error")
        } catch (error: ApiException.Auth) {
            assertEquals(401, error.status)
        }
        assertEquals(0, server.requestCount)
    }

    /** A connect that never finishes times out before any request header is written: not sent. */
    @Test(timeout = 30_000)
    fun aConnectThatNeverFinishesIsNotSent() = runBlocking {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { listener ->
            val address = InetSocketAddress("127.0.0.1", listener.localPort)
            val fillers = List(4) { SocketChannel.open().apply { configureBlocking(false); connect(address) } }
            try {
                val transport = HttpTransport(connectTimeoutMs = 500, budgetMs = 1_500)
                ApiClient("http://127.0.0.1:${listener.localPort}", Tokens(), transport)
                    .post<NewRide, Ride>("/api/rides", NewRide(pickup = "Dock 4"))
                fail("expected offline")
            } catch (error: ApiException.Offline) {
                assertTrue(error.safeToRetry)
                assertTrue(error.userMessage.contains("Nothing was sent"))
            } finally {
                fillers.forEach { it.close() }
            }
        }
    }

    /** On 127.0.0.1 only: "localhost" is also ::1, where nothing listens. */
    private fun start() = server.start(InetAddress.getByName("127.0.0.1"), 0)

    private fun api(origin: String = "http://127.0.0.1:${server.port}") = ApiClient(origin, Tokens())

    /** Hands out token-1, and token-2 once token-1 is rejected. */
    private class Tokens(private var token: String? = "token-1") : SessionTokenProviding {
        override suspend fun accessToken(): String? = token

        override suspend fun refreshedAccessToken(rejected: String): String? {
            token = if (rejected == "token-1") "token-2" else null
            return token
        }
    }
}
