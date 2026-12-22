import Foundation

/// One GraphQL operation: its document (with every fragment it spreads), the
/// variables it takes and the root field its result sits under. GraphQLClient
/// posts it as `{query, operationName, variables}` and decodes
/// `data.<rootField>` as `Result`.
struct GraphQLOperation<Variables: Encodable, Result: Decodable> {
  let name: String
  let rootField: String
  let document: String

  init(_ document: String, rootField: String, fragments: [String] = []) {
    self.name = Self.operationName(in: document)
    self.rootField = rootField
    self.document = ([document] + fragments).joined(separator: "\n")
  }

  /// "query GetUsers($input: …) {" -> "GetUsers".
  private static func operationName(in document: String) -> String {
    let words = document.split(whereSeparator: { $0.isWhitespace || $0 == "(" || $0 == "{" })
    return words.count > 1 ? String(words[1]) : ""
  }
}

/// Variables of an operation whose only argument is `$input`.
struct InputVariables<Input: Encodable>: Encodable {
  let input: Input
}

struct NoVariables: Encodable {}

/// The app's operations, written by hand against the backend schema
/// (Graphql/**/*.gql). scripts/native-graphql-operations.test.mjs validates
/// every document in this file against that schema, so a renamed or removed
/// field fails CI instead of the app. To add one: write the document here,
/// its result type in Typedefs.swift, its inputs in GraphQLSchema.swift and
/// a method on GraphQLClientProtocol.
enum GraphQLOperations {
  // MARK: Fragments

  static let userFields = """
    fragment UserFields on User {
      id
      email
      displayName
      status
      createdTime
      avatarUploadId
      account {
        id
        name
      }
    }
    """

  static let projectFields = """
    fragment ProjectFields on Project {
      id
      name
      description
      status
      createdTime
      archivedAt
      createdBy {
        id
        displayName
      }
    }
    """

  static let pageInfoFields = """
    fragment PageInfoFields on PageInfo {
      hasNextPage
      endCursor
    }
    """

  static let paymentSubscriptionFields = """
    fragment PaymentSubscriptionFields on PaymentSubscription {
      id
      status
      provider
      productKey
      productName
      amountTotal
      currency
      recurringInterval
      currentPeriodEnd
      createdTime
    }
    """

  static let checkoutSessionFields = """
    fragment CheckoutSessionFields on CheckoutSession {
      id
      provider
      status
      checkoutUrl
      productKey
      productName
      amountTotal
      currency
      deliveryAvailable
      createdTime
    }
    """

  // MARK: Identity

  static let getCurrentUser = GraphQLOperation<NoVariables, UserFields>(
    """
    query GetCurrentUser {
      currentUser {
        ...UserFields
      }
    }
    """,
    rootField: "currentUser",
    fragments: [userFields]
  )

  static let getUsers = GraphQLOperation<InputVariables<UserConnectionInput>, UsersConnectionData>(
    """
    query GetUsers($input: UserConnectionInput!) {
      users(input: $input) {
        nodes {
          ...UserFields
        }
        pageInfo {
          ...PageInfoFields
        }
      }
    }
    """,
    rootField: "users",
    fragments: [userFields, pageInfoFields]
  )

  static let updateUser = GraphQLOperation<InputVariables<UpdateUserInput>, UserFields>(
    """
    mutation UpdateUser($input: UpdateUserInput!) {
      updateUser(input: $input) {
        ...UserFields
      }
    }
    """,
    rootField: "updateUser",
    fragments: [userFields]
  )

  static let deleteMyAccount = GraphQLOperation<InputVariables<DeleteMyAccountInput>, Bool>(
    """
    mutation DeleteMyAccount($input: DeleteMyAccountInput!) {
      deleteMyAccount(input: $input)
    }
    """,
    rootField: "deleteMyAccount"
  )

  // MARK: Project

  static let getProjects = GraphQLOperation<InputVariables<ProjectConnectionInput>, ProjectsConnectionData>(
    """
    query GetProjects($input: ProjectConnectionInput!) {
      projects(input: $input) {
        nodes {
          ...ProjectFields
        }
        pageInfo {
          ...PageInfoFields
        }
      }
    }
    """,
    rootField: "projects",
    fragments: [projectFields, pageInfoFields]
  )

  static let createProject = GraphQLOperation<InputVariables<CreateProjectInput>, ProjectFields>(
    """
    mutation CreateProject($input: CreateProjectInput!) {
      createProject(input: $input) {
        ...ProjectFields
      }
    }
    """,
    rootField: "createProject",
    fragments: [projectFields]
  )

  static let updateProject = GraphQLOperation<InputVariables<UpdateProjectInput>, ProjectFields>(
    """
    mutation UpdateProject($input: UpdateProjectInput!) {
      updateProject(input: $input) {
        ...ProjectFields
      }
    }
    """,
    rootField: "updateProject",
    fragments: [projectFields]
  )

  // MARK: Ai

  static let createAiVoiceSession = GraphQLOperation<NoVariables, AiVoiceSessionFields>(
    """
    mutation CreateAiVoiceSession {
      createAiVoiceSession {
        clientSecret
        expiresAt
        model
        voice
      }
    }
    """,
    rootField: "createAiVoiceSession"
  )

  // MARK: Payments and Saas

  struct MySubscriptionVariables: Encodable {
    let productKey: String?
  }

  static let mySubscription = GraphQLOperation<MySubscriptionVariables, PaymentSubscriptionFields?>(
    """
    query MySubscription($productKey: String) {
      mySubscription(productKey: $productKey) {
        ...PaymentSubscriptionFields
      }
    }
    """,
    rootField: "mySubscription",
    fragments: [paymentSubscriptionFields]
  )

  static let createBillingPortalSession = GraphQLOperation<
    InputVariables<CreateBillingPortalSessionInput>, BillingPortalSessionFields
  >(
    """
    mutation CreateBillingPortalSession($input: CreateBillingPortalSessionInput!) {
      createBillingPortalSession(input: $input) {
        url
      }
    }
    """,
    rootField: "createBillingPortalSession"
  )

  static let createSubscriptionCheckoutSession = GraphQLOperation<
    InputVariables<CreateSubscriptionCheckoutSessionInput>, CheckoutSessionFields
  >(
    """
    mutation CreateSubscriptionCheckoutSession($input: CreateSubscriptionCheckoutSessionInput!) {
      createSubscriptionCheckoutSession(input: $input) {
        ...CheckoutSessionFields
      }
    }
    """,
    rootField: "createSubscriptionCheckoutSession",
    fragments: [checkoutSessionFields]
  )

  // MARK: Storage

  static let createUpload = GraphQLOperation<InputVariables<CreateUploadInput>, UploadSlotFields>(
    """
    mutation CreateUpload($input: CreateUploadInput!) {
      createUpload(input: $input) {
        uploadId
        uploadUrl
        headersJson
        upload {
          id
          contentType
          sizeBytes
          visibility
          status
        }
      }
    }
    """,
    rootField: "createUpload"
  )

  static let finalizeUpload = GraphQLOperation<InputVariables<FinalizeUploadInput>, FinalizedUploadFields>(
    """
    mutation FinalizeUpload($input: FinalizeUploadInput!) {
      finalizeUpload(input: $input) {
        id
        status
        sizeBytes
      }
    }
    """,
    rootField: "finalizeUpload"
  )

  static let deleteUpload = GraphQLOperation<InputVariables<DeleteUploadInput>, Bool>(
    """
    mutation DeleteUpload($input: DeleteUploadInput!) {
      deleteUpload(input: $input)
    }
    """,
    rootField: "deleteUpload"
  )

  // MARK: Push

  static let registerPushDevice = GraphQLOperation<InputVariables<RegisterPushDeviceInput>, PushDeviceFields>(
    """
    mutation RegisterPushDevice($input: RegisterPushDeviceInput!) {
      registerPushDevice(input: $input) {
        id
        platform
        endpoint
        rotatedTime
      }
    }
    """,
    rootField: "registerPushDevice"
  )

  static let unregisterPushDevice = GraphQLOperation<InputVariables<UnregisterPushDeviceInput>, Bool>(
    """
    mutation UnregisterPushDevice($input: UnregisterPushDeviceInput!) {
      unregisterPushDevice(input: $input)
    }
    """,
    rootField: "unregisterPushDevice"
  )

  // MARK: Live

  /// A single-use ticket to follow live topics (App/Live/LiveClient.swift).
  static let liveTicket = GraphQLOperation<InputVariables<LiveTicketInput>, LiveTicketFields?>(
    """
    mutation LiveTicket($input: LiveTicketInput!) {
      liveTicket(input: $input) {
        url
        ticket
        expiresTime
        topics {
          key
          resourceId
          topic
        }
      }
    }
    """,
    rootField: "liveTicket"
  )
}
