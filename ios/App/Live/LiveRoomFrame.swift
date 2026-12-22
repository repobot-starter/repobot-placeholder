import Foundation

/// A live room's packed frame (docs/live.md "Rooms"), the twin of web/core's
/// Live/LiveRoomFrame.ts and the server's encoder. The schema comes from the
/// room's `hello`, so the decoder is generic:
///
///     header   8 B   flags u8, tick u24, tenths of a second left u16, generation u8, players u8
///     players  n x   slot u8, ackSeq u16, then the schema's `player` fields
///     meta     1 B   count, then per entry: slot u8 and the `meta` fields
///     events   1 B   count, then per event the `event` fields
struct RoomSchemaField: Codable, Equatable, Sendable {
  let name: String
  let type: String
  let scale: Double?
  let max: Int?
}

struct RoomSchema: Codable, Equatable, Sendable {
  let player: [RoomSchemaField]
  let meta: [RoomSchemaField]
  let event: [RoomSchemaField]
}

/// One decoded value: numbers (divided by their scale), text or a flag.
enum RoomValue: Equatable, Sendable {
  case number(Double)
  case text(String)
  case flag(Bool)

  var number: Double? { if case let .number(value) = self { value } else { nil } }
  var text: String? { if case let .text(value) = self { value } else { nil } }
}

struct RoomFrame: Sendable {
  let flags: Int
  let tick: Int
  let secondsLeft: Double
  let generation: Int
  let players: [[String: RoomValue]]
  let meta: [[String: RoomValue]]
  let events: [[String: RoomValue]]
}

enum RoomFrames {
  static let flagEnding = 1
  static let flagEnded = 2
  static let flagPositionsOnly = 4

  struct Truncated: Error {}

  static func decode(_ schema: RoomSchema, base64: String) throws -> RoomFrame {
    guard let data = Data(base64Encoded: base64) else { throw Truncated() }
    return try decode(schema, bytes: [UInt8](data))
  }

  /// Decodes one frame; throws on a truncated frame.
  static func decode(_ schema: RoomSchema, bytes: [UInt8]) throws -> RoomFrame {
    var at = 0
    func u8() throws -> Int {
      guard at < bytes.count else { throw Truncated() }
      defer { at += 1 }
      return Int(bytes[at])
    }
    func u16() throws -> Int { try (u8() << 8) | u8() }
    func read(_ field: RoomSchemaField) throws -> RoomValue {
      let scale = field.scale ?? 1
      switch field.type {
      case "bool": return .flag(try u8() == 1)
      case "text":
        let length = try u8()
        guard at + length <= bytes.count else { throw Truncated() }
        defer { at += length }
        return .text(String(decoding: bytes[at..<at + length], as: UTF8.self))
      case "u8": return .number(Double(try u8()) / scale)
      case "i8": return .number(Double(Int8(bitPattern: UInt8(try u8()))) / scale)
      case "u16": return .number(Double(try u16()) / scale)
      case "i16": return .number(Double(Int16(bitPattern: UInt16(try u16()))) / scale)
      case "u32":
        let high = try u16()
        let low = try u16()
        return .number(Double(UInt32(high) << 16 | UInt32(low)) / scale)
      default: throw Truncated()
      }
    }
    let flags = try u8()
    let tick = try (u8() << 16) | u16()
    let secondsLeft = Double(try u16()) / 10
    let generation = try u8()
    var players: [[String: RoomValue]] = []
    for _ in 0..<(try u8()) {
      var entry: [String: RoomValue] = ["slot": .number(Double(try u8())), "ackSeq": .number(Double(try u16()))]
      for field in schema.player { entry[field.name] = try read(field) }
      players.append(entry)
    }
    var meta: [[String: RoomValue]] = []
    for _ in 0..<(try u8()) {
      var entry: [String: RoomValue] = ["slot": .number(Double(try u8()))]
      for field in schema.meta { entry[field.name] = try read(field) }
      meta.append(entry)
    }
    var events: [[String: RoomValue]] = []
    for _ in 0..<(try u8()) {
      var entry: [String: RoomValue] = [:]
      for field in schema.event { entry[field.name] = try read(field) }
      events.append(entry)
    }
    return RoomFrame(
      flags: flags, tick: tick, secondsLeft: secondsLeft, generation: generation,
      players: players, meta: meta, events: events)
  }

  /// Whether an input's seq is acknowledged by a frame's 16-bit ackSeq.
  static func isAcked(_ seq: Int, by ackSeq: Int) -> Bool {
    ((ackSeq - (seq & 0xffff)) & 0xffff) < 0x8000
  }
}

enum LiveRoomStatus: String, Sendable {
  case live, ending, ended, lost
}

/// One player in a snapshot: the declared fields and its latest meta (names, scores).
struct LiveRoomPlayer: Sendable {
  let slot: Int
  let ackSeq: Int
  let fields: [String: RoomValue]

  subscript(_ name: String) -> RoomValue? { fields[name] }
  func number(_ name: String) -> Double { fields[name]?.number ?? 0 }
  func text(_ name: String) -> String { fields[name]?.text ?? "" }
}

/// One tick of a room, decoded.
struct LiveRoomSnapshot: Sendable {
  let status: LiveRoomStatus
  let tick: Int
  let secondsLeft: Double
  /// Changes when another server process owns the room.
  let generation: Int
  /// The frame was over the room's cap: positions only (no meta, no events).
  let positionsOnly: Bool
  let players: [LiveRoomPlayer]
  let events: [[String: RoomValue]]
  /// This user's player, once they have sent input.
  let you: LiveRoomPlayer?
  /// This user's inputs (seq, JSON) the server has not applied yet: replay them over `you`.
  let unacked: [(seq: Int, input: Data)]
}

/// The room's `hello` answer (and the fallback poll's).
struct LiveRoomHello: Decodable, Sendable {
  let status: String
  let hz: Int
  let schema: RoomSchema?
  let you: Int?
  let frame: String?
}

/// One live room: `snapshots()` every tick, `send` the latest input.
///
///     let arena = live.room("arena", matchId)
///     for try await snapshot in arena.snapshots() { self.snapshot = snapshot }
///     arena.send(Move(dx: dx, dz: dz, shoot: shoot))   // latest only, at most 2 x hz a second
struct LiveRoomHandle: Sendable {
  let client: LiveQueries
  let name: String
  let id: String

  func snapshots() -> AsyncThrowingStream<LiveRoomSnapshot, Error> { client.roomSnapshots(name, id) }

  /// Sends this input (only the latest is kept, at most 2 x hz a second; never retried).
  func send(_ input: some Encodable) {
    guard let data = try? JSONEncoder().encode(input) else { return }
    Task { await client.roomSend(name, id, data) }
  }
}
