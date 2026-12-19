import Foundation

/// One server-sent event.
struct LiveSSEMessage: Equatable, Sendable {
  let event: String
  let data: String
}

/// A stream that broke the relay's format: a line, or one event's data, over
/// `LiveSSEParser.maxBytes`. The relay never sends that much (its data is at
/// most 16 KB), so the stream is dropped and reconnects with a new ticket
/// instead of growing memory without bound.
enum LiveStreamError: Error, Equatable {
  case tooLarge
}

/// The server-sent events line format (the subset the relay uses): `event:`,
/// `data:` (several lines join with "\n"), `retry:`, `:` comments (the
/// relay's `: hb` heartbeat); a blank line ends an event. Feed it one line at
/// a time, without the line terminator.
struct LiveSSEParser {
  /// The most one line, or one event's data, may hold (256 KB).
  static let maxBytes = 256 * 1024

  private var event = ""
  private var dataLines: [String] = []
  private var dataBytes = 0
  private var hasData = false
  /// The latest `retry:` hint in milliseconds.
  private(set) var retryMs: Int?

  mutating func feed(_ rawLine: String) throws -> LiveSSEMessage? {
    let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
    if line.isEmpty {
      defer { event = ""; dataLines = []; dataBytes = 0; hasData = false }
      guard hasData || !event.isEmpty else { return nil }
      return LiveSSEMessage(event: event.isEmpty ? "message" : event, data: dataLines.joined(separator: "\n"))
    }
    if line.hasPrefix(":") {
      return nil
    }
    let field: Substring
    var value: Substring
    if let colon = line.firstIndex(of: ":") {
      field = line[line.startIndex..<colon]
      value = line[line.index(after: colon)...]
      if value.hasPrefix(" ") {
        value = value.dropFirst()
      }
    } else {
      field = Substring(line)
      value = ""
    }
    switch field {
    case "event":
      event = String(value)
    case "data":
      dataBytes += value.utf8.count + 1
      if dataBytes > Self.maxBytes {
        throw LiveStreamError.tooLarge
      }
      dataLines.append(String(value))
      hasData = true
    case "retry":
      if let ms = Int(value), ms >= 0 {
        retryMs = ms
      }
    default:
      break
    }
    return nil
  }
}

/// Splits a byte stream into lines on "\n" (dropping a trailing "\r"),
/// keeping empty lines: they end events. (`AsyncBytes.lines` drops them.) A
/// line longer than `LiveSSEParser.maxBytes` throws `LiveStreamError.tooLarge`.
struct LiveLineSplitter {
  private var buffer: [UInt8] = []

  mutating func push(_ byte: UInt8) throws -> String? {
    if byte == UInt8(ascii: "\n") {
      if buffer.last == UInt8(ascii: "\r") {
        buffer.removeLast()
      }
      let line = String(decoding: buffer, as: UTF8.self)
      buffer.removeAll(keepingCapacity: true)
      return line
    }
    if buffer.count >= LiveSSEParser.maxBytes {
      buffer.removeAll()
      throw LiveStreamError.tooLarge
    }
    buffer.append(byte)
    return nil
  }
}
