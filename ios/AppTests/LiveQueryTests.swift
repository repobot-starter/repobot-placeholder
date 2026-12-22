import XCTest
@testable import AppIOS

/// `live.query` (App/Live/LiveQuery.swift) against a fake GET, ticket and stream.
final class LiveQueryTests: XCTestCase {
  private struct Ride: Decodable, Equatable, Sendable {
    let id: String
    let n: Int
  }

  private final class Fakes: @unchecked Sendable {
    let lock = NSLock()
    var gets: [String] = []
    var tickets: [[LiveFollowRequest]] = []
    var counter = 0
    var failing: [String: Error] = [:]
    var ticketURL: URL? = URL(string: "https://relay.test/subscribe?ticket=t")
    var lines: AsyncThrowingStream<String, Error>.Continuation?

    func get(_ path: String) throws -> Data {
      try lock.withLock {
        gets.append(path)
        if let error = failing[path] { throw error }
        counter += 1
        let id = path.split(separator: "/").last.map(String.init) ?? ""
        return Data(#"{"id":"\#(id)","n":\#(counter)}"#.utf8)
      }
    }

    func send(_ event: String, _ data: String = "{}") {
      lines?.yield("event: \(event)")
      lines?.yield("data: \(data)")
      lines?.yield("")
    }

    var getCount: Int { lock.withLock { gets.count } }
  }

  private func makeLive(_ fakes: Fakes, realTime: Bool = false) -> LiveQueries {
    LiveQueries(
      get: { try fakes.get($0) },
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
      // Every wait (polls, lists, backoff) shrinks to a few milliseconds.
      sleep: { seconds in try await Task.sleep(nanoseconds: UInt64(seconds * (realTime ? 1_000_000_000 : 10_000_000))) },
      random: { 0.5 }
    )
  }

  private func eventually(_ condition: @escaping () async -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
    for _ in 0..<200 {
      if await condition() { return }
      try? await Task.sleep(nanoseconds: 10_000_000)
    }
    XCTFail("timed out", file: file, line: line)
  }

  func testFollowsRowsInOneTicketAndRefetchesOnlyTheRowThatChanged() async throws {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let r1 = live.query(Ride.self, "/api/rides/r1", on: "rides", ids: ["r1"])
    let list = live.query([String].self, "/api/rides", on: "rides")
    let reader = Task { var seen: [Ride] = []; for try await ride in r1 { seen.append(ride); if seen.count == 3 { return seen } }; return seen }
    _ = list
    await eventually { fakes.lines != nil }
    XCTAssertEqual(fakes.tickets.last?.contains(LiveFollowRequest(path: "/api/rides/r1", on: "rides", ids: ["r1"])), true)
    XCTAssertEqual(fakes.tickets.last?.contains(LiveFollowRequest(path: "/api/rides", on: "rides", ids: nil)), true)
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    let before = fakes.lock.withLock { fakes.gets.filter { $0 == "/api/rides/r1" }.count }
    fakes.send("changed", #"{"topic":"rides:r:r1"}"#)
    await eventually { fakes.lock.withLock { fakes.gets.filter { $0 == "/api/rides/r1" }.count } > before }
    let seen = try await reader.value
    XCTAssertEqual(seen.map(\.id), ["r1", "r1", "r1"])
    let stats = await live.stats()
    XCTAssertEqual(stats.polls, 0)
    XCTAssertEqual(stats.signals, 1)
  }

  func testPollsWhileLiveIsOff() async throws {
    let fakes = Fakes()
    fakes.ticketURL = nil
    let live = makeLive(fakes)
    let stream = live.query(Ride.self, "/api/rides/r1", on: "rides", ids: ["r1"])
    let reader = Task { for try await _ in stream {} }
    await eventually { await live.stats().polls >= 2 }
    let stats = await live.stats()
    XCTAssertEqual(stats.mode, .polling)
    reader.cancel()
  }

  func testA403DropsTheFollowAndEndsItsStreamWithTheError() async throws {
    let fakes = Fakes()
    let live = makeLive(fakes)
    let stream = live.query(Ride.self, "/api/rides/r1", on: "rides", ids: ["r1"])
    let reader = Task { () -> Error? in
      do { for try await _ in stream {} } catch { return error }
      return nil
    }
    await eventually { fakes.lines != nil }
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    fakes.lock.withLock { fakes.failing["/api/rides/r1"] = ApiError.auth(status: 403) }
    fakes.send("changed", #"{"topic":"rides:r:r1"}"#)
    let error = await reader.value
    XCTAssertEqual(error as? ApiError, .auth(status: 403))
    await eventually { await live.stats().mode == .idle }
  }

  func testRowsFollowedByTableRefetchAtMostOnceASecondEach() async throws {
    let fakes = Fakes()
    let live = makeLive(fakes, realTime: true)
    var readers: [Task<Void, Error>] = []
    for n in 0..<25 {
      let stream = live.query(Ride.self, "/api/rides/r\(n)", on: "rides", ids: ["r\(n)"])
      readers.append(Task { for try await _ in stream {} })
    }
    await eventually { fakes.lines != nil && fakes.lock.withLock { fakes.tickets.last?.count } == 25 }
    XCTAssertTrue(fakes.lock.withLock { fakes.tickets.last!.allSatisfy { $0.ids == nil } })
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    try await Task.sleep(nanoseconds: 300_000_000)
    let before = fakes.getCount
    // 200 table writes over 1.5 s.
    for _ in 0..<30 {
      for _ in 0..<7 { fakes.send("changed", #"{"topic":"rides:t"}"#) }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    try await Task.sleep(nanoseconds: 500_000_000)
    let gets = fakes.getCount - before
    XCTAssertLessThanOrEqual(gets, 25 * 3, "at most one GET per follow a second, not one per write")
    XCTAssertGreaterThanOrEqual(gets, 25)
    readers.forEach { $0.cancel() }
  }

  func testNineteenRowsAndAListCountEveryTopicAndFollowTheTable() async throws {
    let fakes = Fakes()
    let live = makeLive(fakes)
    var readers: [Task<Void, Error>] = []
    for n in 0..<19 {
      let stream = live.query(Ride.self, "/api/rides/r\(n)", on: "rides", ids: ["r\(n)"])
      readers.append(Task { for try await _ in stream {} })
    }
    let list = live.query([Ride].self, "/api/rides", on: "rides")
    readers.append(Task { for try await _ in list {} })
    await eventually { fakes.lock.withLock { fakes.tickets.last?.count } == 20 }
    XCTAssertTrue(fakes.lock.withLock { fakes.tickets.last!.allSatisfy { $0.ids == nil } })
    readers.forEach { $0.cancel() }
  }

  func testANullTicketIsAskedAgainWithBackoffAndGoesLiveWhenTheServerComesBack() async throws {
    let fakes = Fakes()
    fakes.ticketURL = nil
    let live = makeLive(fakes)
    let stream = live.query(Ride.self, "/api/rides/r1", on: "rides", ids: ["r1"])
    let reader = Task { for try await _ in stream {} }
    await eventually { fakes.lock.withLock { fakes.tickets.count } >= 1 }
    fakes.lock.withLock { fakes.ticketURL = URL(string: "https://relay.test/subscribe?ticket=t") }
    await eventually { fakes.lines != nil }
    fakes.send("ready")
    await eventually { await live.stats().mode == .live }
    reader.cancel()
  }

  func testTicketPrefixIsTheFollowsFirstSegment() {
    XCTAssertEqual(LiveQueries.prefix(of: "/api/rides/r1"), "/api")
    XCTAssertEqual(LiveQueries.prefix(of: "/v1?x=1"), "/v1")
    XCTAssertEqual(LiveQueries.prefix(of: nil), "/api")
  }
}
