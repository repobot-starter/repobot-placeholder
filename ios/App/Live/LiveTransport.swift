import Foundation

/// An opened (or refused) relay stream.
struct LiveConnection: Sendable {
  /// The HTTP status: 200 for a stream; 401 (ticket expired, revoked or
  /// spent: fetch a new one), 429 (wait `retryAfter`) and others are refusals.
  let status: Int
  /// Seconds from `Retry-After`, when the relay sent one.
  let retryAfter: TimeInterval?
  /// The stream's lines without terminators (empty lines included); finishes
  /// when the stream closes.
  let lines: AsyncThrowingStream<String, Error>
}

protocol LiveTransport: Sendable {
  func open(_ url: URL) async throws -> LiveConnection
}

/// Opens the relay's SSE stream with `URLSession.bytes` (no dependency). No
/// `Origin` header is sent: native tickets open only requests without one.
struct URLSessionLiveTransport: LiveTransport {
  let session: URLSession

  init(session: URLSession = URLSessionLiveTransport.makeSession()) {
    self.session = session
  }

  static func makeSession() -> URLSession {
    let configuration = URLSessionConfiguration.default
    // The relay sends a heartbeat every 15 s on a quiet stream; one silent for 60 s is dead.
    configuration.timeoutIntervalForRequest = 60
    configuration.timeoutIntervalForResource = 60 * 60
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: configuration)
  }

  func open(_ url: URL) async throws -> LiveConnection {
    var request = URLRequest(url: url)
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    let (bytes, response) = try await session.bytes(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw URLError(.badServerResponse)
    }
    let retryAfter = http.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
    guard http.statusCode == 200 else {
      bytes.task.cancel()
      return LiveConnection(
        status: http.statusCode,
        retryAfter: retryAfter,
        lines: AsyncThrowingStream { $0.finish() }
      )
    }
    let lines = AsyncThrowingStream<String, Error> { continuation in
      let reader = Task {
        var splitter = LiveLineSplitter()
        do {
          for try await byte in bytes {
            if let line = try splitter.push(byte) {
              continuation.yield(line)
            }
          }
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        reader.cancel()
        bytes.task.cancel()
      }
    }
    return LiveConnection(status: 200, retryAfter: retryAfter, lines: lines)
  }
}
