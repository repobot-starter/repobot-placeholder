package com.baseapp.android

import com.baseapp.android.auth.AuthSession
import com.baseapp.android.auth.BuiltinAuthClient
import com.baseapp.android.auth.SessionStorage
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * A fresh device's first connection (a real loss): it
 * stalls after the server accepts it, or it is refused, then the network is
 * fine. Sign-in through the kernel's own client must ride both out.
 */
class FirstConnectionTest {
    private var server = MockWebServer()

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test(timeout = 70_000)
    fun signInWaitsOutAFirstConnectionThatStallsAfterAccept() = runBlocking {
        // The server accepts, reads the request, and holds its answer for 12 s.
        server.enqueue(tokenResponse().setHeadersDelay(12, TimeUnit.SECONDS))
        server.start()

        val session = client(server.url("/auth__request__api").toString())
            .signInWithPassword("rider@example.com", "correct-horse")

        assertEquals("access-1", session.accessToken)
        assertEquals(1, server.requestCount)
    }

    @Test(timeout = 70_000)
    fun signInRetriesAFirstConnectionThatIsRefused() = runBlocking {
        val port = ServerSocket(0).use { it.localPort }
        val authUrl = "http://127.0.0.1:$port/auth__request__api"
        val auth = client(authUrl)
        // Warm the client against the closed port, so the timed call below
        // makes its first connection at once.
        auth.fetchRuntimeAuthMethods()

        // Nothing listens when the sign-in first connects; the server is up
        // 250 ms later, before any retry (0.5 s at the earliest).
        server.enqueue(tokenResponse())
        val starter = thread {
            Thread.sleep(250)
            server.start(InetAddress.getByName("127.0.0.1"), port)
        }
        try {
            val session = auth.signInWithPassword("rider@example.com", "correct-horse")
            assertEquals("access-1", session.accessToken)
            assertEquals(1, server.requestCount)
        } finally {
            starter.join()
        }
    }

    private fun client(authUrl: String) = BuiltinAuthClient(
        authUrl = authUrl,
        redirectUrl = "baseapp-dev://auth/callback",
        sessionStorage = MemorySessionStorage(),
    )

    private fun tokenResponse() = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody("""{"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}""")
}

private class MemorySessionStorage : SessionStorage {
    private var session: AuthSession? = null

    override fun loadSession(): AuthSession? = session

    override fun persistSession(session: AuthSession) {
        this.session = session
    }

    override fun clearSession() {
        session = null
    }
}
