import SwiftUI

/// The application shell — the native twin of the web design-system
/// AppShell (see docs/shell.md). Generic over the shell nav schema
/// (ShellNavModels.swift); apps bind it with their nav config and a content
/// host, like KernelShellView does for the Identity exemplar.
///
/// It adapts by horizontal size class (ShellLayout): compact width (iPhone,
/// narrow iPad multitasking) gets a top bar with a menu button and a
/// slide-over sidebar drawer; regular width (iPad, Mac, Vision Pro) gets a
/// persistent NavigationSplitView sidebar built from the same sections. Both
/// layouts host the content in a NavigationStack, publish the menu-bar
/// commands (ShellCommands) and bind Cmd+Shift+<hotkey>.
struct NavigationShellView<Content: View>: View {
  @Environment(\.uiThemeTokens) private var theme
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  let title: String
  let sections: [ShellNavSection]
  var drillUp: ShellDrillUp? = nil
  var profile: ShellProfile? = nil
  /// The item "Settings…" (Command-comma) selects; nil disables the command.
  var settingsItemId: String? = nil
  @Binding var selectedItemId: String
  @ViewBuilder let content: (String) -> Content

  @State private var isSidebarOpen = false
  @State private var columnVisibility = NavigationSplitViewVisibility.all

  private static var drawerWidth: CGFloat { 300 }

  var body: some View {
    Group {
      switch ShellLayout.resolve(horizontalSizeClass: horizontalSizeClass) {
      case .sidebar:
        sidebarLayout
      case .drawer:
        drawerLayout
      }
    }
    .background(hotkeyHandlers)
    .focusedSceneValue(\.shellCommands, commandContext)
  }

  // MARK: Regular width: persistent sidebar

  private var sidebarLayout: some View {
    NavigationSplitView(columnVisibility: $columnVisibility) {
      SidebarMenuView(
        title: title,
        sections: sections,
        drillUp: drillUp,
        profile: profile,
        selectedItemId: selectedItemId,
        showsBrandRow: false,
        onSelect: { item in selectedItemId = item.id }
      )
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .navigationSplitViewColumnWidth(min: 240, ideal: 280, max: 360)
    } detail: {
      NavigationStack {
        content(selectedItemId)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(theme.colors.appBg)
          .navigationTitle(activeItemLabel)
          .navigationBarTitleDisplayMode(.inline)
      }
    }
    .navigationSplitViewStyle(.balanced)
  }

  // MARK: Compact width: top bar + drawer (the phone layout)

  private var drawerLayout: some View {
    NavigationStack {
      ZStack(alignment: .leading) {
        VStack(spacing: 0) {
          topBar
          content(selectedItemId)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(theme.colors.appBg)

        if isSidebarOpen {
          theme.colors.overlayBackdrop
            .ignoresSafeArea()
            .onTapGesture { closeSidebar() }
            .transition(.opacity)
        }

        SidebarMenuView(
          title: title,
          sections: sections,
          drillUp: drillUp.map { drillUp in
            ShellDrillUp(label: drillUp.label) {
              closeSidebar()
              drillUp.action()
            }
          },
          profile: profile.map { profile in
            // Menu-item actions typically navigate, so close the drawer first.
            var wrapped = profile
            wrapped.items = profile.items.map { item in
              ShellProfileMenuItem(id: item.id, label: item.label, systemImage: item.systemImage) {
                closeSidebar()
                item.action()
              }
            }
            return wrapped
          },
          selectedItemId: selectedItemId,
          onSelect: { item in
            selectedItemId = item.id
            closeSidebar()
          }
        )
        .frame(width: Self.drawerWidth)
        .offset(x: isSidebarOpen ? 0 : -(Self.drawerWidth + 24))
        .ignoresSafeArea(edges: .bottom)
      }
      .animation(.easeInOut(duration: 0.2), value: isSidebarOpen)
    }
  }

  private var commandContext: ShellCommandContext {
    ShellCommandContext(
      sections: sections,
      selectedItemId: selectedItemId,
      select: { itemId in
        selectedItemId = itemId
        closeSidebar()
      },
      settingsItemId: settingsItemId,
      signOut: profile?.onSignOut
    )
  }

  private var topBar: some View {
    HStack(spacing: theme.spacing.md) {
      Button {
        withAnimation(.easeInOut(duration: 0.2)) {
          isSidebarOpen.toggle()
        }
      } label: {
        Image(systemName: "line.3.horizontal")
          .font(.system(size: theme.typography.sizes.lg, weight: .medium))
          .foregroundStyle(theme.colors.textPrimary)
          .frame(width: 36, height: 36)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Open navigation")

      Text(activeItemLabel)
        .font(theme.typography.font(size: theme.typography.sizes.md, weight: .semibold))
        .foregroundStyle(theme.colors.textPrimary)
        .lineLimit(1)

      Spacer(minLength: 0)
    }
    .padding(.horizontal, theme.spacing.sm)
    .frame(height: 48)
    .background(theme.colors.surface)
    .overlay(alignment: .bottom) {
      Rectangle()
        .fill(theme.colors.border)
        .frame(height: 1)
    }
  }

  private var activeItemLabel: String {
    ShellNavigation.flattenItems(sections)
      .first { $0.id == selectedItemId }?
      .label ?? title
  }

  /// Cmd+Shift+<key> shortcuts from the nav schema, for hardware keyboards.
  @ViewBuilder
  private var hotkeyHandlers: some View {
    ForEach(Array(ShellNavigation.hotkeyMap(sections)), id: \.key) { key, itemId in
      if let character = key.first {
        Button("") {
          selectedItemId = itemId
          closeSidebar()
        }
        .keyboardShortcut(KeyEquivalent(character), modifiers: [.command, .shift])
        .hidden()
      }
    }
  }

  private func closeSidebar() {
    withAnimation(.easeInOut(duration: 0.2)) {
      isSidebarOpen = false
    }
  }
}
