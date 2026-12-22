import XCTest
@testable import AppIOS

/// One player of the 4-player room fixture (docs/live.md "Rooms"), through the
/// real ApiClient, HttpTransport.stream and LiveQueries (skipped unless
/// `LIVE_FIXTURE_URL` is set: `TEST_RUNNER_LIVE_FIXTURE_URL=... xcodebuild test ...`).
/// It joins room `LIVE_FIXTURE_ROOM` with `LIVE_FIXTURE_TOKEN`, waits for the
/// harness's go (`GET /_fixture/go`), changes its input every 200 ms for
/// `LIVE_FIXTURE_SECONDS`, and measures input-to-render latency (send to the
/// first snapshot showing that input's `mark`) and the ticks it saw.
final class LiveRoomFixtureTests: XCTestCase {
  private struct Move: Encodable { let dx: Int; let mark: Int }

  private struct Token: SessionTokenProviding {
    let token: String
    func accessToken() async -> String? { token }
    func refreshedAccessToken(rejecting rejected: String) async -> String? { nil }
  }

  private actor Log {
    var sentAt: [Int: Date] = [:]
    var latencies: [Double] = []
    var ticks = Set<Int>()
    func sent(_ mark: Int) { sentAt[mark] = Date() }
    func saw(_ snapshot: LiveRoomSnapshot) {
      ticks.insert(snapshot.tick)
      if let mark = snapshot.you.map({ Int($0.number("mark")) }), let sent = sentAt.removeValue(forKey: mark) {
        latencies.append(Date().timeIntervalSince(sent) * 1000)
      }
    }
    func reset() {
      ticks = []
      latencies = []
    }
  }

  func testPlaysAMatchLiveWithoutPolling() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let base = env["LIVE_FIXTURE_URL"].flatMap(URL.init(string:)), let token = env["LIVE_FIXTURE_TOKEN"] else {
      throw XCTSkip("LIVE_FIXTURE_URL is not set")
    }
    let roomId = env["LIVE_FIXTURE_ROOM"] ?? "match-1"
    let seconds = Int(env["LIVE_FIXTURE_SECONDS"] ?? "60") ?? 60
    let api = ApiClient(origin: base, sessionProvider: Token(token: token))
    let live = LiveQueries(
      get: { try await api.getData($0) },
      ticket: { follows in try await api.post("/api/_live/ticket", body: ["follows": follows]) },
      open: LiveQueries.openStream,
      post: { path, body in try await api.postData(path, json: body) }
    )
    let room = live.room("arena", roomId)
    let log = Log()
    let reader = Task { for try await snapshot in room.snapshots() { await log.saw(snapshot) } }
    room.send(Move(dx: 0, mark: 0)) // join before the measured window
    func go() async -> Bool {
      guard let (data, _) = try? await URLSession.shared.data(from: base.appendingPathComponent("_fixture/go")) else { return false }
      return String(decoding: data, as: UTF8.self).contains(#""go":true"#)
    }
    for _ in 0..<6000 { // the harness waits for every player (up to 10 minutes)
      if await go() { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    let start = await live.stats()
    await log.reset()
    var changes = 0
    var mark = 2000
    let until = Date().addingTimeInterval(TimeInterval(seconds))
    while Date() < until {
      mark += 1
      await log.sent(mark)
      changes += 1
      room.send(Move(dx: mark % 2 == 0 ? 1 : -1, mark: mark))
      try await Task.sleep(nanoseconds: 200_000_000)
    }
    try await Task.sleep(nanoseconds: 500_000_000)
    let end = await live.stats() // before the reader stops: its follow is the room's last
    reader.cancel()
    let sorted = await log.latencies.sorted()
    let ticks = await log.ticks.count
    let p95 = sorted.isEmpty ? .infinity : sorted[min(sorted.count - 1, Int((0.95 * Double(sorted.count)).rounded(.up)) - 1)]
    let p50 = sorted.isEmpty ? .infinity : sorted[sorted.count / 2]
    let result = "LIVE_ROOM_RESULT platform=iOS(simulator) seconds=\(seconds) snapshots=\(ticks) changes=\(changes) acked=\(sorted.count) "
      + "p50=\(Int(p50)) p95=\(Int(p95)) max=\(Int(sorted.last ?? -1)) polls=\(end.polls - start.polls) frames=\(end.frames - start.frames) mode=\(end.mode)"
    print(result)
    if let out = env["LIVE_FIXTURE_RESULT_FILE"] { try? result.write(toFile: out, atomically: true, encoding: .utf8) }
    XCTAssertEqual(end.mode, .live)
    XCTAssertEqual(end.polls, start.polls)
    XCTAssertGreaterThanOrEqual(ticks, seconds * 10 * 95 / 100)
    XCTAssertLessThanOrEqual(p95, 250)
  }
}
