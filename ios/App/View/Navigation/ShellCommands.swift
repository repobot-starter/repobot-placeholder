import SwiftUI

/// What the signed-in shell offers the menu bar (Mac) and the hardware
/// keyboard shortcut overlay (iPad, hold Command). NavigationShellView
/// publishes it as a focused scene value, so every app that renders the
/// kernel shell gets the menus without writing any.
struct ShellCommandContext {
  let sections: [ShellNavSection]
  let selectedItemId: String
  let select: (String) -> Void
  /// The nav item "Settings…" (Command-comma) opens; nil disables it.
  var settingsItemId: String? = nil
  var signOut: (() -> Void)? = nil

  /// The items Command-1 … Command-9 jump to: top-level items with no
  /// children, in sidebar order (Mail and Finder use the same convention).
  static func numberedItems(_ sections: [ShellNavSection]) -> [ShellNavItem] {
    Array(sections.flatMap(\.items).filter { $0.children.isEmpty }.prefix(9))
  }
}

extension FocusedValues {
  @Entry var shellCommands: ShellCommandContext? = nil
}

/// Menu-bar commands for the kernel shell. On Mac Catalyst these are the
/// app's File / Go / app-menu items; Edit and Window come from the system.
/// On iPad they appear in the Command-key shortcut overlay.
struct ShellCommands: Commands {
  @FocusedValue(\.shellCommands) private var shell

  var body: some Commands {
    // Settings… (Command-comma) in the app menu, the Mac convention.
    CommandGroup(replacing: .appSettings) {
      Button("Settings…") {
        if let shell, let settingsItemId = shell.settingsItemId {
          shell.select(settingsItemId)
        }
      }
      .keyboardShortcut(",", modifiers: .command)
      .disabled(shell?.settingsItemId == nil)
    }

    // File: the system keeps New Window (Command-N) on Mac; screens bind
    // their primary "new" action to Shift-Command-N (ProjectsListView).
    CommandGroup(after: .newItem) {
      Button("Sign Out") { shell?.signOut?() }
        .disabled(shell?.signOut == nil)
    }

    SidebarCommands()

    CommandMenu("Go") {
      if let shell {
        ForEach(Array(ShellCommandContext.numberedItems(shell.sections).enumerated()), id: \.element.id) {
          index, item in
          Button(item.label) { shell.select(item.id) }
            .keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: .command)
        }
      } else {
        Button("Sign in to navigate") {}
          .disabled(true)
      }
    }
  }
}
