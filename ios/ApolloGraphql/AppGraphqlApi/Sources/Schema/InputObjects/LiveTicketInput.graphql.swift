// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

public struct LiveTicketInput: InputObject {
  public private(set) var __data: InputDict

  public init(_ data: InputDict) {
    __data = data
  }

  public init(
    topics: [LiveTopicInput]
  ) {
    __data = InputDict([
      "topics": topics
    ])
  }

  /// 1 to 20 topics; the whole request is refused if any one is.
  public var topics: [LiveTopicInput] {
    get { __data["topics"] }
    set { __data["topics"] = newValue }
  }
}
