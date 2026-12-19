package com.baseapp.android

import com.baseapp.android.auth.AuthMethod
import com.baseapp.android.auth.AuthSession
import com.baseapp.android.auth.LocalAuthClient
import com.baseapp.android.auth.SessionStorage
import com.baseapp.android.config.AppConfig
import com.baseapp.android.config.AppFlavor
import com.baseapp.android.config.AuthMode
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * A saved session whose token is not the build's current dev token (secret
 * rotated by bootstrap:env, a deployed or test-session token) used to be
 * restored verbatim and fail every request with "Invalid local auth token".
 */
class LocalAuthClientTest {
    @Test
    fun replacesASavedTokenThatIsNotTheCurrentDevToken() = runBlocking {
        val storage = MemoryStorage(AuthSession(accessToken = "token-from-old-secret", email = "dev@local"))
        val client = LocalAuthClient(config("current-dev-token"), storage)

        val restored = client.restoreSession()

        assertEquals("current-dev-token", restored?.accessToken)
        assertEquals("current-dev-token", storage.loadSession()?.accessToken)
    }

    @Test
    fun keepsASavedSessionHoldingTheCurrentDevToken() = runBlocking {
        val saved = AuthSession(accessToken = "current-dev-token", email = "dev@local")
        val client = LocalAuthClient(config("current-dev-token"), MemoryStorage(saved))

        assertEquals(saved, client.restoreSession())
    }

    @Test
    fun dropsASavedSessionWhenTheBuildHasNoDevToken() = runBlocking {
        val storage = MemoryStorage(AuthSession(accessToken = "token-from-old-secret"))
        val client = LocalAuthClient(config(null), storage)

        assertNull(client.restoreSession())
        assertNull(storage.loadSession())
    }

    private fun config(localAuthToken: String?) = AppConfig(
        flavor = AppFlavor.SANDBOX,
        appName = "App",
        graphqlUrl = "http://10.0.2.2:5001/demo/us-central1/graphql__request__api",
        authMode = AuthMode.LOCAL,
        authMethods = listOf(AuthMethod.EMAIL_CODE),
        redirectUrl = "app://auth",
        webOrigin = null,
        localAuthToken = localAuthToken,
    )
}

private class MemoryStorage(private var session: AuthSession?) : SessionStorage {
    override fun loadSession(): AuthSession? = session

    override fun persistSession(session: AuthSession) {
        this.session = session
    }

    override fun clearSession() {
        session = null
    }
}
