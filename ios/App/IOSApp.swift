import SwiftUI

@main
struct IOSApp: App {
  /// APNs device-token callbacks only arrive through an app delegate; the
  /// adaptor forwards them to PushComponent (see PushComponent.swift).
  @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate

  init() {
    let flavor = AppFlavor.resolve()
    let safeConfig: AppConfig
    do {
      safeConfig = try ConfigLoader.load(flavor: flavor)
    } catch {
      fatalError("Failed to load app config for \(flavor.rawValue): \(error.localizedDescription)")
    }

    #if DEBUG
    DevSessionInjector.injectIfRequested(flavor: flavor)
    #endif

    let authClient: AuthClient
    let sessionProvider: SessionTokenProviding
    if safeConfig.authMode == .local {
      authClient = LocalAuthClient(config: safeConfig)
      // Local dev tokens never expire server-side; no refresh needed.
      sessionProvider = StoredSessionProvider(sessionStorage: UserDefaultsSessionStorage())
    } else if let authURL = safeConfig.authURL {
      let builtinAuthClient = BuiltinAuthClient(
        authURL: authURL,
        redirectURL: safeConfig.redirectURL
      )
      authClient = builtinAuthClient
      sessionProvider = builtinAuthClient.sessionRefresher
    } else {
      fatalError("AUTH_MODE=builtin requires a GRAPHQL_URL ending in graphql__request__api.")
    }

    AppComponents.initialize(
      config: safeConfig,
      authClient: authClient,
      graphQLClient: GraphQLClient(config: safeConfig, sessionProvider: sessionProvider),
      sessionProvider: sessionProvider
    )
  }

  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      RootView()
        .environmentObject(store.sessionStore)
        .environmentObject(store.appAlertStore)
        .environmentObject(store.billingStore)
        .environmentObject(store.avatarStore)
        .environmentObject(components)
        .environmentObject(components.projectsPage)
        .environmentObject(components.usersPage)
        .task {
          // The client-only blank pack may have no backend deployed, so
          // never hit the GraphQL API at launch for them. Config load and
          // component init above stay intact so the kernel exemplars keep
          // working if an agent later upgrades the project to a backend pack.
          guard !ActivePack.isClientOnly else { return }
          await components.auth.restoreSessionAndHydrateUser()
        }
        .onOpenURL { incomingURL in
          Task {
            _ = await components.auth.handleIncomingURL(incomingURL)
          }
        }
        .macWindowSizing()
        .onChange(of: scenePhase) { _, phase in
          // live.query: the stream and polls stop in the background, catch up in the foreground.
          Task { await live.setActive(phase != .background) }
        }
    }
    // Menu bar on Mac, Command-key overlay on iPad: Settings…, Sign Out,
    // Go (Command-1…9), sidebar toggle. Edit and Window are the system's.
    .commands {
      ShellCommands()
    }
  }
}
