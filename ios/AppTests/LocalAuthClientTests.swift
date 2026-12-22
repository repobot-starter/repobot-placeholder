import XCTest
@testable import AppIOS

/// A saved session whose token is not the build's current dev token (secret
/// rotated by bootstrap:env, a deployed or test-session token) used to be
/// restored verbatim and fail every request with "Invalid local auth token".
@MainActor
final class LocalAuthClientTests: XCTestCase {
  func testReplacesASavedTokenThatIsNotTheCurrentDevToken() async {
    let storage = MemorySessionStorage(
      session: AuthSession(accessToken: "token-from-old-secret", refreshToken: nil, expiresAt: nil, email: "customer@x.dev.spaceboy.test")
    )
    let client = LocalAuthClient(config: Self.config(localAuthToken: "current-dev-token"), sessionStorage: storage)

    let restored = await client.restoreSession()

    XCTAssertEqual(restored?.accessToken, "current-dev-token")
    XCTAssertEqual(storage.loadSession()?.accessToken, "current-dev-token")
  }

  func testKeepsASavedSessionHoldingTheCurrentDevToken() async {
    let storage = MemorySessionStorage(
      session: AuthSession(accessToken: "current-dev-token", refreshToken: nil, expiresAt: nil, email: "dev@local")
    )
    let client = LocalAuthClient(config: Self.config(localAuthToken: "current-dev-token"), sessionStorage: storage)

    let restored = await client.restoreSession()

    XCTAssertEqual(restored?.accessToken, "current-dev-token")
  }

  func testDropsASavedSessionWhenTheBuildHasNoDevToken() async {
    let storage = MemorySessionStorage(
      session: AuthSession(accessToken: "token-from-old-secret", refreshToken: nil, expiresAt: nil, email: nil)
    )
    let client = LocalAuthClient(config: Self.config(localAuthToken: nil), sessionStorage: storage)

    let restored = await client.restoreSession()

    XCTAssertNil(restored)
    XCTAssertNil(storage.loadSession())
  }

  private static func config(localAuthToken: String?) -> AppConfig {
    AppConfig(
      flavor: .sandbox,
      appName: "App",
      graphqlURL: URL(string: "http://127.0.0.1:5001/demo/us-central1/graphql__request__api")!,
      authMode: .local,
      authMethods: [.emailCode],
      redirectURL: URL(string: "baseapp-sandbox://auth/callback")!,
      webOrigin: nil,
      localAuthToken: localAuthToken
    )
  }
}

private final class MemorySessionStorage: SessionStorage {
  private var session: AuthSession?

  init(session: AuthSession?) {
    self.session = session
  }

  func loadSession() -> AuthSession? {
    session
  }

  func persistSession(_ session: AuthSession) {
    self.session = session
  }

  func clearSession() {
    session = nil
  }
}
