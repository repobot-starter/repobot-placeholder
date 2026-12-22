import Foundation

// The slice of the backend schema (Graphql/**/*.gql) the app's operations use:
// enums and input objects, written by hand. When an operation needs a new
// input or enum, add it here with the schema's field names; nil optionals are
// left out of the request, as the schema's nullable input fields expect.
// scripts/native-graphql-operations.test.mjs checks the operation documents
// (GraphQLOperations.swift) against the schema.

/// A server enum value as received: a case this build knows, or the raw value
/// of a case the server added since (enums may grow, so decoding never fails).
enum GraphQLEnum<Value: RawRepresentable & Hashable>: Hashable where Value.RawValue == String {
  case `case`(Value)
  case unknown(String)

  init(_ value: Value) {
    self = .case(value)
  }

  init(rawValue: String) {
    self = Value(rawValue: rawValue).map { .case($0) } ?? .unknown(rawValue)
  }

  /// The known case, or nil for a value this build does not know.
  var value: Value? {
    if case let .case(value) = self {
      return value
    }
    return nil
  }

  var rawValue: String {
    switch self {
    case let .case(value):
      return value.rawValue
    case let .unknown(raw):
      return raw
    }
  }
}

extension GraphQLEnum: Codable {
  init(from decoder: Decoder) throws {
    self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(rawValue)
  }
}

// MARK: - Enums

enum SortDirection: String, Codable, Hashable {
  case asc
  case desc
}

enum UserStatus: String, Codable, Hashable {
  case active = "ACTIVE"
  case disabled = "DISABLED"
}

enum ProjectStatus: String, Codable, Hashable {
  case active = "ACTIVE"
  case archived = "ARCHIVED"
}

enum SubscriptionStatus: String, Codable, Hashable {
  case active = "ACTIVE"
  case pastDue = "PAST_DUE"
  case canceled = "CANCELED"
}

enum SubscriptionInterval: String, Codable, Hashable {
  case month = "MONTH"
  case year = "YEAR"
}

enum CheckoutProvider: String, Codable, Hashable {
  case local = "LOCAL"
  case stripe = "STRIPE"
}

enum CheckoutSessionStatus: String, Codable, Hashable {
  case pending = "PENDING"
  case paid = "PAID"
}

enum UploadVisibility: String, Codable, Hashable {
  case `public` = "PUBLIC"
  case `private` = "PRIVATE"
}

enum UploadStatus: String, Codable, Hashable {
  case pending = "PENDING"
  case ready = "READY"
}

enum UploadProfile: String, Codable, Hashable {
  case `default` = "DEFAULT"
  case drive = "DRIVE"
  case media = "MEDIA"
}

enum PushDevicePlatform: String, Codable, Hashable {
  case web = "WEB"
  case ios = "IOS"
  case android = "ANDROID"
}

enum ApnsEnvironment: String, Codable, Hashable {
  case production = "PRODUCTION"
  case sandbox = "SANDBOX"
}

// MARK: - Connections

struct PaginationInput: Encodable, Hashable {
  var first: Int
  var after: String? = nil
}

struct SortOrderInput: Encodable, Hashable {
  var fieldName: String
  var direction: SortDirection
}

struct ConnectionInput: Encodable, Hashable {
  var pagination: PaginationInput
  var sort: [SortOrderInput]
}

// MARK: - Identity

struct UserConnectionFilters: Encodable, Hashable {
  var email: String? = nil
  var displayName: String? = nil
  var statuses: [UserStatus]? = nil
  var includeTestPersonas: Bool? = nil
}

struct UserConnectionInput: Encodable, Hashable {
  var filters: UserConnectionFilters? = nil
  var connection: ConnectionInput
}

struct UpdateUserFields: Encodable, Hashable {
  var displayName: String? = nil
  var status: UserStatus? = nil
  var avatarUploadId: String? = nil
}

struct UpdateUserInput: Encodable, Hashable {
  var objectId: String
  var idempotencyKey: String
  var fields: UpdateUserFields
}

struct DeleteMyAccountInput: Encodable, Hashable {
  var confirm: Bool
}

// MARK: - Project

struct ProjectConnectionFilters: Encodable, Hashable {
  var name: String? = nil
  var statuses: [ProjectStatus]? = nil
}

struct ProjectConnectionInput: Encodable, Hashable {
  var filters: ProjectConnectionFilters? = nil
  var connection: ConnectionInput
}

struct CreateProjectFields: Encodable, Hashable {
  var name: String
  var description: String? = nil
}

struct CreateProjectInput: Encodable, Hashable {
  var idempotencyKey: String
  var fields: CreateProjectFields
}

struct UpdateProjectFields: Encodable, Hashable {
  var name: String? = nil
  var description: String? = nil
  var doArchive: Bool? = nil
}

struct UpdateProjectInput: Encodable, Hashable {
  var objectId: String
  var idempotencyKey: String
  var fields: UpdateProjectFields
}

// MARK: - Payments and Saas

struct CreateBillingPortalSessionInput: Encodable, Hashable {
  var origin: String
}

struct CreateSubscriptionCheckoutSessionFields: Encodable, Hashable {
  var origin: String
  var productKey: String? = nil
  var returnPath: String? = nil
}

struct CreateSubscriptionCheckoutSessionInput: Encodable, Hashable {
  var idempotencyKey: String
  var fields: CreateSubscriptionCheckoutSessionFields
}

// MARK: - Storage

struct CreateUploadFields: Encodable, Hashable {
  var contentType: String
  var sizeBytes: Int
  var visibility: UploadVisibility
  var profile: UploadProfile? = nil
}

struct CreateUploadInput: Encodable, Hashable {
  var idempotencyKey: String
  var fields: CreateUploadFields
}

struct FinalizeUploadInput: Encodable, Hashable {
  var uploadId: String
}

struct DeleteUploadInput: Encodable, Hashable {
  var uploadId: String
}

// MARK: - Push

struct RegisterPushDeviceInput: Encodable, Hashable {
  var platform: PushDevicePlatform
  var endpoint: String
  var subscriptionJson: String
  var apnsEnvironment: ApnsEnvironment? = nil
}

struct UnregisterPushDeviceInput: Encodable, Hashable {
  var endpoint: String
}

// MARK: - Live

struct LiveTopicInput: Encodable, Hashable {
  var key: String
  var resourceId: String? = nil
}

struct LiveTicketInput: Encodable, Hashable {
  var topics: [LiveTopicInput]
}
