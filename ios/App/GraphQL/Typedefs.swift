import Foundation

// What the app's operations select (GraphQLOperations.swift), as plain
// Decodable values: one struct per fragment or selection. The aliases below
// name each operation's result so feature code reads by purpose. A field
// added to a selection is added here too.

struct UserFields: Decodable, Hashable {
  struct Account: Decodable, Hashable {
    let id: String
    let name: String
  }

  let id: String
  let email: String
  let displayName: String
  let status: GraphQLEnum<UserStatus>
  let createdTime: String
  let avatarUploadId: String?
  let account: Account?
}

struct ProjectFields: Decodable, Hashable {
  struct CreatedBy: Decodable, Hashable {
    let id: String
    let displayName: String
  }

  let id: String
  let name: String
  let description: String?
  let status: GraphQLEnum<ProjectStatus>
  let createdTime: String
  let archivedAt: String?
  let createdBy: CreatedBy
}

struct PageInfoFields: Decodable, Hashable {
  let hasNextPage: Bool
  let endCursor: String?
}

/// A connection page; the schema's nodes are nullable (`[User]!`).
struct GraphQLConnection<Node: Decodable & Hashable>: Decodable, Hashable {
  let nodes: [Node?]
  let pageInfo: PageInfoFields
}

struct PaymentSubscriptionFields: Decodable, Hashable {
  let id: String
  let status: GraphQLEnum<SubscriptionStatus>
  let provider: GraphQLEnum<CheckoutProvider>
  let productKey: String
  let productName: String
  let amountTotal: Int
  let currency: String
  let recurringInterval: GraphQLEnum<SubscriptionInterval>
  let currentPeriodEnd: String?
  let createdTime: String
}

struct CheckoutSessionFields: Decodable, Hashable {
  let id: String
  let provider: GraphQLEnum<CheckoutProvider>
  let status: GraphQLEnum<CheckoutSessionStatus>
  let checkoutUrl: String
  let productKey: String
  let productName: String
  let amountTotal: Int
  let currency: String
  let deliveryAvailable: Bool
  let createdTime: String
}

struct BillingPortalSessionFields: Decodable, Hashable {
  let url: String
}

struct AiVoiceSessionFields: Decodable, Hashable {
  let clientSecret: String
  let expiresAt: String?
  let model: String
  let voice: String
}

struct UploadSlotFields: Decodable, Hashable {
  struct Upload: Decodable, Hashable {
    let id: String
    let contentType: String
    let sizeBytes: Int
    let visibility: GraphQLEnum<UploadVisibility>
    let status: GraphQLEnum<UploadStatus>
  }

  let uploadId: String
  let uploadUrl: String
  let headersJson: String
  let upload: Upload
}

struct FinalizedUploadFields: Decodable, Hashable {
  let id: String
  let status: GraphQLEnum<UploadStatus>
  let sizeBytes: Int
}

struct PushDeviceFields: Decodable, Hashable {
  let id: String
  let platform: GraphQLEnum<PushDevicePlatform>
  let endpoint: String
  let rotatedTime: String
}

struct LiveTicketFields: Decodable, Hashable {
  struct Topic: Decodable, Hashable {
    let key: String
    let resourceId: String?
    let topic: String
  }

  let url: String
  let ticket: String
  let expiresTime: String
  let topics: [Topic]
}

typealias CurrentUserData = UserFields
typealias UpdatedUserData = UserFields
typealias UsersConnectionData = GraphQLConnection<UserFields>
typealias UserRowData = UserFields
typealias ProjectsConnectionData = GraphQLConnection<ProjectFields>
typealias ProjectRowData = ProjectFields
typealias CreatedProjectData = ProjectFields
typealias UpdatedProjectData = ProjectFields
typealias AiVoiceSessionData = AiVoiceSessionFields
typealias PaymentSubscriptionData = PaymentSubscriptionFields
typealias BillingPortalSessionData = BillingPortalSessionFields
typealias SubscriptionCheckoutSessionData = CheckoutSessionFields
typealias UploadSlotData = UploadSlotFields
typealias FinalizedUploadData = FinalizedUploadFields
typealias PushDeviceData = PushDeviceFields
typealias PushDevicePlatformValue = PushDevicePlatform
typealias ProjectStatusValue = ProjectStatus
typealias UserStatusValue = UserStatus
typealias SubscriptionStatusValue = SubscriptionStatus
typealias SubscriptionIntervalValue = SubscriptionInterval

extension CurrentUserData {
  var stringId: String { id }
}
