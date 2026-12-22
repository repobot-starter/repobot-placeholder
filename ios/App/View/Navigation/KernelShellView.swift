import SwiftUI

/// The signed-in shell: the app's screens (ios/App/AppNav.swift) and the
/// kernel's account settings, in the generic NavigationShellView.
/// Kernel-owned: add screens in AppNav.swift (`spaceboy add screen`), never
/// here; the shell chrome is NavigationShellView (docs/shell.md).
struct KernelShellView: View {
  @EnvironmentObject private var appComponents: AppComponents
  @EnvironmentObject private var sessionStore: SessionStore

  @State private var selectedItemId = AppNav.screens.first?.id ?? Self.settingsId

  static let settingsId = "/settings"

  /// The workspace (the app's screens) and account sections; the Android twin is kernelNavSections.
  static func sections(_ screens: [AppScreen] = AppNav.screens) -> [ShellNavSection] {
    [
      ShellNavSection(id: "workspace", items: screens.map(\.navItem)),
      ShellNavSection(
        id: "account",
        items: [
          ShellNavItem(id: settingsId, label: "Settings", systemImage: "gearshape", hotkey: "s")
        ]
      ),
    ]
  }

  var body: some View {
    NavigationShellView(
      title: appConfig.appName,
      sections: Self.sections(),
      profile: profile,
      settingsItemId: Self.settingsId,
      selectedItemId: $selectedItemId
    ) { itemId in
      if itemId != Self.settingsId, let screen = Self.screen(for: itemId) {
        screen.view()
      } else {
        SettingsView()
      }
    }
  }

  /// The screen for a sidebar id; an unknown id shows the first screen.
  static func screen(for itemId: String, in screens: [AppScreen] = AppNav.screens) -> AppScreen? {
    screens.first { $0.id == itemId } ?? screens.first
  }

  private var profile: ShellProfile? {
    guard let user = sessionStore.state.hydratedUser else {
      return nil
    }
    return ShellProfile(
      label: user.displayName,
      sublabel: user.email,
      avatarURL: Self.avatarURL(avatarUploadId: user.avatarUploadId),
      items: [
        ShellProfileMenuItem(id: Self.settingsId, label: "Account settings", systemImage: "gearshape") {
          selectedItemId = Self.settingsId
        }
      ],
      onSignOut: {
        Task {
          await appComponents.auth.signOut()
        }
      }
    )
  }

  /// PUBLIC avatar uploads serve from the storage kernel's stable file URL
  /// (web twin: AppLayout's avatarUrl via buildPublicFileUrl).
  static func avatarURL(avatarUploadId: String?) -> URL? {
    guard
      let avatarUploadId,
      let endpoint = StorageUploadClient.endpoint(graphqlURL: appConfig.graphqlURL)
    else {
      return nil
    }
    return StorageUploadClient.publicFileURL(endpoint: endpoint, uploadId: avatarUploadId)
  }
}
