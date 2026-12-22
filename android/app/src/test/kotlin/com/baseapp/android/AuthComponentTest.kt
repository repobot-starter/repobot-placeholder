package com.baseapp.android

import com.baseapp.android.auth.AuthClient
import com.baseapp.android.auth.AuthMethod
import com.baseapp.android.auth.AuthSession
import com.baseapp.android.auth.MfaEnrollment
import com.baseapp.android.components.AuthComponent
import com.baseapp.android.graphql.CurrentUserData
import com.baseapp.android.graphql.GraphQLEnum
import com.baseapp.android.graphql.UserFields
import com.baseapp.android.graphql.UserStatus
import com.baseapp.android.store.AppStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Sign-in against a stubbed auth client and account load. Regression
 * (benchmark photo-drop, 2026-12-22): SignInView launches sign-in in its
 * rememberCoroutineScope, and RootView replaces SignInView with "Loading
 * your account…" as soon as the load starts, which cancelled the load: every
 * password sign-in ended on "Could not load your account".
 */
class AuthComponentTest {
    private val user: CurrentUserData = UserFields(
        id = "usr_1",
        email = "a@example.com",
        displayName = "A",
        status = GraphQLEnum(UserStatus.ACTIVE),
        createdTime = "2026-12-22T00:00:00Z",
    )

    @Test
    fun passwordSignInLoadsTheAccountAfterTheSignInScreenGoesAway() = runTest {
        val stores = AppStore()
        val account = CompletableDeferred<CurrentUserData>()
        val auth = AuthComponent({ stores }, { SignedInAuthClient() }, { account.await() })

        // The sign-in screen's scope: RootView disposes it once the account starts loading.
        val screen = Job()
        launch(screen) { auth.signInWithPassword("a@example.com", "password1") }
        stores.sessionStore.state.first { it.isHydratingUser }
        screen.cancel()
        account.complete(user)
        advanceUntilIdle()

        val state = stores.sessionStore.state.value
        assertEquals(user, state.hydratedUser)
        assertNotNull(state.session)
        assertNull(state.lastError)
        assertFalse(state.isHydratingUser)
        assertFalse(state.isSigningIn)
    }

    @Test
    fun aCancelledAccountRefreshReportsNothingAndKeepsTheSession() = runTest {
        val stores = AppStore()
        val auth = AuthComponent({ stores }, { SignedInAuthClient() }, { CompletableDeferred<CurrentUserData>().await() })
        stores.sessionStore.setSession(AuthSession(accessToken = "token"))

        val refresh = launch { auth.refreshHydratedUser() }
        stores.sessionStore.state.first { it.isHydratingUser }
        refresh.cancel()
        advanceUntilIdle()

        val state = stores.sessionStore.state.value
        assertNull(state.lastError)
        assertNull(stores.appAlertStore.activeAlert.value)
        assertNotNull(state.session)
        assertFalse(state.isHydratingUser)
    }
}

/** Every sign-in succeeds with one session; nothing else is called. */
private class SignedInAuthClient : AuthClient {
    private val session = AuthSession(accessToken = "token", email = "a@example.com")

    override suspend fun restoreSession(): AuthSession? = null
    override suspend fun signInLocal(): AuthSession = session
    override suspend fun sendEmailCode(email: String) = Unit
    override suspend fun verifyEmailCode(email: String, code: String): AuthSession = session
    override suspend fun signInWithPassword(email: String, password: String): AuthSession = session
    override suspend fun signUpWithPassword(email: String, password: String): AuthSession? = session
    override suspend fun requestPasswordReset(email: String) = Unit
    override suspend fun completePasswordReset(email: String, code: String, newPassword: String): AuthSession = session
    override suspend fun signInAnonymously(): AuthSession = session
    override fun oauthAuthorizeUrl(provider: AuthMethod): String? = null
    override suspend fun handleIncomingUrl(url: String): AuthSession? = null
    override suspend fun fetchRuntimeAuthMethods(): List<AuthMethod>? = null
    override val hasPendingMfaChallenge: Boolean = false
    override suspend fun verifyMfaCode(code: String): AuthSession = session
    override suspend fun enrollMfa(): MfaEnrollment = error("unused")
    override suspend fun confirmMfa(code: String): List<String> = error("unused")
    override suspend fun disableMfa(code: String) = Unit
    override suspend fun fetchMfaEnabled(): Boolean = false
    override suspend fun signOut() = Unit
}
