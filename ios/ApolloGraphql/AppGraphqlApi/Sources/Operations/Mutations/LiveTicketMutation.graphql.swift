// @generated
// This file was automatically generated and should not be edited.

@_exported import ApolloAPI

public class LiveTicketMutation: GraphQLMutation {
  public static let operationName: String = "LiveTicket"
  public static let operationDocument: ApolloAPI.OperationDocument = .init(
    definition: .init(
      #"mutation LiveTicket($input: LiveTicketInput!) { liveTicket(input: $input) { __typename url ticket expiresTime topics { __typename key resourceId topic } } }"#
    ))

  public var input: LiveTicketInput

  public init(input: LiveTicketInput) {
    self.input = input
  }

  public var __variables: Variables? { ["input": input] }

  public struct Data: AppGraphqlApi.SelectionSet {
    public let __data: DataDict
    public init(_dataDict: DataDict) { __data = _dataDict }

    public static var __parentType: any ApolloAPI.ParentType { AppGraphqlApi.Objects.Mutation }
    public static var __selections: [ApolloAPI.Selection] { [
      .field("liveTicket", LiveTicket?.self, arguments: ["input": .variable("input")]),
    ] }
    public static var __fulfilledFragments: [any ApolloAPI.SelectionSet.Type] { [
      LiveTicketMutation.Data.self
    ] }

    /// A single-use ticket to follow live topics, each checked against its declared rule
    /// for the caller. Null when live updates are off (the project does not declare
    /// LIVE, or the sandbox): poll instead.
    public var liveTicket: LiveTicket? { __data["liveTicket"] }

    /// LiveTicket
    ///
    /// Parent Type: `LiveTicket`
    public struct LiveTicket: AppGraphqlApi.SelectionSet {
      public let __data: DataDict
      public init(_dataDict: DataDict) { __data = _dataDict }

      public static var __parentType: any ApolloAPI.ParentType { AppGraphqlApi.Objects.LiveTicket }
      public static var __selections: [ApolloAPI.Selection] { [
        .field("__typename", String.self),
        .field("url", String.self),
        .field("ticket", String.self),
        .field("expiresTime", AppGraphqlApi.Instant.self),
        .field("topics", [Topic].self),
      ] }
      public static var __fulfilledFragments: [any ApolloAPI.SelectionSet.Type] { [
        LiveTicketMutation.Data.LiveTicket.self
      ] }

      /// The relay stream to open with EventSource (or a native SSE client): the ticket is in it.
      public var url: String { __data["url"] }
      /// Single use, bound to this page's origin (none for a native app), valid 60 seconds.
      public var ticket: String { __data["ticket"] }
      public var expiresTime: AppGraphqlApi.Instant { __data["expiresTime"] }
      public var topics: [Topic] { __data["topics"] }

      /// LiveTicket.Topic
      ///
      /// Parent Type: `LiveTopicGrant`
      public struct Topic: AppGraphqlApi.SelectionSet {
        public let __data: DataDict
        public init(_dataDict: DataDict) { __data = _dataDict }

        public static var __parentType: any ApolloAPI.ParentType { AppGraphqlApi.Objects.LiveTopicGrant }
        public static var __selections: [ApolloAPI.Selection] { [
          .field("__typename", String.self),
          .field("key", String.self),
          .field("resourceId", String?.self),
          .field("topic", String.self),
        ] }
        public static var __fulfilledFragments: [any ApolloAPI.SelectionSet.Type] { [
          LiveTicketMutation.Data.LiveTicket.Topic.self
        ] }

        public var key: String { __data["key"] }
        public var resourceId: String? { __data["resourceId"] }
        /// The relay's name for the topic; the stream's events carry it as `topic`.
        public var topic: String { __data["topic"] }
      }
    }
  }
}
