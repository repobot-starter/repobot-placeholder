import SwiftUI

/// Which chrome NavigationShellView renders. One rule for every Apple
/// device, so apps never branch on iPad/Mac themselves:
///
/// - `.drawer`: compact width (iPhone, iPad Slide Over / narrow Split View):
///   top bar plus slide-over sidebar drawer, the phone layout.
/// - `.sidebar`: regular width (iPad full screen or wide Split View, Mac
///   Catalyst, Vision Pro running the iPad app): a persistent
///   `NavigationSplitView` sidebar built from the same nav sections, with the
///   content in the detail column.
///
/// The size class, not the device idiom, decides: an iPad app squeezed into
/// a third of the screen is a phone layout, and resizing a Mac window never
/// drops below the minimum size where the sidebar fits (MacWindowSizing).
enum ShellLayout: Equatable {
  case drawer
  case sidebar

  static func resolve(horizontalSizeClass: UserInterfaceSizeClass?) -> ShellLayout {
    horizontalSizeClass == .regular ? .sidebar : .drawer
  }
}
