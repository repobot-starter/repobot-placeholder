import XCTest
@testable import AppIOS

final class DevConfigTests: XCTestCase {
  func testLocalOverridesReplaceEmptyBaseValuesOnly() {
    let merged = ConfigLoader.applyLocalOverrides(
      to: ["GRAPHQL_URL": "", "AUTH_MODE": "builtin"],
      local: ["GRAPHQL_URL": "https://dev.example/graphql__request__api", "AUTH_MODE": ""]
    )
    XCTAssertEqual(merged["GRAPHQL_URL"] as? String, "https://dev.example/graphql__request__api")
    XCTAssertEqual(merged["AUTH_MODE"] as? String, "builtin")
  }

  func testAppNameFallsBackToTheProjectDisplayName() throws {
    let config = try ConfigLoader.parse(flavor: .dev, dictionary: [
      "GRAPHQL_URL": "https://example.com/p__graphql__request__api",
      "AUTH_MODE": "builtin",
      "AUTH_REDIRECT_URL": "baseapp-dev://auth/callback",
    ])
    XCTAssertEqual(config.appName, ConfigLoader.fallbackAppName)
    XCTAssertFalse(config.appName.isEmpty)
  }

  func testInjectedSessionIsStoredForDevOnly() {
    let suite = "DevConfigTests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let storage = UserDefaultsSessionStorage(defaults: defaults)
    defaults.set(#"{"accessToken":"tok","expiresIn":3600,"email":"a@example.com"}"#, forKey: DevSessionInjector.argumentKey)

    XCTAssertFalse(DevSessionInjector.injectIfRequested(flavor: .prod, defaults: defaults, storage: storage))
    XCTAssertNil(storage.loadSession())

    XCTAssertTrue(DevSessionInjector.injectIfRequested(flavor: .dev, defaults: defaults, storage: storage))
    XCTAssertEqual(storage.loadSession()?.accessToken, "tok")
    XCTAssertEqual(storage.loadSession()?.email, "a@example.com")
    XCTAssertNotNil(storage.loadSession()?.expiresAt)
  }

  func testInjectedSessionIsReadFromLaunchArguments() {
    let suite = "DevConfigTests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let storage = UserDefaultsSessionStorage(defaults: defaults)
    let arguments = ["BaseApp", "-SpaceboyTestSession", #"{"accessToken":"argtok","expiresIn":3600}"#]

    XCTAssertTrue(
      DevSessionInjector.injectIfRequested(flavor: .dev, arguments: arguments, defaults: defaults, storage: storage)
    )
    XCTAssertEqual(storage.loadSession()?.accessToken, "argtok")
    XCTAssertNil(DevSessionInjector.argumentValue(in: ["BaseApp", "-SpaceboyTestSession"]))
  }
}
