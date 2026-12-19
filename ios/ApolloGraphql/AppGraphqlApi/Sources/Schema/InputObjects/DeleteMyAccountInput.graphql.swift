// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

public struct DeleteMyAccountInput: InputObject {
  public private(set) var __data: InputDict

  public init(_ data: InputDict) {
    __data = data
  }

  public init(
    confirm: Bool
  ) {
    __data = InputDict([
      "confirm": confirm
    ])
  }

  /// Must be true: the client asked the person to confirm.
  public var confirm: Bool {
    get { __data["confirm"] }
    set { __data["confirm"] = newValue }
  }
}
