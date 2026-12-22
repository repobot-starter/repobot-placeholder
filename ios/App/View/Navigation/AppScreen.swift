import SwiftUI

/// One signed-in screen: its row in the shell's sidebar and the view it shows.
/// The app lists its screens in ios/App/AppNav.swift (`spaceboy add screen`);
/// KernelShellView renders them. Kernel-owned (docs/shell.md).
struct AppScreen: Identifiable {
  /// Stable id; screens use their web path ("/runs") so the IA stays mirrored across platforms.
  let id: String
  let title: String
  /// An SF Symbol name.
  let systemImage: String
  /// Single character; bound to Cmd+Shift+<key> on hardware keyboards.
  let hotkey: String?
  let view: () -> AnyView

  init<Content: View>(
    id: String,
    title: String,
    systemImage: String = "star",
    hotkey: String? = nil,
    @ViewBuilder view: @escaping () -> Content
  ) {
    self.id = id
    self.title = title
    self.systemImage = systemImage
    self.hotkey = hotkey
    self.view = { AnyView(view()) }
  }

  var navItem: ShellNavItem {
    ShellNavItem(id: id, label: title, systemImage: systemImage, hotkey: hotkey)
  }
}
