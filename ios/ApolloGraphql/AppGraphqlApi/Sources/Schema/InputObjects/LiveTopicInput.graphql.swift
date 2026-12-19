// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

/// A topic a page asks to follow: a key declared in Services/Live/LiveTopics.ts.
public struct LiveTopicInput: InputObject {
  public private(set) var __data: InputDict

  public init(_ data: InputDict) {
    __data = data
  }

  public init(
    key: String,
    resourceId: GraphQLNullable<String> = nil
  ) {
    __data = InputDict([
      "key": key,
      "resourceId": resourceId
    ])
  }

  public var key: String {
    get { __data["key"] }
    set { __data["key"] = newValue }
  }

  /// The resource to follow, for memberOnly topics only (for example a project id).
  public var resourceId: GraphQLNullable<String> {
    get { __data["resourceId"] }
    set { __data["resourceId"] = newValue }
  }
}
