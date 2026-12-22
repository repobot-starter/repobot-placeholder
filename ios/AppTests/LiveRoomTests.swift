import XCTest
@testable import AppIOS

/// `live.room` (docs/live.md "Rooms"): the golden frames the server encoded,
/// one ticket shared with live.query, zero GETs while live, inputs coalesced
/// to 2 x hz, acks, the 2 s gap, polling only while refused, and the end of
/// a match.
final class LiveRoomTests: XCTestCase {
  private struct Move: Encodable { let dx: Int }

  private static let fixture: [String: Any] = {
    let url = Bundle(for: LiveRoomTests.self).url(forResource: "room-frames", withExtension: "json")!
    return try! JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
  }()

  private static var schemaData: Data { try! JSONSerialization.data(withJSONObject: fixture["schema"]!) }
  private static var schema: RoomSchema { try! JSONDecoder().decode(RoomSchema.self, from: schemaData) }
  private static func frame(_ index: Int) -> String {
    ((fixture["frames"] as! [[String: Any]])[index]["base64"] as! String)
  }

  private final class Fakes: @unchecked Sendable {
    let lock = NSLock()
    var gets: [String] = []
    var posts: [(String, Data)] = []
    var tickets: [[LiveFollowRequest]] = []
    var ticketURL: URL? = URL(string: "https://relay.test/subscribe?ticket=t")
    var you: Int?
    var helloFrame: String?
    var helloError: Error?
    var lines: AsyncThrowingStream<String, Error>.Continuation?

    func hello() -> Data {
      lock.withLock {
        var object: [String: Any] = ["status": "live", "hz": 10, "secondsLeft": 60, "schema": LiveRoomTests.fixture["schema"]!]
        if let you { object["you"] = you }
        if let helloFrame { object["frame"] = helloFrame }
        return try! JSONSerialization.data(withJSONObject: object)
      }
    }

    func send(_ event: String, _ data: String = "{}") {
      lines?.yield("event: \(event)")
      lines?.yield("data: \(data)")
      lines?.yield("")
    }

    func frame(_ base64: String) { send("message", #"{"topic":"room:arena:m1","data":"\#(base64)"}"#) }
    var inputs: [(String, Data)] { lock.withLock { posts.filter { $0.0.hasSuffix("/input") } } }
    var hellos: Int { lock.withLock { posts.filter { $0.0.hasSuffix("/hello") }.count } }
    var getCount: Int { lock.withLock { gets.count } }
  }

  /// Every wait shrinks 100-fold (a 2 s gap is 20 ms; a 100 ms tick 1 ms), so the rates below are in scaled time.
  private func makeLive(_ fakes: Fakes) -> LiveQueries {
    LiveQueries(
      get: { path in
        fakes.lock.withLock { fakes.gets.append(path) }
        return path.hasPrefix("/api/rides") ? Data("[]".utf8) : fakes.hello()
      },
      ticket: { follows in
        fakes.lock.withLock { fakes.tickets.append(follows) }
        let url = fakes.ticketURL.map { #"{"url":"\#($0.absoluteString)"}"# } ?? "null"
        return try JSONDecoder().decode(LiveTicketAnswer.self, from: Data(#"{"ticket":\#(url),"refused":[]}"#.utf8))
      },
      open: { _ in
        let (lines, continuation) = AsyncThrowingStream<String, Error>.makeStream()
        fakes.lines = continuation
        return LiveConnection(status: 200, retryAfter: nil, lines: lines)
      },
      post: { path, body in
        fakes.lock.withLock { fakes.posts.append((path, body)) }
        if path.hasSuffix("/hello") {
          if let error = fakes.lock.withLock({ fakes.helloError }) { throw error }
          return fakes.hello()
        }
        return Data()
      },
      sleep: { seconds in try await Task.sleep(nanoseconds: UInt64(seconds * 10_000_000)) },
      random: { 0.5 }
    )
  }

  private func eventually(_ condition: @escaping () async -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
    for _ in 0..<1000 {
      if await condition() { return }
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
    XCTFail("timed out", file: file, line: line)
  }

  private final class Seen: @unchecked Sendable {
    let lock = NSLock()
    var snapshots: [LiveRoomSnapshot] = []
    var error: Error?
    var last: LiveRoomSnapshot? { lock.withLock { snapshots.last } }
    var count: Int { lock.withLock { snapshots.count } }
  }

  private func collect(_ live: LiveQueries) -> (Seen, Task<Void, Never>) {
    let seen = Seen()
    let task = Task {
      do {
        for try await snapshot in live.room("arena", "m1").snapshots() { seen.lock.withLock { seen.snapshots.append(snapshot) } }
      } catch {
        seen.lock.withLock { seen.error = error }
      }
    }
    return (seen, task)
  }

  func testDecodesTheGoldenFramesTheServerEncoded() throws {
    for entry in Self.fixture["frames"] as! [[String: Any]] {
      let expected = entry["decoded"] as! [String: Any]
      let decoded = try RoomFrames.decode(Self.schema, base64: entry["base64"] as! String)
      XCTAssertEqual(decoded.tick, expected["tick"] as? Int)
      XCTAssertEqual(decoded.flags, expected["flags"] as? Int)
      let players = expected["players"] as! [[String: Any]]
      XCTAssertEqual(decoded.players.count, players.count)
      for (index, player) in players.enumerated() {
        for (name, value) in player {
          XCTAssertEqual(decoded.players[index][name]?.number ?? .nan, (value as! NSNumber).doubleValue, accuracy: 1e-9, name)
        }
      }
      for (index, meta) in (expected["meta"] as! [[String: Any]]).enumerated() {
        XCTAssertEqual(decoded.meta[index]["name"]?.text, meta["name"] as? String)
      }
      XCTAssertEqual(decoded.events.count, (expected["events"] as! [Any]).count)
    }
  }

  func testSharesTheTicketDecodesEveryFrameAndNeverGetsWhileLive() async {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let (seen, task) = collect(live)
    let rides = Task { for try await _ in live.query([String].self, "/api/rides", on: "rides") {} }
    await eventually { fakes.lines != nil && fakes.tickets.last?.count == 2 }
    XCTAssertEqual(fakes.tickets.last?.first, LiveFollowRequest(room: "arena", id: "m1"))
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    let gets = fakes.getCount
    for _ in 0..<50 { fakes.frame(Self.frame(0)) }
    await eventually { await live.stats().frames == 50 }
    XCTAssertEqual(fakes.lock.withLock { fakes.gets.dropFirst(gets).filter { $0.hasPrefix("/api/_rooms") }.count }, 0)
    // The same tick twice is shown once; meta is merged per slot.
    XCTAssertEqual(seen.count, 1)
    XCTAssertEqual(seen.last?.players[1].text("name"), "Zoë the")
    XCTAssertEqual(seen.last?.players[1].ackSeq, 65535)
    task.cancel()
    rides.cancel()
  }

  func testSendsOnlyTheLatestInputAndListsTheUnacked() async {
    let fakes = Fakes()
    fakes.you = 0
    let live = makeLive(fakes)
    let (seen, task) = collect(live)
    await eventually { fakes.lines != nil }
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    let room = live.room("arena", "m1")
    // 100 inputs in a burst: the latest one goes out, then at most one per 0.5 ms of scaled time.
    for index in 0..<100 { room.send(Move(dx: index)) }
    await eventually { fakes.inputs.count >= 1 }
    try? await Task.sleep(nanoseconds: 50_000_000)
    XCTAssertLessThan(fakes.inputs.count, 100)
    let last = String(decoding: fakes.inputs.last!.1, as: UTF8.self)
    XCTAssertTrue(last.contains(#""dx":99"#), last)
    for index in 0..<10 {
      room.send(Move(dx: index))
      try? await Task.sleep(nanoseconds: 3_000_000)
    }
    await eventually { fakes.inputs.count >= 8 }
    fakes.frame(Self.frame(0)) // acks seq 7 for slot 0
    await eventually { seen.last?.you != nil }
    XCTAssertEqual(seen.last?.you?.slot, 0)
    XCTAssertTrue(seen.last!.unacked.allSatisfy { $0.seq > 7 })
    task.cancel()
  }

  func testInputsCarryASessionPerFollowSoAReSubscribeCountsFromOneAgain() async {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let (_, first) = collect(live)
    await eventually { fakes.hellos >= 1 }
    let room = live.room("arena", "m1")
    room.send(Move(dx: 1))
    await eventually { fakes.inputs.count == 1 }
    try? await Task.sleep(nanoseconds: 20_000_000)
    room.send(Move(dx: 2))
    await eventually { fakes.inputs.count == 2 }
    first.cancel()
    try? await Task.sleep(nanoseconds: 50_000_000)
    let (_, second) = collect(live)
    await eventually { fakes.hellos >= 2 }
    room.send(Move(dx: 3))
    await eventually { fakes.inputs.count == 3 }
    let bodies = fakes.inputs.map { try! JSONSerialization.jsonObject(with: $0.1) as! [String: Any] }
    XCTAssertEqual(bodies.map { $0["seq"] as? Int }, [1, 2, 1])
    let sessions = bodies.map { $0["session"] as? String ?? "" }
    XCTAssertEqual(sessions[0].count, 16)
    XCTAssertEqual(sessions[0], sessions[1])
    XCTAssertNotEqual(sessions[2], sessions[0])
    second.cancel()
  }

  func testSaysHelloAgainAfterAGapAndPollsOnlyWhileRefused() async {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let (_, task) = collect(live)
    await eventually { fakes.lines != nil }
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    let gets = fakes.getCount
    let hellos = fakes.hellos
    fakes.frame(Self.frame(0))
    await eventually { fakes.hellos > hellos } // the gap (2 s, 20 ms scaled) says hello again
    XCTAssertEqual(fakes.getCount, gets)
    task.cancel()

    let refused = Fakes()
    refused.ticketURL = nil
    refused.helloFrame = Self.frame(1)
    let off = makeLive(refused)
    let (_, offTask) = collect(off)
    await eventually { await off.stats().mode == .polling }
    await eventually { refused.getCount >= 5 }
    XCTAssertTrue(refused.lock.withLock { refused.gets.allSatisfy { $0 == "/api/_rooms/arena/m1" } })
    offTask.cancel()
  }

  func testStopsAtTheEndOfTheMatchAndHandsARefusalToTheReader() async {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let (seen, task) = collect(live)
    await eventually { fakes.lines != nil }
    fakes.send("ready")
    fakes.frame(Self.frame(1))
    await eventually { seen.last?.status == .ending }
    fakes.frame(Self.frame(2))
    await eventually { seen.last?.status == .ended }
    XCTAssertEqual(seen.last?.positionsOnly, true)
    let posts = fakes.lock.withLock { fakes.posts.count }
    try? await Task.sleep(nanoseconds: 100_000_000)
    XCTAssertEqual(fakes.lock.withLock { fakes.posts.count }, posts)
    task.cancel()

    let refused = Fakes()
    refused.helloError = ApiError.auth(status: 403)
    let off = makeLive(refused)
    let (refusedSeen, refusedTask) = collect(off)
    await eventually { refusedSeen.lock.withLock { refusedSeen.error != nil } }
    await eventually { await off.stats().mode == .idle }
    refusedTask.cancel()
  }
}
