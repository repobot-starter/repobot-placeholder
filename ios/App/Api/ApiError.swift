import Foundation

/// Every way an `api` call fails, split by what is safe to do next. Show
/// `ApiError.message(for: error)` (nil when the call was cancelled); offer a
/// retry when `safeToRetry`.
enum ApiError: Error, Equatable, LocalizedError {
  /// Not sent: no network, DNS, refused, TLS, or a connect that never finished.
  case offline
  /// The budget ran out, or the connection dropped after sending: it may
  /// have arrived. Safe to retry only when the call was idempotent.
  case timeout(safeToRetry: Bool)
  /// A 5xx, or a body that does not decode. Same rule as `timeout`.
  case server(status: Int, safeToRetry: Bool)
  /// 401 after a refresh, 403, or signed out: sign in.
  case auth(status: Int)
  /// Any other 4xx, with the endpoint's `{ error }` text: fix the input.
  case validation(status: Int, message: String)

  var safeToRetry: Bool {
    switch self {
    case .offline: true
    case let .timeout(safe), let .server(_, safe): safe
    case .auth, .validation: false
    }
  }

  var userMessage: String {
    switch self {
    case .offline:
      "Couldn't reach the server. Nothing was sent; try again."
    case .timeout, .server:
      safeToRetry
        ? "We couldn't confirm this went through. It is safe to try again."
        : "We couldn't confirm this went through. Check before trying again."
    case .auth:
      "Your session has ended. Sign in again."
    case let .validation(status, message):
      message.isEmpty ? "The request was not accepted (\(status))." : message
    }
  }

  var errorDescription: String? { userMessage }

  /// The one way to turn a caught error into text on screen:
  /// `} catch { banner = ApiError.message(for: error) }`.
  ///
  /// nil for a cancelled call (`CancellationError`, `URLError.cancelled`,
  /// also as an underlying error): SwiftUI cancels a view's `.task` when the
  /// view goes away, and that is not a failure. The offline text only for a
  /// real connectivity error; `fallback` for any other transport failure.
  /// Anything else shows its own description (as Kotlin shows `message`), or
  /// `fallback` when it has none: a Swift error that is not `LocalizedError`.
  static func message(for error: Error, fallback: String = genericMessage) -> String? {
    if isCancellation(error) {
      return nil
    }
    if let api = error as? ApiError {
      return api.userMessage
    }
    if let url = error as? URLError {
      if connectivityCodes.contains(url.code) {
        return ApiError.offline.userMessage
      }
      return url.code == .timedOut ? ApiError.timeout(safeToRetry: false).userMessage : fallback
    }
    if let text = (error as? LocalizedError)?.errorDescription, !text.isEmpty {
      return text
    }
    let ns = error as NSError
    // A Swift error bridges with an empty userInfo and its type name as the domain:
    // its description would read "The operation couldn't be completed. (App.X error 1.)".
    let ownDescription = !ns.userInfo.isEmpty || ns.domain.hasPrefix("NS") || ns.domain.hasPrefix("kCF")
    let text = ns.localizedDescription
    return ownDescription && !text.isEmpty ? text : fallback
  }

  /// A cancelled call, here or in its underlying errors: the caller went away,
  /// so there is nothing to show. An `ApiError` never is.
  static func isCancellation(_ error: Error) -> Bool {
    var current: Error? = error
    for _ in 0..<8 {
      guard let error = current, !(error is ApiError) else { return false }
      if error is CancellationError || (error as? URLError)?.code == .cancelled {
        return true
      }
      let ns = error as NSError
      if ns.domain == NSURLErrorDomain, ns.code == NSURLErrorCancelled {
        return true
      }
      current = ns.userInfo[NSUnderlyingErrorKey] as? Error
    }
    return false
  }

  static let genericMessage = "Something went wrong. Try again."

  /// The device could not reach any server: the only errors that read "offline".
  static let connectivityCodes: Set<URLError.Code> = HttpTransport.notSentCodes.union([
    .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff, .callIsActive,
  ])

  /// The error for a non-2xx answer, or nil for a 2xx.
  static func from(status: Int, body: Data, idempotent: Bool) -> ApiError? {
    switch status {
    case 200..<300: nil
    case 401, 403: .auth(status: status)
    case 400..<500: .validation(status: status, message: errorText(body))
    default: .server(status: status, safeToRetry: idempotent)
    }
  }

  /// `{ "error": "text" }` or `{ "error": { "message": "text" } }`.
  private static func errorText(_ body: Data) -> String {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      return ""
    }
    let error = object["error"]
    let text = (error as? String) ?? ((error as? [String: Any])?["message"] as? String) ?? ""
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
