import SwiftUI
import XCTest
@testable import AppIOS

/// The screen registry (ios/App/AppNav.swift) and how the kernel shell reads
/// it (Android: AppNavTest.kt).
final class AppNavTests: XCTestCase {
  private let screens = [
    AppScreen(id: "/runs", title: "Runs", systemImage: "figure.run", hotkey: "r") { Text("Runs") },
    AppScreen(id: "/club", title: "Club") { Text("Club") },
  ]

  func testTheAppsScreensComeFirstAndSettingsLast() {
    let sections = KernelShellView.sections(screens)
    XCTAssertEqual(sections.map(\.id), ["workspace", "account"])
    XCTAssertEqual(sections[0].items.map(\.id), ["/runs", "/club"])
    XCTAssertEqual(sections[0].items[0].label, "Runs")
    XCTAssertEqual(sections[0].items[0].systemImage, "figure.run")
    XCTAssertEqual(sections[0].items[0].hotkey, "r")
    XCTAssertEqual(sections[0].items[1].systemImage, "star")
    XCTAssertEqual(sections[1].items.map(\.id), [KernelShellView.settingsId])
  }

  func testAnUnknownIdShowsTheFirstScreen() {
    XCTAssertEqual(KernelShellView.screen(for: "/club", in: screens)?.id, "/club")
    XCTAssertEqual(KernelShellView.screen(for: "/gone", in: screens)?.id, "/runs")
    XCTAssertNil(KernelShellView.screen(for: "/runs", in: []))
  }

  func testTheRegistryIdsAreUniqueAndNotSettings() {
    let ids = AppNav.screens.map(\.id)
    XCTAssertEqual(Set(ids).count, ids.count, "two AppNav entries share an id")
    XCTAssertFalse(ids.contains(KernelShellView.settingsId), "/settings is the kernel's account settings")
  }
}
