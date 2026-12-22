import XCTest
@testable import AppIOS

/// `live.query` end to end against a running fixture app and relay
/// (skipped unless `LIVE_FIXTURE_URL` is set, e.g.
/// `TEST_RUNNER_LIVE_FIXTURE_URL=http://127.0.0.1:48732 xcodebuild test ...`).
/// The fixture's `/api/rides/:id` answers `{ id, lat, lng, updatedMs }` and
/// `PUT` stamps `updatedMs`; the test moves the ride at 1 Hz and measures
/// how long each move takes to arrive, without polling.
final class LiveQueryFixtureTests: XCTestCase {
  private struct Ride: Decodable, Sendable {
    let id: String
    let updatedMs: Double
  }

  func testAMoveArrivesWithin500msAtP95WithoutPolling() async throws {
    guard let base = ProcessInfo.processInfo.environment["LIVE_FIXTURE_URL"].flatMap(URL.init(string:)) else {
      throw XCTSkip("LIVE_FIXTURE_URL is not set")
    }
    let moves = Int(ProcessInfo.processInfo.environment["LIVE_FIXTURE_MOVES"] ?? "30") ?? 30
    let client = ApiClient(origin: base, sessionProvider: nil)
    let live = LiveQueries(
      get: { try await client.getData($0, signedIn: false) },
      ticket: { follows in
        try await client.post("/api/_live/ticket", body: ["follows": follows], signedIn: false)
      },
      open: LiveQueries.openStream
    )
    let latencies = LatencyLog()
    let reader = Task {
      var last = 0.0
      for try await ride in live.query(Ride.self, "/api/rides/r1", on: "rides", ids: ["r1"]) {
        if ride.updatedMs > last {
          if last != 0 { await latencies.add(Date().timeIntervalSince1970 * 1000 - ride.updatedMs) }
          last = ride.updatedMs
        }
      }
    }
    for _ in 0..<100 where await live.stats().mode != .live {
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    let start = await live.stats()
    XCTAssertEqual(start.mode, .live)
    try await Task.sleep(nanoseconds: 1_000_000_000)
    for n in 1...moves {
      var request = URLRequest(url: base.appendingPathComponent("api/rides/r1"))
      request.httpMethod = "PUT"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = Data(#"{"lat":\#(32 + Double(n) / 1000),"lng":-81}"#.utf8)
      _ = try await URLSession.shared.data(for: request)
      try await Task.sleep(nanoseconds: 1_000_000_000)
    }
    try await Task.sleep(nanoseconds: 1_500_000_000)
    reader.cancel()
    let sorted = await latencies.values.sorted()
    let end = await live.stats()
    let p95 = sorted.isEmpty ? .infinity : sorted[min(sorted.count - 1, Int((0.95 * Double(sorted.count)).rounded(.up)) - 1)]
    let p50 = sorted.isEmpty ? .infinity : sorted[sorted.count / 2]
    let result = "LIVE_FIXTURE_RESULT platform=iOS moves=\(moves) received=\(sorted.count) p50=\(Int(p50)) p95=\(Int(p95)) max=\(Int(sorted.last ?? -1)) polls=\(end.polls - start.polls) mode=\(end.mode)"
    if let out = ProcessInfo.processInfo.environment["LIVE_FIXTURE_RESULT_FILE"] {
      let all = await latencies.values.map { String(Int($0)) }.joined(separator: ",")
      try? "\(result) all=\(all)".write(toFile: out, atomically: true, encoding: .utf8)
    }
    print("LIVE_FIXTURE_RESULT platform=iOS moves=\(moves) received=\(sorted.count) p50=\(Int(p50)) p95=\(Int(p95)) max=\(Int(sorted.last ?? -1)) polls=\(end.polls - start.polls) mode=\(end.mode)")
    XCTAssertEqual(sorted.count, moves)
    XCTAssertLessThanOrEqual(p95, 500)
    XCTAssertEqual(end.polls, start.polls)
  }
}

private actor LatencyLog {
  var values: [Double] = []
  func add(_ value: Double) { values.append(value) }
}
