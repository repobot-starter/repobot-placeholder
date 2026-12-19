// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

public struct CreateSubscriptionCheckoutSessionFields: InputObject {
  public private(set) var __data: InputDict

  public init(_ data: InputDict) {
    __data = data
  }

  public init(
    origin: String,
    productKey: GraphQLNullable<String> = nil,
    returnPath: GraphQLNullable<String> = nil
  ) {
    __data = InputDict([
      "origin": origin,
      "productKey": productKey,
      "returnPath": returnPath
    ])
  }

  /// The web app's origin (window.location.origin); success/cancel redirects are built from it.
  public var origin: String {
    get { __data["origin"] }
    set { __data["origin"] = newValue }
  }

  /// Which catalog plan to subscribe to; omitted means the default plan.
  public var productKey: GraphQLNullable<String> {
    get { __data["productKey"] }
    set { __data["productKey"] = newValue }
  }

  /// Optional same-origin path (e.g. "/orders") the checkout journey hands the
  /// buyer back to: after server-verified payment the success page sends them
  /// there with ?session=<id>, and the cancelled page links back to it. Must
  /// start with a single "/", no scheme, at most 512 characters; anything else
  /// is INVALID_ARGUMENT. Omitted keeps the kernel's own pages as the end.
  public var returnPath: GraphQLNullable<String> {
    get { __data["returnPath"] }
    set { __data["returnPath"] = newValue }
  }
}
