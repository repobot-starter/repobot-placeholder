import SwiftUI
import XCTest
@testable import AppIOS

/// `ApiError.message(for:)`: a cancelled call shows nothing, a real
/// connectivity error still shows the offline text. The NotesApp class: a
/// view's `.task` was cancelled mid-request when the view went away, and a
/// catch-all turned the cancellation into "Can't reach NotesApp".
@MainActor
final class ApiErrorMessageTests: XCTestCase {
  private struct Me: Decodable {
    let id: String
  }

  private let server = TestHTTPServer()
  private var window: UIWindow?

  override func tearDown() {
    window?.isHidden = true
    window = nil
    server.stop()
    super.tearDown()
  }

  func testATaskCancelledMidRequestShowsNoMessage() async throws {
    server.enqueue(.respond(status: 200, body: #"{"id":"me"}"#, delay: 10))
    let port = try server.start()
    let api = ApiClient(origin: URL(string: "http://127.0.0.1:\(port)")!, sessionProvider: Tokens())
    let screen = Screen()
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
    window.rootViewController = UIHostingController(rootView: Root(screen: screen, api: api))
    window.makeKeyAndVisible()
    self.window = window

    try await waitUntil { self.server.requests.count == 1 }
    screen.loading = false // the loading view goes away: SwiftUI cancels its .task
    try await waitUntil { screen.finished }

    XCTAssertTrue(screen.caught is CancellationError, "caught \(String(describing: screen.caught))")
    XCTAssertNil(screen.banner)
    XCTAssertEqual(server.requests.count, 1) // a cancel is never retried
  }

  func testARefusedConnectionShowsTheOfflineMessage() async {
    let port = TestHTTPServer.closedPort()
    let transport = HttpTransport(budget: 1.5)
    let api = ApiClient(origin: URL(string: "http://127.0.0.1:\(port)")!, sessionProvider: Tokens(), transport: transport)
    var banner: String?
    do {
      let _: Me = try await api.get("/api/me")
    } catch {
      banner = ApiError.message(for: error)
    }
    XCTAssertEqual(banner, ApiError.offline.userMessage)
  }

  func testCancellationIsNeverAMessage() {
    XCTAssertNil(ApiError.message(for: CancellationError()))
    XCTAssertNil(ApiError.message(for: URLError(.cancelled)))
    XCTAssertNil(ApiError.message(for: NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)))
    let wrapped = NSError(domain: "StreamKit", code: 7, userInfo: [NSUnderlyingErrorKey: URLError(.cancelled)])
    XCTAssertNil(ApiError.message(for: wrapped))
  }

  func testOnlyConnectivityErrorsReadOffline() {
    let offline = ApiError.offline.userMessage
    XCTAssertEqual(ApiError.message(for: URLError(.notConnectedToInternet)), offline)
    XCTAssertEqual(ApiError.message(for: URLError(.cannotConnectToHost)), offline)
    XCTAssertEqual(ApiError.message(for: ApiError.offline), offline)
    XCTAssertNotEqual(ApiError.message(for: URLError(.badServerResponse)), offline)
    XCTAssertNotEqual(ApiError.message(for: ApiError.server(status: 503, safeToRetry: true)), offline)
    XCTAssertEqual(
      ApiError.message(for: ApiError.validation(status: 422, message: "Pick a pickup point.")),
      "Pick a pickup point."
    )
    XCTAssertEqual(ApiError.message(for: GraphQLClientError.upstream("Bad code.")), "Bad code.")
    struct Opaque: Error {}
    XCTAssertEqual(ApiError.message(for: Opaque(), fallback: "Sign-in failed."), "Sign-in failed.")
    // Not a transport error: its own description, as Kotlin shows `message`.
    let cocoa = NSError(domain: NSCocoaErrorDomain, code: 4, userInfo: [NSLocalizedDescriptionKey: "The file is missing."])
    XCTAssertEqual(ApiError.message(for: cocoa), "The file is missing.")
    let decoding = DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "bad"))
    XCTAssertNotEqual(ApiError.message(for: decoding), ApiError.genericMessage)
    XCTAssertNotEqual(ApiError.message(for: decoding), offline)
    // A transport failure that is not connectivity: the fallback, never offline.
    XCTAssertEqual(ApiError.message(for: URLError(.badServerResponse), fallback: "Try later."), "Try later.")
  }

  private func waitUntil(_ condition: @escaping @MainActor () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(8)
    while !condition() {
      guard Date() < deadline else {
        XCTFail("timed out")
        return
      }
      try await Task.sleep(for: .milliseconds(20))
    }
  }
}

/// What the screen shows, written the one documented way.
@MainActor
private final class Screen: ObservableObject {
  @Published var loading = true
  var banner: String?
  var caught: Error?
  var finished = false
}

private struct Root: View {
  @ObservedObject var screen: Screen
  let api: ApiClient

  var body: some View {
    if screen.loading {
      ProgressView().task {
        do {
          let _: Me = try await api.get("/api/me")
          screen.banner = "loaded"
        } catch {
          screen.caught = error
          screen.banner = ApiError.message(for: error)
        }
        screen.finished = true
      }
    } else {
      Text("Signed in")
    }
  }

  private struct Me: Decodable {
    let id: String
  }
}

private actor Tokens: SessionTokenProviding {
  func accessToken() async -> String? { "token-1" }

  func refreshedAccessToken(rejecting rejected: String) async -> String? { nil }
}
