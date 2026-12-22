import Foundation

/// The app's one way to send an HTTP request: the timeouts, the single
/// retry and the transport error mapping live here and nowhere else.
/// `ApiClient` (the project's own /api), the auth clients and GraphQL all
/// call `send`.
///
/// - A call has a 60 s budget; each attempt waits for what is left of it,
///   so a slow first connection or a cold backend is waited out.
/// - It is retried once, after 0.5 to 1.5 s, when it was never sent (no
///   network, DNS, refused, TLS, or a connect that never finished), or when
///   it is idempotent and the connection dropped after sending. An answer,
///   including a 5xx, is never retried.
/// - A failure that is not an answer becomes `ApiError.offline` (nothing
///   was sent) or `ApiError.timeout` (it may have arrived). A cancelled call
///   (the task, or `URLError.cancelled`) throws `CancellationError`: never
///   retried, and `ApiError.message(for:)` shows nothing for it.
struct HttpTransport: @unchecked Sendable {
  static let shared = HttpTransport()

  /// The shipped defaults (tests assert them).
  static let defaultBudget: TimeInterval = 60
  static let defaultRetryDelay: ClosedRange<TimeInterval> = 0.5...1.5

  static let defaultSession: URLSession = {
    let configuration = URLSessionConfiguration.default
    configuration.timeoutIntervalForRequest = defaultBudget
    configuration.timeoutIntervalForResource = defaultBudget
    return URLSession(configuration: configuration)
  }()

  let session: URLSession
  let budget: TimeInterval
  let retryDelay: ClosedRange<TimeInterval>

  init(
    session: URLSession = HttpTransport.defaultSession,
    budget: TimeInterval = HttpTransport.defaultBudget,
    retryDelay: ClosedRange<TimeInterval> = HttpTransport.defaultRetryDelay
  ) {
    self.session = session
    self.budget = budget
    self.retryDelay = retryDelay
  }

  /// Sends `request` and returns any HTTP answer, 2xx or not; the caller
  /// reads the status. `idempotent`: a resend cannot do the work twice
  /// (GET, PUT, DELETE, or a call carrying an Idempotency-Key).
  func send(_ request: URLRequest, idempotent: Bool) async throws -> (Data, HTTPURLResponse) {
    let deadline = Date().addingTimeInterval(budget)
    var retried = false
    while true {
      var attempt = request
      attempt.timeoutInterval = max(deadline.timeIntervalSinceNow, 0.001)
      let probe = SendProbe()
      do {
        let (data, response) = try await session.data(for: attempt, delegate: probe)
        guard let http = response as? HTTPURLResponse else {
          throw ApiError.server(status: 0, safeToRetry: idempotent)
        }
        return (data, http)
      } catch let error as URLError {
        if error.code == .cancelled {
          throw CancellationError()
        }
        let sent = !Self.neverSent(error, metrics: probe.metrics)
        let delay = TimeInterval.random(in: retryDelay)
        if !retried, !sent || idempotent, deadline.timeIntervalSinceNow > delay + 1 {
          retried = true
          try await Task.sleep(for: .seconds(delay))
          continue
        }
        throw sent ? ApiError.timeout(safeToRetry: idempotent) : ApiError.offline
      }
    }
  }

  /// A long-lived stream (server-sent events): the answer's head and its
  /// bytes as they arrive. No budget or retry: the caller reconnects. A
  /// failure to connect is `ApiError.offline`; a stream that goes quiet for
  /// 60 s (the relay heartbeats every 15 s) ends with a timeout.
  func stream(_ request: URLRequest) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    do {
      let (bytes, response) = try await Self.streamSession.bytes(for: request)
      guard let http = response as? HTTPURLResponse else {
        throw ApiError.server(status: 0, safeToRetry: true)
      }
      return (bytes, http)
    } catch let error as URLError {
      if error.code == .cancelled {
        throw CancellationError()
      }
      throw Self.notSentCodes.contains(error.code) ? ApiError.offline : ApiError.timeout(safeToRetry: true)
    }
  }

  static let streamSession: URLSession = {
    let configuration = URLSessionConfiguration.default
    configuration.timeoutIntervalForRequest = 60
    configuration.timeoutIntervalForResource = 60 * 60
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: configuration)
  }()

  /// Failures that happen before a byte of the request leaves the device.
  static let notSentCodes: Set<URLError.Code> = [
    .notConnectedToInternet, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .secureConnectionFailed,
  ]

  /// Not sent: a not-sent code, or (for a `.timedOut` connect, say) task
  /// metrics showing no transaction ever started its request. Without
  /// metrics, anything else counts as sent: unknown is never "safe".
  static func neverSent(_ error: URLError, metrics: URLSessionTaskMetrics?) -> Bool {
    if notSentCodes.contains(error.code) {
      return true
    }
    guard let metrics else {
      return false
    }
    return metrics.transactionMetrics.allSatisfy { $0.requestStartDate == nil }
  }
}

/// Collects one task's metrics: they say whether its request ever started.
private final class SendProbe: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var collected: URLSessionTaskMetrics?

  var metrics: URLSessionTaskMetrics? {
    lock.withLock { collected }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
    lock.withLock { collected = metrics }
  }
}
