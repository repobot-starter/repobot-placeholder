import XCTest
@testable import AppIOS

/// `api` and `HttpTransport.send` against a real local server: what is
/// retried, what is not, and which error each failure becomes.
final class ApiClientTests: XCTestCase {
  private struct Ride: Codable, Equatable {
    let id: String
  }

  private struct NewRide: Encodable {
    let pickup: String
  }

  private let server = TestHTTPServer()

  override func tearDown() {
    server.stop()
    super.tearDown()
  }

  func testShippedDefaults() {
    XCTAssertEqual(HttpTransport.shared.budget, 60)
    XCTAssertEqual(HttpTransport.shared.retryDelay, 0.5...1.5)
    XCTAssertEqual(HttpTransport.defaultSession.configuration.timeoutIntervalForRequest, 60)
    XCTAssertEqual(HttpTransport.defaultSession.configuration.timeoutIntervalForResource, 60)
  }

  func testARefusedFirstConnectionIsRetriedForAnUnkeyedPost() async throws {
    let port = TestHTTPServer.closedPort()
    server.enqueue(.respond(status: 201, body: #"{"id":"ride-1"}"#))
    Task.detached { [server] in
      try await Task.sleep(for: .milliseconds(250))
      try server.start(port: port)
    }

    let ride: Ride = try await client(port: port).post("/api/rides", body: NewRide(pickup: "Dock 4"))

    XCTAssertEqual(ride, Ride(id: "ride-1"))
    XCTAssertEqual(server.requests.map(\.path), ["/api/rides"])
    XCTAssertEqual(server.requests.first?.headers["authorization"], "Bearer token-1")
  }

  func testAnUnkeyedPostDroppedAfterSendingIsNotRetried() async throws {
    server.enqueue(.dropAfterRequest)
    server.enqueue(.respond(status: 201, body: #"{"id":"ride-2"}"#))
    let port = try server.start()

    do {
      let _: Ride = try await client(port: port).post("/api/rides", body: NewRide(pickup: "Dock 4"))
      XCTFail("Expected a timeout.")
    } catch let error as ApiError {
      XCTAssertEqual(error, .timeout(safeToRetry: false))
      XCTAssertFalse(error.safeToRetry)
      XCTAssertTrue(error.userMessage.contains("couldn't confirm"))
    }
    XCTAssertEqual(server.requests.count, 1)
  }

  func testAKeyedPostDroppedAfterSendingIsRetriedWithTheSameKey() async throws {
    server.enqueue(.dropAfterRequest)
    server.enqueue(.respond(status: 201, body: #"{"id":"ride-3"}"#))
    let port = try server.start()

    let ride: Ride = try await client(port: port)
      .post("/api/rides", body: NewRide(pickup: "Dock 4"), idempotencyKey: "tap-1")

    XCTAssertEqual(ride, Ride(id: "ride-3"))
    XCTAssertEqual(server.requests.map { $0.headers["idempotency-key"] }, ["tap-1", "tap-1"])
  }

  func testA503IsAServerErrorAndIsNotRetried() async throws {
    server.enqueue(.respond(status: 503, body: "{}"))
    let port = try server.start()

    do {
      let _: Ride = try await client(port: port).post("/api/rides", body: NewRide(pickup: "Dock 4"))
      XCTFail("Expected a server error.")
    } catch let error as ApiError {
      XCTAssertEqual(error, .server(status: 503, safeToRetry: false))
    }
    XCTAssertEqual(server.requests.count, 1)
  }

  func testA401RefreshesOnceAndResends() async throws {
    server.enqueue(.respond(status: 401, body: "{}"))
    server.enqueue(.respond(status: 200, body: #"{"id":"ride-4"}"#))
    let port = try server.start()

    let ride: Ride = try await client(port: port).get("/api/rides/ride-4")

    XCTAssertEqual(ride, Ride(id: "ride-4"))
    XCTAssertEqual(server.requests.map { $0.headers["authorization"] }, ["Bearer token-1", "Bearer token-2"])
  }

  func testA422IsAValidationErrorWithTheEndpointsText() async throws {
    server.enqueue(.respond(status: 422, body: #"{"error":"Pick a pickup point."}"#))
    let port = try server.start()

    do {
      let _: Ride = try await client(port: port).post("/api/rides", body: NewRide(pickup: ""))
      XCTFail("Expected a validation error.")
    } catch let error as ApiError {
      XCTAssertEqual(error, .validation(status: 422, message: "Pick a pickup point."))
      XCTAssertEqual(error.userMessage, "Pick a pickup point.")
    }
  }

  func testSignedOutIsAnAuthErrorAndSendsNothing() async throws {
    let port = try server.start()
    let api = ApiClient(origin: URL(string: "http://127.0.0.1:\(port)")!, sessionProvider: TokenProvider(token: nil))

    do {
      let _: Ride = try await api.get("/api/rides/ride-5")
      XCTFail("Expected an auth error.")
    } catch let error as ApiError {
      XCTAssertEqual(error, .auth(status: 401))
    }
    XCTAssertEqual(server.requests.count, 0)
  }

  /// A connect that never finishes ends in `.timedOut`; the task metrics
  /// show no request started, so it is "offline": nothing was sent.
  func testAConnectThatNeverFinishesIsNotSent() async throws {
    let port = try Backlog.full()
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 1
    let transport = HttpTransport(session: URLSession(configuration: configuration), budget: 1.5)
    let api = ApiClient(origin: URL(string: "http://127.0.0.1:\(port)")!, sessionProvider: TokenProvider(), transport: transport)

    do {
      let _: Ride = try await api.post("/api/rides", body: NewRide(pickup: "Dock 4"))
      XCTFail("Expected an error.")
    } catch let error as ApiError {
      XCTAssertEqual(error, .offline)
      XCTAssertTrue(error.safeToRetry)
      XCTAssertTrue(error.userMessage.contains("Nothing was sent"))
    }
  }

  private func client(port: UInt16) -> ApiClient {
    ApiClient(origin: URL(string: "http://127.0.0.1:\(port)")!, sessionProvider: TokenProvider())
  }
}

/// Hands out token-1, and token-2 once token-1 is rejected.
private actor TokenProvider: SessionTokenProviding {
  private var token: String?

  init(token: String? = "token-1") {
    self.token = token
  }

  func accessToken() async -> String? { token }

  func refreshedAccessToken(rejecting rejected: String) async -> String? {
    token = rejected == "token-1" ? "token-2" : nil
    return token
  }
}

/// A listening port whose accept queue is full: new connects hang.
private enum Backlog {
  private static var held: [Int32] = []

  static func full() throws -> UInt16 {
    let listener = socket(AF_INET, SOCK_STREAM, 0)
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    withUnsafeMutablePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
        _ = bind(listener, generic, length)
        _ = getsockname(listener, generic, &length)
      }
    }
    guard listen(listener, 1) == 0 else { throw URLError(.cannotConnectToHost) }
    held.append(listener)
    for _ in 0..<4 {
      let filler = socket(AF_INET, SOCK_STREAM, 0)
      _ = fcntl(filler, F_SETFL, O_NONBLOCK)
      withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
          _ = connect(filler, generic, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
      }
      held.append(filler)
    }
    return UInt16(bigEndian: address.sin_port)
  }
}
