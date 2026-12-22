package com.baseapp.android

import com.baseapp.android.auth.AuthMethod
import com.baseapp.android.view.signin.signInFormFor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The sign-in screen's form follows the method order: the first form method
 * listed is the default, the ghost toggle shows the other. The order comes
 * from the auth API's GET /config (the deploy's repobot.deploy.json
 * authMethods) once it answers, so the default is derived, never remembered
 * (rideshare rehearsal, 22 Dec 2026: password listed first, phones stayed on
 * the email-code form). Same rule as web AuthCard and iOS SignInView.
 */
class SignInFormTest {
    private val passwordFirst = listOf(AuthMethod.PASSWORD, AuthMethod.EMAIL_CODE, AuthMethod.ANONYMOUS)
    private val emailCodeFirst = listOf(AuthMethod.EMAIL_CODE, AuthMethod.PASSWORD, AuthMethod.ANONYMOUS)

    @Test
    fun passwordListedFirstShowsThePasswordForm() {
        assertEquals(AuthMethod.PASSWORD, signInFormFor(passwordFirst, useAlternateForm = false))
        assertEquals(AuthMethod.EMAIL_CODE, signInFormFor(passwordFirst, useAlternateForm = true))
    }

    @Test
    fun emailCodeListedFirstShowsTheCodeFormWithPasswordOneTapAway() {
        assertEquals(AuthMethod.EMAIL_CODE, signInFormFor(emailCodeFirst, useAlternateForm = false))
        assertEquals(AuthMethod.PASSWORD, signInFormFor(emailCodeFirst, useAlternateForm = true))
    }

    @Test
    fun aLaterRuntimeListDecidesTheDefaultForm() {
        // Build-time list renders first; the runtime list arrives; no tap in between.
        val toggled = false
        assertEquals(AuthMethod.EMAIL_CODE, signInFormFor(emailCodeFirst, toggled))
        assertEquals(AuthMethod.PASSWORD, signInFormFor(passwordFirst, toggled))
    }

    @Test
    fun singleFormMethodsIgnoreTheToggle() {
        assertEquals(AuthMethod.PASSWORD, signInFormFor(listOf(AuthMethod.PASSWORD), useAlternateForm = true))
        assertEquals(AuthMethod.EMAIL_CODE, signInFormFor(listOf(AuthMethod.EMAIL_CODE), useAlternateForm = true))
        assertNull(signInFormFor(listOf(AuthMethod.ANONYMOUS), useAlternateForm = false))
    }
}
