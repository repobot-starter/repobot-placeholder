import XCTest
@testable import AppIOS

/// A fresh device's first connection (a real loss): it
/// stalls after the server accepts it, or it is refused, then the network is
/// fine. Sign-in through the kernel's own client must ride both out.
@MainActor
final class FirstConnectionTests: XCTestCase {
  private let tokenBody = #"{"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}"#

  func testSignInWaitsOutAFirstConnectionThatStallsAfterAccept() async throws {
    let server = TestHTTPServer(replies: [.respond(status: 200, body: tokenBody, delay: 12)])
    let port = try server.start()
    defer { server.stop() }

    let session = try await client(port: port).signInWithPassword(email: "rider@example.com", password: "correct-horse")

    XCTAssertEqual(session.accessToken, "access-1")
    XCTAssertEqual(server.requests.count, 1)
  }

  func testSignInRetriesAFirstConnectionThatIsRefused() async throws {
    let port = TestHTTPServer.closedPort()
    let auth = client(port: port)
    // Warm the client against the closed port, so the timed call below
    // makes its first connection at once.
    _ = await auth.fetchRuntimeAuthMethods()

    // Nothing listens when the sign-in first connects; the server is up
    // 250 ms later, before any retry (0.5 s at the earliest).
    let server = TestHTTPServer(replies: [.respond(status: 200, body: tokenBody)])
    defer { server.stop() }
    Task.detached {
      try await Task.sleep(for: .milliseconds(250))
      try server.start(port: port)
    }

    let session = try await auth.signInWithPassword(email: "rider@example.com", password: "correct-horse")

    XCTAssertEqual(session.accessToken, "access-1")
    XCTAssertEqual(server.requests.count, 1)
  }

  private func client(port: UInt16) -> BuiltinAuthClient {
    BuiltinAuthClient(
      authURL: URL(string: "http://127.0.0.1:\(port)/auth__request__api")!,
      redirectURL: URL(string: "baseapp-dev://auth/callback")!,
      sessionStorage: TestSessionStorage()
    )
  }
}

final class TestSessionStorage: SessionStorage, @unchecked Sendable {
  private var session: AuthSession?

  init(_ session: AuthSession? = nil) {
    self.session = session
  }

  func loadSession() -> AuthSession? { session }
  func persistSession(_ session: AuthSession) { self.session = session }
  func clearSession() { session = nil }
}
