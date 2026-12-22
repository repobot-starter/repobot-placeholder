import Foundation
import Network

/// A real HTTP/1.1 server on 127.0.0.1 for network-fault tests: each
/// connection takes the next scripted reply (answer after a delay, or close
/// once the request is read). URLProtocol stubs cannot refuse a connection,
/// hold an accepted one, or drop one after the request went out; this can.
final class TestHTTPServer: @unchecked Sendable {
  enum Reply {
    case respond(status: Int, body: String, delay: TimeInterval = 0)
    /// Reads the whole request, then closes without answering.
    case dropAfterRequest
  }

  struct ReceivedRequest {
    let method: String
    let path: String
    let headers: [String: String]
    let body: String
  }

  private let queue = DispatchQueue(label: "TestHTTPServer")
  private let lock = NSLock()
  private var listener: NWListener?
  private var replies: [Reply] = []
  private var received: [ReceivedRequest] = []

  init(replies: [Reply] = []) {
    self.replies = replies
  }

  var requests: [ReceivedRequest] {
    lock.withLock { received }
  }

  func enqueue(_ reply: Reply) {
    lock.withLock { replies.append(reply) }
  }

  /// Starts on `port` (0: any free port) and returns the bound port.
  @discardableResult
  func start(port: UInt16 = 0) throws -> UInt16 {
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
    let listener = try NWListener(using: parameters)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { state in
      if case .ready = state { ready.signal() }
      if case .failed = state { ready.signal() }
    }
    listener.newConnectionHandler = { [weak self] connection in
      self?.serve(connection)
    }
    listener.start(queue: queue)
    _ = ready.wait(timeout: .now() + 5)
    self.listener = listener
    guard let bound = listener.port?.rawValue, bound != 0 else {
      throw URLError(.cannotConnectToHost)
    }
    return bound
  }

  func stop() {
    listener?.cancel()
    listener = nil
  }

  /// A port with nothing listening on it: connections to it are refused.
  static func closedPort() -> UInt16 {
    let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    defer { close(socket) }
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    address.sin_port = 0
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    withUnsafeMutablePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { generic in
        _ = bind(socket, generic, length)
        _ = getsockname(socket, generic, &length)
      }
    }
    return UInt16(bigEndian: address.sin_port)
  }

  // MARK: - Serving

  private func serve(_ connection: NWConnection) {
    connection.start(queue: queue)
    readRequest(connection, buffer: Data())
  }

  private func readRequest(_ connection: NWConnection, buffer: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      var buffer = buffer
      if let data { buffer.append(data) }
      if let request = Self.parse(buffer) {
        self.answer(connection, request: request)
      } else if isComplete || error != nil {
        connection.cancel()
      } else {
        self.readRequest(connection, buffer: buffer)
      }
    }
  }

  private func answer(_ connection: NWConnection, request: ReceivedRequest) {
    let reply: Reply = lock.withLock {
      received.append(request)
      return replies.isEmpty ? .respond(status: 404, body: "{}") : replies.removeFirst()
    }
    switch reply {
    case .dropAfterRequest:
      connection.cancel()
    case let .respond(status, body, delay):
      queue.asyncAfter(deadline: .now() + delay) {
        let bytes = Data(body.utf8)
        let head = "HTTP/1.1 \(status) X\r\nContent-Type: application/json\r\nContent-Length: \(bytes.count)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8) + bytes, completion: .contentProcessed { _ in
          connection.cancel()
        })
      }
    }
  }

  private static func parse(_ buffer: Data) -> ReceivedRequest? {
    guard let split = buffer.range(of: Data("\r\n\r\n".utf8)),
          let head = String(data: buffer[..<split.lowerBound], encoding: .utf8)
    else { return nil }
    var lines = head.components(separatedBy: "\r\n")
    let requestLine = lines.removeFirst().split(separator: " ")
    var headers: [String: String] = [:]
    for line in lines {
      guard let colon = line.firstIndex(of: ":") else { continue }
      headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }
    let length = Int(headers["content-length"] ?? "0") ?? 0
    let body = buffer[split.upperBound...]
    guard body.count >= length else { return nil }
    return ReceivedRequest(
      method: requestLine.count > 0 ? String(requestLine[0]) : "",
      path: requestLine.count > 1 ? String(requestLine[1]) : "",
      headers: headers,
      body: String(data: body.prefix(length), encoding: .utf8) ?? ""
    )
  }
}
