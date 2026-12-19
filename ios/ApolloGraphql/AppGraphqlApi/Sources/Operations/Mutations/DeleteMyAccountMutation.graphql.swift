// @generated
// This file was automatically generated and should not be edited.

@_exported import ApolloAPI

public class DeleteMyAccountMutation: GraphQLMutation {
  public static let operationName: String = "DeleteMyAccount"
  public static let operationDocument: ApolloAPI.OperationDocument = .init(
    definition: .init(
      #"mutation DeleteMyAccount($input: DeleteMyAccountInput!) { deleteMyAccount(input: $input) }"#
    ))

  public var input: DeleteMyAccountInput

  public init(input: DeleteMyAccountInput) {
    self.input = input
  }

  public var __variables: Variables? { ["input": input] }

  public struct Data: AppGraphqlApi.SelectionSet {
    public let __data: DataDict
    public init(_dataDict: DataDict) { __data = _dataDict }

    public static var __parentType: any ApolloAPI.ParentType { AppGraphqlApi.Objects.Mutation }
    public static var __selections: [ApolloAPI.Selection] { [
      .field("deleteMyAccount", Bool.self, arguments: ["input": .variable("input")]),
    ] }
    public static var __fulfilledFragments: [any ApolloAPI.SelectionSet.Type] { [
      DeleteMyAccountMutation.Data.self
    ] }

    /// Deletes the caller's own account (App Store guideline 5.1.1(v); docs/auth.md,
    /// "Deleting an account"): their data (the app's part through
    /// AccountDeletionSeed.ts), their user, the account when nobody else is in it,
    /// their sign-in on every device, and their Sign in with Apple token at Apple;
    /// then emails a confirmation. From a session that signed in within the last
    /// 10 minutes (FAILED_PRECONDITION otherwise: sign in again); never from an
    /// access token. Refused while a subscription is live, and for the last owner
    /// of an account other people are in. Safe to call again.
    public var deleteMyAccount: Bool { __data["deleteMyAccount"] }
  }
}
