// @generated
// This file was automatically generated and should not be edited.

import ApolloAPI

/// Apple's push gateway an iPhone's device token belongs to.
public enum ApnsEnvironment: String, EnumType {
  /// TestFlight and App Store builds (aps-environment production).
  case production = "PRODUCTION"
  /// Development-signed builds run from Xcode (aps-environment development).
  case sandbox = "SANDBOX"
}
