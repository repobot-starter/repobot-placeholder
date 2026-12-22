import Foundation

/// GraphQL over plain HTTP: each operation is one JSON POST of
/// `{query, operationName, variables}` to the backend's GraphQL function,
/// with a fresh (refreshed-if-needed) bearer token, sent through
/// HttpTransport.send (queries may be resent; mutations only when never
/// sent). No client library: the
/// documents live in GraphQLOperations.swift and the results are Decodable
/// values (Typedefs.swift).
struct GraphQLClient: GraphQLClientProtocol {
  private let graphqlURL: URL
  private let sessionProvider: SessionTokenProviding
  private let transport: HttpTransport

  init(
    config: AppConfig,
    sessionStorage: SessionStorage = UserDefaultsSessionStorage(),
    transport: HttpTransport = .shared,
    sessionProvider: SessionTokenProviding? = nil
  ) {
    self.graphqlURL = config.graphqlURL
    self.sessionProvider = sessionProvider ?? StoredSessionProvider(sessionStorage: sessionStorage)
    self.transport = transport
  }

  // MARK: Identity

  func fetchCurrentUser() async throws -> CurrentUserData {
    try await perform(GraphQLOperations.getCurrentUser, NoVariables())
  }

  func fetchUsers(input: UserConnectionInput) async throws -> UsersConnectionData {
    try await perform(GraphQLOperations.getUsers, InputVariables(input: input))
  }

  func updateUser(input: UpdateUserInput) async throws -> UpdatedUserData {
    try await perform(GraphQLOperations.updateUser, InputVariables(input: input))
  }

  // MARK: Project

  func fetchProjects(input: ProjectConnectionInput) async throws -> ProjectsConnectionData {
    try await perform(GraphQLOperations.getProjects, InputVariables(input: input))
  }

  func createProject(input: CreateProjectInput) async throws -> CreatedProjectData {
    try await perform(GraphQLOperations.createProject, InputVariables(input: input))
  }

  func updateProject(input: UpdateProjectInput) async throws -> UpdatedProjectData {
    try await perform(GraphQLOperations.updateProject, InputVariables(input: input))
  }

  // MARK: Ai

  /// Anonymous: one of the public operations (publicOperationRootFields in
  /// the backend's GraphqlServer.ts) that work with no session at all.
  func createAiVoiceSession() async throws -> AiVoiceSessionData {
    try await perform(GraphQLOperations.createAiVoiceSession, NoVariables(), authenticated: false)
  }

  // MARK: Payments

  func fetchMySubscription(productKey: String?) async throws -> PaymentSubscriptionData? {
    try await perform(
      GraphQLOperations.mySubscription,
      GraphQLOperations.MySubscriptionVariables(productKey: productKey)
    )
  }

  func createBillingPortalSession(input: CreateBillingPortalSessionInput) async throws -> BillingPortalSessionData {
    try await perform(GraphQLOperations.createBillingPortalSession, InputVariables(input: input))
  }

  // MARK: Saas

  func createSubscriptionCheckoutSession(
    input: CreateSubscriptionCheckoutSessionInput
  ) async throws -> SubscriptionCheckoutSessionData {
    try await perform(GraphQLOperations.createSubscriptionCheckoutSession, InputVariables(input: input))
  }

  // MARK: Storage

  func createUpload(input: CreateUploadInput) async throws -> UploadSlotData {
    try await perform(GraphQLOperations.createUpload, InputVariables(input: input))
  }

  func finalizeUpload(input: FinalizeUploadInput) async throws -> FinalizedUploadData {
    try await perform(GraphQLOperations.finalizeUpload, InputVariables(input: input))
  }

  func deleteUpload(input: DeleteUploadInput) async throws -> Bool {
    try await perform(GraphQLOperations.deleteUpload, InputVariables(input: input))
  }

  // MARK: Push

  func registerPushDevice(input: RegisterPushDeviceInput) async throws -> PushDeviceData {
    try await perform(GraphQLOperations.registerPushDevice, InputVariables(input: input))
  }

  func unregisterPushDevice(input: UnregisterPushDeviceInput) async throws -> Bool {
    try await perform(GraphQLOperations.unregisterPushDevice, InputVariables(input: input))
  }

  func deleteMyAccount() async throws -> Bool {
    try await perform(GraphQLOperations.deleteMyAccount, InputVariables(input: DeleteMyAccountInput(confirm: true)))
  }

  // MARK: Live

  /// Signed-out (no session, or a 401) becomes LiveClientError.signedOut, so
  /// the live client stops instead of retrying.
  func liveTicket(topics: [LiveTopic]) async throws -> LiveTicketGrant? {
    let input = LiveTicketInput(
      topics: topics.map { LiveTopicInput(key: $0.key, resourceId: $0.resourceId) }
    )
    let ticket: LiveTicketFields?
    do {
      ticket = try await perform(GraphQLOperations.liveTicket, InputVariables(input: input))
    } catch GraphQLClientError.unauthenticated {
      throw LiveClientError.signedOut
    } catch let GraphQLClientError.httpFailure(statusCode, _) where statusCode == 401 {
      throw LiveClientError.signedOut
    }
    guard let ticket, let url = URL(string: ticket.url) else {
      return nil
    }
    return LiveTicketGrant(
      url: url,
      topics: ticket.topics.map { LiveTopicGrant(key: $0.key, resourceId: $0.resourceId, topic: $0.topic) }
    )
  }

  // MARK: - Request machinery

  private struct RequestBody<Variables: Encodable>: Encodable {
    let query: String
    let operationName: String
    let variables: Variables
  }

  private struct ErrorsBody: Decodable {
    struct ErrorPayload: Decodable {
      let message: String
    }

    let errors: [ErrorPayload]?
  }

  private struct DataBody<Result: Decodable>: Decodable {
    let data: [String: Result]?
  }

  /// Non-2xx keeps its status code and body (httpFailure), so callers can
  /// tell auth failures (401/403) from transient server errors; a GraphQL
  /// error in a 200 answer becomes upstream(message).
  private func perform<Variables, Result>(
    _ operation: GraphQLOperation<Variables, Result>,
    _ variables: Variables,
    authenticated: Bool = true
  ) async throws -> Result {
    var request = URLRequest(url: graphqlURL)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if authenticated {
      guard let token = await sessionProvider.accessToken() else {
        throw GraphQLClientError.unauthenticated
      }
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    request.httpBody = try JSONEncoder().encode(
      RequestBody(query: operation.document, operationName: operation.name, variables: variables)
    )

    let data: Data
    let http: HTTPURLResponse
    do {
      let isQuery = operation.document.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("query")
      (data, http) = try await transport.send(request, idempotent: isQuery)
    } catch let error as ApiError {
      throw GraphQLClientError.networkFailure(error.userMessage)
    }
    guard (200..<300).contains(http.statusCode) else {
      throw GraphQLClientError.httpFailure(
        statusCode: http.statusCode,
        details: String(data: data, encoding: .utf8)
      )
    }
    // Errors first: a failed field may null data that Result cannot hold.
    if let message = (try? JSONDecoder().decode(ErrorsBody.self, from: data))?.errors?.first?.message {
      throw GraphQLClientError.upstream(message)
    }
    guard
      let body = try? JSONDecoder().decode(DataBody<Result>.self, from: data),
      let result = body.data?[operation.rootField]
    else {
      throw GraphQLClientError.invalidResponse
    }
    return result
  }
}
