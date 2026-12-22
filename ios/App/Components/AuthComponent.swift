import Foundation

@MainActor
final class AuthComponent {
  private var sessionStore: SessionStore {
    store.sessionStore
  }

  private var appAlertStore: AppAlertStore {
    store.appAlertStore
  }

  func restoreSessionAndHydrateUser() async {
    sessionStore.setSession(await appAuthClient.restoreSession())
    guard sessionStore.session != nil else {
      return
    }
    await hydrateAuthenticatedUser()
  }

  func refreshHydratedUser() async {
    guard sessionStore.session != nil else {
      return
    }
    await hydrateAuthenticatedUser()
  }

  /// Sandbox flavor: sign in as the bootstrap-generated local dev principal.
  func signInLocal() async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.signInLocal()
      await completeAuthenticatedSignIn(session: session)
    } catch {
      reportError(ApiError.message(for: error))
    }
    sessionStore.setSigningIn(false)
  }

  /// Deployed flavors: email a one-time sign-in code. Returns true when the
  /// email was sent so the view can advance to code entry.
  func sendEmailCode(email: String) async -> Bool {
    guard !sessionStore.state.isSigningIn else {
      return false
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    defer {
      sessionStore.setSigningIn(false)
    }
    do {
      try await appAuthClient.sendEmailCode(email: email)
      reportSuccess("Check your email for a sign-in code.")
      return true
    } catch {
      reportError(ApiError.message(for: error))
      return false
    }
  }

  func verifyEmailCode(email: String, code: String) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.verifyEmailCode(email: email, code: code)
      await completeAuthenticatedSignIn(session: session)
    } catch {
      handleSignInFailure(error)
    }
    sessionStore.setSigningIn(false)
  }

  func signInWithPassword(email: String, password: String) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.signInWithPassword(email: email, password: password)
      await completeAuthenticatedSignIn(session: session)
    } catch {
      handleSignInFailure(error)
    }
    sessionStore.setSigningIn(false)
  }

  /// Create an email + password account. Auto-confirming projects return a
  /// session and sign straight in; otherwise a confirmation email is sent.
  func signUpWithPassword(email: String, password: String) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      if let session = try await appAuthClient.signUpWithPassword(email: email, password: password) {
        await completeAuthenticatedSignIn(session: session)
      } else {
        reportSuccess("Account created — check your email and click the verification button to finish signing in.")
      }
    } catch {
      handleSignInFailure(error)
    }
    sessionStore.setSigningIn(false)
  }

  /// Email a password-reset code. Returns true when the email was sent so
  /// the view can advance to code + new-password entry.
  func requestPasswordReset(email: String) async -> Bool {
    guard !sessionStore.state.isSigningIn else {
      return false
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    defer {
      sessionStore.setSigningIn(false)
    }
    do {
      try await appAuthClient.requestPasswordReset(email: email)
      reportSuccess("Reset code sent — check your inbox.")
      return true
    } catch {
      reportError(ApiError.message(for: error))
      return false
    }
  }

  /// Verify the emailed reset code and set the new password; success leaves
  /// the user signed in with the fresh session.
  func completePasswordReset(email: String, code: String, newPassword: String) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.completePasswordReset(
        email: email,
        code: code,
        newPassword: newPassword
      )
      await completeAuthenticatedSignIn(session: session)
    } catch {
      handleSignInFailure(error)
    }
    sessionStore.setSigningIn(false)
  }

  func signInAnonymously() async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.signInAnonymously()
      await completeAuthenticatedSignIn(session: session)
    } catch {
      reportError(ApiError.message(for: error))
    }
    sessionStore.setSigningIn(false)
  }

  /// Native Sign in with Apple: the view's ASAuthorizationController hands
  /// over the identity token (and the name Apple only provides on the first
  /// authorization); the backend verifies it and issues a session.
  func signInWithApple(identityToken: String, fullName: String?, authorizationCode: String? = nil) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.signInWithApple(
        identityToken: identityToken,
        fullName: fullName,
        authorizationCode: authorizationCode
      )
      await completeAuthenticatedSignIn(session: session)
    } catch {
      handleSignInFailure(error)
    }
    sessionStore.setSigningIn(false)
  }

  /// Magic-link deep link back into the app. Returns true when handled.
  @discardableResult
  func handleIncomingURL(_ url: URL) async -> Bool {
    guard let session = await appAuthClient.handleIncomingURL(url) else {
      // With MFA enabled the callback carried a challenge instead of tokens:
      // the sign-in screen switches to its challenge view.
      if appAuthClient.hasPendingMfaChallenge {
        sessionStore.clearStatusMessages()
        sessionStore.setMfaChallengePending(true)
        return true
      }
      return false
    }
    sessionStore.clearStatusMessages()
    await completeAuthenticatedSignIn(session: session)
    return true
  }

  /// Answer a pending MFA challenge (see handleSignInFailure) with a TOTP or
  /// recovery code; success completes the sign-in.
  func verifyMfaCode(_ code: String) async {
    guard !sessionStore.state.isSigningIn else {
      return
    }
    sessionStore.clearStatusMessages()
    sessionStore.setSigningIn(true)
    do {
      let session = try await appAuthClient.verifyMfaCode(code)
      sessionStore.setMfaChallengePending(false)
      await completeAuthenticatedSignIn(session: session)
    } catch {
      reportError(ApiError.message(for: error))
    }
    sessionStore.setSigningIn(false)
  }

  /// The user backed out of the challenge view; the stale challenge simply
  /// expires server-side.
  func cancelMfaChallenge() {
    sessionStore.clearStatusMessages()
    sessionStore.setMfaChallengePending(false)
  }

  func signOut() async {
    // Close the live stream first: its ticket belonged to the user leaving.
    await LiveClient.shared.stop()
    await appAuthClient.signOut()
    sessionStore.resetForSignOut()
    // live.query: the next ticket is checked as the signed-out caller.
    await live.reconnect()
  }

  /// Deletes the signed-in person's account (App Store guideline 5.1.1(v);
  /// web twin: DeleteAccountCard). The server deletes their data and signs
  /// every device out; this one then signs out locally. Returns the
  /// server's refusal (for example "sign in again" when the last sign-in is
  /// older than 10 minutes), or nil once the account is gone (or when the
  /// call was cancelled: the screen went away).
  func deleteAccount() async -> String? {
    do {
      _ = try await gql.deleteMyAccount()
    } catch {
      return ApiError.message(for: error)
    }
    await signOut()
    reportSuccess("Your account was deleted.")
    return nil
  }

  /// A second factor isn't a failure: flip the sign-in screen to its
  /// challenge view instead of surfacing an error (mirrors the web
  /// AuthCard's MfaRequiredError handling).
  private func handleSignInFailure(_ error: Error) {
    if error is MfaRequiredError {
      sessionStore.clearStatusMessages()
      sessionStore.setMfaChallengePending(true)
    } else {
      reportError(ApiError.message(for: error))
    }
  }

  private func completeAuthenticatedSignIn(session: AuthSession) async {
    sessionStore.setSession(session)
    await hydrateAuthenticatedUser()
  }

  private func hydrateAuthenticatedUser() async {
    sessionStore.setHydratingUser(true)
    defer {
      sessionStore.setHydratingUser(false)
    }
    do {
      let hydrated = try await gql.fetchCurrentUser()
      sessionStore.setHydratedUser(hydrated)
      // live.query: follows re-admitted as this user.
      await live.reconnect()
      sessionStore.clearStatusMessages()
      appAlertStore.activeAlert = nil
    } catch {
      guard Self.isAuthFailure(error) else {
        // Transient problem (offline, server hiccup): keep the session so the
        // user isn't signed out over a network blip. The next refresh retries.
        reportError("Could not load your account. Check your connection and try again.")
        return
      }
      sessionStore.setHydratedUser(nil)
      sessionStore.setSession(nil)
      reportError("Your session has expired. Please sign in again.")
      await LiveClient.shared.stop()
      await appAuthClient.signOut()
    }
  }

  /// Only these errors mean the credentials themselves are bad. Anything else
  /// (timeouts, DNS failures, 5xx) should never destroy the local session.
  private static func isAuthFailure(_ error: Error) -> Bool {
    guard let gqlError = error as? GraphQLClientError else {
      return false
    }
    switch gqlError {
    case .unauthenticated:
      return true
    case let .httpFailure(statusCode, _):
      return statusCode == 401 || statusCode == 403
    case let .upstream(message):
      return message.localizedCaseInsensitiveContains("unauthenticated")
        || message.localizedCaseInsensitiveContains("unauthorized")
    case .invalidResponse, .networkFailure:
      return false
    }
  }

  /// nil (a cancelled call) shows nothing.
  private func reportError(_ message: String?) {
    guard let message else { return }
    sessionStore.reportError(message)
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    appAlertStore.activeAlert = AppAlertStore.AlertMessage(
      id: "error-\(trimmed)",
      message: trimmed,
      isError: true
    )
  }

  private func reportSuccess(_ message: String) {
    sessionStore.reportSuccess(message)
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    appAlertStore.activeAlert = AppAlertStore.AlertMessage(
      id: "success-\(trimmed)",
      message: trimmed,
      isError: false
    )
  }
}
