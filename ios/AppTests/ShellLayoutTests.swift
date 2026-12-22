import SwiftUI
import XCTest
@testable import AppIOS

/// The shell's adaptive rule (ShellLayout) and the menu-bar numbering
/// (ShellCommandContext): regular width gets the persistent sidebar, compact
/// or unknown width the phone drawer; Command-1…9 follow sidebar order.
final class ShellLayoutTests: XCTestCase {
  func testRegularWidthUsesSidebar() {
    XCTAssertEqual(ShellLayout.resolve(horizontalSizeClass: .regular), .sidebar)
  }

  func testCompactWidthUsesDrawer() {
    XCTAssertEqual(ShellLayout.resolve(horizontalSizeClass: .compact), .drawer)
  }

  func testUnknownWidthFallsBackToDrawer() {
    XCTAssertEqual(ShellLayout.resolve(horizontalSizeClass: nil), .drawer)
  }

  func testNumberedItemsSkipGroupsAndCapAtNine() {
    let groups = ShellNavItem(
      id: "/users",
      label: "Users",
      children: [ShellNavItem(id: "/users/admins", label: "Admins")]
    )
    let flat = (1...10).map { ShellNavItem(id: "/item\($0)", label: "Item \($0)") }
    let sections = [
      ShellNavSection(id: "a", items: [flat[0], groups]),
      ShellNavSection(id: "b", items: Array(flat.dropFirst())),
    ]

    let numbered = ShellCommandContext.numberedItems(sections)

    XCTAssertEqual(numbered.count, 9)
    XCTAssertEqual(numbered.first?.id, "/item1")
    XCTAssertFalse(numbered.contains { $0.id == "/users" })
    XCTAssertEqual(numbered.last?.id, "/item9")
  }
}
