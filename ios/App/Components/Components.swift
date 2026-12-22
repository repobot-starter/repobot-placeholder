import Foundation
import SwiftUI

var gql: GraphQLClientProtocol { _gql! }
private var _gql: GraphQLClientProtocol?

var appAuthClient: AuthClient { _appAuthClient! }
private var _appAuthClient: AuthClient?

/// The project's own /api routes (App/Api/ApiClient.swift), on WEB_ORIGIN.
var api: ApiClient {
  guard let _api else {
    fatalError("api needs WEB_ORIGIN: run `spaceboy app config` and rebuild.")
  }
  return _api
}
private var _api: ApiClient?

var appConfig: AppConfig { _appConfig! }
private var _appConfig: AppConfig?

var store: AppStore { _store! }
private var _store: AppStore?

var components: AppComponents { _components! }
private var _components: AppComponents?

@MainActor
final class AppComponents: ObservableObject {
  let auth: AuthComponent
  let user: UserComponent
  let project: ProjectComponent
  let projectsPage: ProjectsPageComponent
  let usersPage: UsersPageComponent
  let aiChat: AiChatComponent
  let aiVoice: AiVoiceComponent
  let billing: BillingComponent
  let avatarUpload: AvatarUploadComponent
  let push: PushComponent

  init() {
    self.auth = AuthComponent()
    self.user = UserComponent()
    self.project = ProjectComponent()
    self.projectsPage = ProjectsPageComponent()
    self.usersPage = UsersPageComponent()
    self.aiChat = AiChatComponent()
    self.aiVoice = AiVoiceComponent()
    self.billing = BillingComponent(
      billingStore: store.billingStore,
      api: GraphQLBillingApi(),
      webOrigin: { appConfig.resolvedWebOrigin }
    )
    self.avatarUpload = AvatarUploadComponent(
      avatarStore: store.avatarStore,
      api: GraphQLAvatarApi(),
      refreshUser: { await components.auth.refreshHydratedUser() }
    )
    self.push = PushComponent()
  }

  static func initialize(
    config: AppConfig,
    authClient: AuthClient,
    graphQLClient: GraphQLClientProtocol,
    sessionProvider: SessionTokenProviding
  ) {
    if _components != nil {
      assertionFailure("AppComponents.initialize(...) called more than once.")
      return
    }
    _appConfig = config
    _appAuthClient = authClient
    _gql = graphQLClient
    _api = config.resolvedWebOrigin.map { ApiClient(origin: $0, sessionProvider: sessionProvider) }
    // live.query (App/Live/LiveQuery.swift) refetches and asks tickets through it.
    LiveQueries.useApi(_api)
    _store = AppStore()
    _components = AppComponents()
    // Live updates (App/Live/, docs/live.md): `.live(...)` views get tickets
    // through the app's GraphQL client.
    Task {
      await LiveClient.shared.setTicketProvider { topics in
        try await graphQLClient.liveTicket(topics: topics)
      }
    }
  }
}
