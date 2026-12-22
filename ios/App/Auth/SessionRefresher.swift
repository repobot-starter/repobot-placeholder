import Foundation

/// Returns whatever is in storage without refreshing. Used for the sandbox
/// flavor, whose local dev tokens never expire server-side.
struct StoredSessionProvider: SessionTokenProviding {
  let sessionStorage: SessionStorage

  func accessToken() async -> String? {
    sessionStorage.loadSession()?.accessToken
  }

  func refreshedAccessToken(rejecting rejected: String) async -> String? {
    nil
  }
}

/// Proactively redeems the refresh token when the access token is near
/// expiry. The built-in auth service rotates refresh tokens (each one is
/// single-use), so concurrent callers are funneled into one in-flight
/// refresh. Its requests go through HttpTransport.send, never resent once
/// sent: a refresh token is single use.
actor BuiltinSessionRefresher: SessionTokenProviding {
  /// Refresh this long before the access token actually expires so a request
  /// never leaves the device with a token that dies mid-flight.
  private static let refreshMargin: TimeInterval = 120

  private let authURL: URL
  private let sessionStorage: SessionStorage
  private let transport: HttpTransport
  private var inFlightRefresh: Task<AuthSession?, Never>?

  init(authURL: URL, sessionStorage: SessionStorage, transport: HttpTransport = .shared) {
    self.authURL = authURL
    self.sessionStorage = sessionStorage
    self.transport = transport
  }

  func validSession() async -> AuthSession? {
    guard let session = sessionStorage.loadSession() else {
      return nil
    }
    guard Self.needsRefresh(session), session.refreshToken != nil else {
      return session
    }
    return await refresh(session)
  }

  func accessToken() async -> String? {
    await validSession()?.accessToken
  }

  /// The server said 401 to `rejected`: redeem the refresh token now,
  /// unless another call already replaced the rejected token.
  func refreshedAccessToken(rejecting rejected: String) async -> String? {
    guard let session = sessionStorage.loadSession() else {
      return nil
    }
    guard session.accessToken == rejected else {
      return session.accessToken
    }
    guard session.refreshToken != nil else {
      return nil
    }
    let refreshed = await refresh(session)
    return refreshed?.accessToken == rejected ? nil : refreshed?.accessToken
  }

  /// Concurrent callers share one in-flight refresh.
  private func refresh(_ session: AuthSession) async -> AuthSession? {
    if let inFlightRefresh {
      return await inFlightRefresh.value
    }
    let refresh = Task { await performRefresh(current: session) }
    inFlightRefresh = refresh
    let refreshed = await refresh.value
    inFlightRefresh = nil
    return refreshed
  }

  static func needsRefresh(_ session: AuthSession, now: Date = Date()) -> Bool {
    guard let expiresAt = session.expiresAt else {
      // No expiry recorded (e.g. an old persisted session); optimistically use
      // it as-is rather than burning the single-use refresh token every call.
      return false
    }
    return expiresAt.timeIntervalSince(now) < refreshMargin
  }

  private func performRefresh(current: AuthSession) async -> AuthSession? {
    guard let refreshToken = current.refreshToken else {
      return current
    }

    let data: Data
    let statusCode: Int
    do {
      (data, statusCode) = try await postRefreshRequest(refreshToken: refreshToken)
    } catch {
      // Network failure: the token may still be fine; keep the session and let
      // the caller's request surface its own error instead of logging out.
      return current
    }

    guard 200..<300 ~= statusCode else {
      if statusCode == 400 || statusCode == 401 || statusCode == 403 {
        // The refresh token was definitively rejected (revoked or already
        // rotated away). The session is unrecoverable.
        sessionStorage.clearSession()
        return nil
      }
      return current
    }

    guard
      let payload = try? JSONDecoder().decode(RefreshResponsePayload.self, from: data),
      let accessToken = payload.accessToken,
      !accessToken.isEmpty
    else {
      return current
    }

    let refreshed = AuthSession(
      accessToken: accessToken,
      refreshToken: payload.refreshToken ?? refreshToken,
      expiresAt: payload.expiresIn.map { Date().addingTimeInterval(TimeInterval($0)) },
      email: payload.email ?? current.email
    )
    sessionStorage.persistSession(refreshed)
    return refreshed
  }

  private func postRefreshRequest(refreshToken: String) async throws -> (Data, Int) {
    var request = URLRequest(url: authURL.appending(path: "token"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(RefreshRequestBody(refreshToken: refreshToken))

    let (data, response) = try await transport.send(request, idempotent: false)
    return (data, response.statusCode)
  }

  private struct RefreshRequestBody: Encodable {
    let grantType = "refresh_token"
    let refreshToken: String

    enum CodingKeys: String, CodingKey {
      case grantType = "grant_type"
      case refreshToken = "refresh_token"
    }
  }

  private struct RefreshResponsePayload: Decodable {
    let accessToken: String?
    let refreshToken: String?
    let expiresIn: Int?
    let email: String?

    enum CodingKeys: String, CodingKey {
      case accessToken = "access_token"
      case refreshToken = "refresh_token"
      case expiresIn = "expires_in"
      case email
    }
  }
}
