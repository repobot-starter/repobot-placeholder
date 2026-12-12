import Foundation

#if DEBUG
/// Development only: signs a simulator build in without the sign-in screen and
/// without the "Open in app?" deep-link dialog. `npm run ios:signin` mints a
/// development session and launches the app with
///
///   -SpaceboyTestSession '{"accessToken": "...", "email": "...", "expiresIn": 3600}'
///
/// read straight from the process arguments (UserDefaults' argument domain
/// drops a JSON value: it is not a valid property list, so `string(forKey:)`
/// returns nil on both the simulator and the Mac). The session goes into the same
/// storage the sign-in screen writes to. Compiled out of every non-DEBUG
/// build (so TestFlight and App Store builds never contain it) and ignored
/// for any flavor but `dev`.
enum DevSessionInjector {
  static let argumentKey = "SpaceboyTestSession"

  private struct Payload: Decodable {
    let accessToken: String
    let refreshToken: String?
    let expiresIn: TimeInterval?
    let email: String?
  }

  /// Returns true when a session was injected.
  @discardableResult
  static func injectIfRequested(
    flavor: AppFlavor,
    arguments: [String] = ProcessInfo.processInfo.arguments,
    defaults: UserDefaults = .standard,
    storage: SessionStorage = UserDefaultsSessionStorage(),
    now: Date = Date()
  ) -> Bool {
    guard
      flavor == .dev,
      let raw = argumentValue(in: arguments) ?? defaults.string(forKey: argumentKey),
      let session = session(from: raw, now: now)
    else {
      return false
    }
    storage.persistSession(session)
    return true
  }

  /// The value after `-SpaceboyTestSession` in the launch arguments.
  static func argumentValue(in arguments: [String]) -> String? {
    guard let index = arguments.firstIndex(of: "-" + argumentKey), index + 1 < arguments.count else {
      return nil
    }
    return arguments[index + 1]
  }

  static func session(from json: String, now: Date = Date()) -> AuthSession? {
    guard
      let data = json.data(using: .utf8),
      let payload = try? JSONDecoder().decode(Payload.self, from: data),
      !payload.accessToken.isEmpty
    else {
      return nil
    }
    return AuthSession(
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      expiresAt: payload.expiresIn.map { now.addingTimeInterval($0) },
      email: payload.email
    )
  }
}
#endif
