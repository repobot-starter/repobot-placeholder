import XCTest
@testable import AppIOS

/// The hand-written GraphQL transport (GraphQLClient + GraphQLOperations):
/// what goes on the wire and how answers map to GraphQLClientError. The
/// documents themselves are validated against the backend schema by
/// scripts/native-graphql-operations.test.mjs.
final class GraphQLWireTests: XCTestCase {
  override func tearDown() {
    super.tearDown()
    StubURLProtocol.reset()
  }

  func testEveryDocumentDefinesTheFragmentsItSpreads() {
    let documents = [
      GraphQLOperations.getCurrentUser.document,
      GraphQLOperations.getUsers.document,
      GraphQLOperations.updateUser.document,
      GraphQLOperations.deleteMyAccount.document,
      GraphQLOperations.getProjects.document,
      GraphQLOperations.createProject.document,
      GraphQLOperations.updateProject.document,
      GraphQLOperations.createAiVoiceSession.document,
      GraphQLOperations.mySubscription.document,
      GraphQLOperations.createBillingPortalSession.document,
      GraphQLOperations.createSubscriptionCheckoutSession.document,
      GraphQLOperations.createUpload.document,
      GraphQLOperations.finalizeUpload.document,
      GraphQLOperations.deleteUpload.document,
      GraphQLOperations.registerPushDevice.document,
      GraphQLOperations.unregisterPushDevice.document,
      GraphQLOperations.liveTicket.document,
    ]
    let spread = try! NSRegularExpression(pattern: "\\.\\.\\.([A-Za-z]+)")
    for document in documents {
      let range = NSRange(document.startIndex..., in: document)
      for match in spread.matches(in: document, range: range) {
        let name = (document as NSString).substring(with: match.range(at: 1))
        XCTAssertTrue(document.contains("fragment \(name) on"), "\(name) is spread but not defined in:\n\(document)")
      }
    }
  }

  func testPostsOperationNameAndLeavesNilVariablesOut() async throws {
    StubURLProtocol.respond(json: """
    { "data": { "projects": { "nodes": [], "pageInfo": { "hasNextPage": false, "endCursor": null } } } }
    """)
    let input = ProjectConnectionInput(
      connection: ConnectionInput(pagination: PaginationInput(first: 5), sort: [SortOrderInput(fieldName: "name", direction: .asc)])
    )

    _ = try await makeClient().fetchProjects(input: input)

    let request = try XCTUnwrap(StubURLProtocol.lastRequest)
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: StubURLProtocol.lastBody) as? [String: Any])
    XCTAssertEqual(body["operationName"] as? String, "GetProjects")
    XCTAssertTrue((body["query"] as? String)?.contains("fragment ProjectFields on Project") == true)
    let variables = try XCTUnwrap(body["variables"] as? [String: Any])
    let sentInput = try XCTUnwrap(variables["input"] as? [String: Any])
    XCTAssertNil(sentInput["filters"])
    let connection = try XCTUnwrap(sentInput["connection"] as? [String: Any])
    XCTAssertEqual(connection["pagination"] as? [String: Int], ["first": 5])
    XCTAssertEqual(connection["sort"] as? [[String: String]], [["fieldName": "name", "direction": "asc"]])
  }

  func testNullRootFieldDecodesAsNil() async throws {
    StubURLProtocol.respond(json: #"{ "data": { "mySubscription": null } }"#)

    let subscription = try await makeClient().fetchMySubscription(productKey: nil)

    XCTAssertNil(subscription)
  }

  func testUnknownEnumValueIsKeptRaw() async throws {
    StubURLProtocol.respond(json: """
    { "data": { "currentUser": { "id": "u1", "email": "a@b.c", "displayName": "A", "status": "SUSPENDED",
      "createdTime": "2026-07-18T00:00:00.000Z", "avatarUploadId": null, "account": { "id": "acc1", "name": "Acme" } } } }
    """)

    let user = try await makeClient().fetchCurrentUser()

    XCTAssertNil(user.status.value)
    XCTAssertEqual(user.status.rawValue, "SUSPENDED")
    XCTAssertEqual(user.account?.name, "Acme")
  }

  func testGraphQLErrorBecomesUpstream() async {
    StubURLProtocol.respond(json: #"{ "data": null, "errors": [{ "message": "Project name is taken." }] }"#)

    do {
      _ = try await makeClient().createProject(
        input: CreateProjectInput(idempotencyKey: "k", fields: CreateProjectFields(name: "X"))
      )
      XCTFail("expected an error")
    } catch let GraphQLClientError.upstream(message) {
      XCTAssertEqual(message, "Project name is taken.")
    } catch {
      XCTFail("unexpected \(error)")
    }
  }

  func testNon2xxKeepsStatusAndBody() async {
    StubURLProtocol.respond(json: #"{ "errors": [{ "message": "expired" }] }"#, status: 401)

    do {
      _ = try await makeClient().fetchCurrentUser()
      XCTFail("expected an error")
    } catch let GraphQLClientError.httpFailure(statusCode, details) {
      XCTAssertEqual(statusCode, 401)
      XCTAssertTrue(details?.contains("expired") == true)
    } catch {
      XCTFail("unexpected \(error)")
    }
  }

  func testNoSessionFailsBeforeSending() async {
    do {
      _ = try await makeClient(signedIn: false).fetchCurrentUser()
      XCTFail("expected an error")
    } catch GraphQLClientError.unauthenticated {
      XCTAssertNil(StubURLProtocol.lastRequest)
    } catch {
      XCTFail("unexpected \(error)")
    }
  }

  func testAiVoiceSessionIsAnonymous() async throws {
    StubURLProtocol.respond(json: """
    { "data": { "createAiVoiceSession": { "clientSecret": "s", "expiresAt": null, "model": "m", "voice": "v" } } }
    """)

    let session = try await makeClient(signedIn: false).createAiVoiceSession()

    XCTAssertEqual(session.clientSecret, "s")
    XCTAssertNil(StubURLProtocol.lastRequest?.value(forHTTPHeaderField: "Authorization"))
  }

  private func makeClient(signedIn: Bool = true) -> GraphQLClient {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StubURLProtocol.self]
    return GraphQLClient(
      config: AppConfig(
        flavor: .dev,
        appName: "App",
        graphqlURL: URL(string: "https://example.com/graphql")!,
        authMode: .builtin,
        authMethods: [.emailCode],
        redirectURL: URL(string: "baseapp-dev://auth/callback")!,
        webOrigin: nil,
        localAuthToken: nil
      ),
      transport: HttpTransport(session: URLSession(configuration: configuration)),
      sessionProvider: FixedSessionProvider(
        session: signedIn ? AuthSession(accessToken: "t", refreshToken: nil, expiresAt: nil, email: nil) : nil
      )
    )
  }
}

private struct FixedSessionProvider: SessionTokenProviding {
  let session: AuthSession?

  func accessToken() async -> String? {
    session?.accessToken
  }

  func refreshedAccessToken(rejecting rejected: String) async -> String? {
    nil
  }
}

private final class StubURLProtocol: URLProtocol {
  static var lastRequest: URLRequest?
  static var lastBody = Data()
  private static var payload = Data()
  private static var status = 200

  static func respond(json: String, status: Int = 200) {
    payload = Data(json.utf8)
    self.status = status
  }

  static func reset() {
    lastRequest = nil
    lastBody = Data()
    payload = Data()
    status = 200
  }

  override class func canInit(with request: URLRequest) -> Bool {
    true
  }

  override class func canonicalRequest(for request: URLRequest) -> URLRequest {
    request
  }

  override func startLoading() {
    Self.lastRequest = request
    Self.lastBody = request.httpBody ?? Self.drain(request.httpBodyStream)
    let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Self.payload)
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}

  private static func drain(_ stream: InputStream?) -> Data {
    guard let stream else {
      return Data()
    }
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
      let read = stream.read(&buffer, maxLength: buffer.count)
      guard read > 0 else {
        break
      }
      data.append(buffer, count: read)
    }
    return data
  }
}
