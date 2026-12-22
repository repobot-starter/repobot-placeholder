import SwiftUI

/// Every signed-in screen, one entry each, in sidebar order; the first opens after sign-in.
/// `spaceboy add screen <name>` writes View/<Name>/<Name>View.swift and its entry here.
/// The kernel's shell (View/Navigation/KernelShellView.swift) renders them, with account
/// settings last. Signed out, the starter's SignInView shows. Replace these entries freely.
enum AppNav {
  static let screens: [AppScreen] = [
    AppScreen(id: "/projects", title: "Projects", systemImage: "folder", hotkey: "p") { ProjectsListView() },
    AppScreen(id: "/users", title: "Users", systemImage: "person.2", hotkey: "u") { UsersListView() },
  ]
}
