import XCTest
@testable import AppIOS

final class LiveSSEParserTests: XCTestCase {
  func testParsesEventsDataCommentsAndRetry() throws {
    var parser = LiveSSEParser()
    let lines = [
      "retry: 2500",
      "event: ready",
      "data: {\"topics\":[\"t\"]}",
      "",
      ": hb",
      "",
      "event: message",
      "data: {\"a\":",
      "data:1}",
      "",
      "data: plain",
      "",
      "event: reconnect\r",
      "",
    ]
    let messages = try lines.compactMap { try parser.feed($0) }
    XCTAssertEqual(messages, [
      LiveSSEMessage(event: "ready", data: "{\"topics\":[\"t\"]}"),
      LiveSSEMessage(event: "message", data: "{\"a\":\n1}"),
      LiveSSEMessage(event: "message", data: "plain"),
      LiveSSEMessage(event: "reconnect", data: ""),
    ])
    XCTAssertEqual(parser.retryMs, 2500)
  }

  func testLineSplitterKeepsBlankLinesAndStripsCarriageReturns() throws {
    var splitter = LiveLineSplitter()
    let lines = try Array("event: ready\r\ndata: {}\n\n".utf8).compactMap { try splitter.push($0) }
    XCTAssertEqual(lines, ["event: ready", "data: {}", ""])
  }

  func testLineSplitterRefusesALineOverTheLimit() throws {
    var splitter = LiveLineSplitter()
    for _ in 0..<LiveSSEParser.maxBytes {
      XCTAssertNil(try splitter.push(UInt8(ascii: "x")))
    }
    XCTAssertThrowsError(try splitter.push(UInt8(ascii: "x"))) { error in
      XCTAssertEqual(error as? LiveStreamError, .tooLarge)
    }
  }

  func testParserRefusesOneEventsDataOverTheLimit() throws {
    var parser = LiveSSEParser()
    let chunk = "data: " + String(repeating: "x", count: 64 * 1024)
    for _ in 0..<3 {
      XCTAssertNil(try parser.feed(chunk))
    }
    XCTAssertThrowsError(try parser.feed(chunk)) { error in
      XCTAssertEqual(error as? LiveStreamError, .tooLarge)
    }
  }

  func testReconnectDelayHonoursTheRelayHintWithinOneToTenSeconds() {
    XCTAssertEqual(LiveClient.reconnectDelay(hintMs: 4_000, random: 0.5), 4.5)
    XCTAssertEqual(LiveClient.reconnectDelay(hintMs: 60_000, random: 0), 10)
    XCTAssertEqual(LiveClient.reconnectDelay(hintMs: 0, random: 0), 1)
    XCTAssertEqual(LiveClient.reconnectDelay(hintMs: nil, random: 0.5), 2)
  }

  func testOnlyHttpsOrLocalStreamURLsAreAllowed() {
    XCTAssertTrue(LiveClient.isStreamURLAllowed(URL(string: "https://relay.example/subscribe")!))
    XCTAssertTrue(LiveClient.isStreamURLAllowed(URL(string: "http://localhost:8080/subscribe")!))
    XCTAssertTrue(LiveClient.isStreamURLAllowed(URL(string: "http://127.0.0.1:8080/subscribe")!))
    XCTAssertFalse(LiveClient.isStreamURLAllowed(URL(string: "http://relay.example/subscribe")!))
    XCTAssertFalse(LiveClient.isStreamURLAllowed(URL(string: "http://localhost.evil.example/subscribe")!))
    XCTAssertFalse(LiveClient.isStreamURLAllowed(URL(string: "ws://relay.example/subscribe")!))
  }

  func testRowsDecode() throws {
    struct Room: Decodable, Equatable { let x: Int }
    let rows = LiveRows(topic: LiveTopic(key: "room"), json: Data("{\"x\":3}".utf8))
    XCTAssertEqual(try rows.decode(Room.self), Room(x: 3))
  }
}

final class LiveClientTests: XCTestCase {
  private let room = LiveTopic(key: "room", resourceId: "abc")
  private let board = LiveTopic(key: "board")

  // MARK: Routing

  func testConnectsAndRoutesEachEventToTheFollowersOfItsTopic() async throws {
    let harness = Harness()
    let client = harness.client()
    var roomEvents = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    let first = await roomEvents.next()
    XCTAssertEqual(first.map(describe), "connected")

    // A follower with a new topic reopens the shared stream with one ticket for both.
    var boardEvents = await client.follow([board]).makeAsyncIterator()
    try await harness.transport.waitForOpens(2)
    try await waitUntil { harness.transport.isTerminated(0) }
    XCTAssertEqual(harness.tickets.requests.last.map { Set($0) }, Set([room, board]))
    harness.transport.push(ready, on: 1)
    harness.transport.push(event("changed", "{\"topic\":\"env/board\"}"), on: 1)
    harness.transport.push(event("message", "{\"topic\":\"env/room/abc\",\"data\":{\"x\":1}}"), on: 1)

    let roomNext = [await roomEvents.next(), await roomEvents.next()].compactMap { $0.map(describe) }
    let boardNext = [await boardEvents.next(), await boardEvents.next()].compactMap { $0.map(describe) }
    XCTAssertEqual(roomNext, ["reconnected", "rows:room/abc:{\"x\":1}"])
    XCTAssertEqual(boardNext, ["connected", "changed:board/"])
  }

  func testANewFollowerOfTopicsAlreadyOpenIsToldItIsConnected() async throws {
    let harness = Harness()
    let client = harness.client()
    var first = await client.follow([room, board]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await first.next()
    var second = await client.follow([board]).makeAsyncIterator()
    let event = await second.next()
    XCTAssertEqual(event.map(describe), "connected")
    XCTAssertEqual(harness.transport.openCount, 1)
  }

  // MARK: Reconnect with fresh tickets

  func testReconnectFromTheRelayFetchesAFreshTicket() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    harness.transport.push(event("reconnect", "{}"), on: 0)
    try await harness.transport.waitForOpens(2)
    harness.transport.push(ready, on: 1)
    let next = await events.next()
    XCTAssertEqual(next.map(describe), "reconnected")
    XCTAssertEqual(harness.tickets.requests.count, 2)
    XCTAssertEqual(Set(harness.transport.openedURLs).count, 2, "every stream opens with its own ticket")
    XCTAssertEqual(harness.sleeps.values, [2.0], "no hint: 1-3 s (random 0.5)")
  }

  func testReconnectWaitsTheRelaysRetryHint() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(["retry: 3000"] + ready, on: 0)
    _ = await events.next()
    harness.transport.push(["retry: 7000"] + event("reconnect", "{\"reason\":\"new_revision\",\"retryMs\":7000}"), on: 0)
    try await harness.transport.waitForOpens(2)
    XCTAssertEqual(harness.sleeps.values, [7.5], "7 s hint + 0.5 s jitter")
  }

  func testAStreamOverTheLineLimitIsDroppedAndReconnects() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    let huge = "data: " + String(repeating: "x", count: 64 * 1024)
    harness.transport.push(["event: message", huge, huge, huge, huge, huge], on: 0)
    try await harness.transport.waitForOpens(2)
    try await waitUntil { harness.transport.isTerminated(0) }
  }

  func testATicketURLThatIsNotHttpsLeavesTheClientInert() async throws {
    let harness = Harness(ticketURL: "http://relay.test/subscribe")
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await waitUntil { await client.state == .off }
    XCTAssertEqual(harness.transport.openCount, 0)
  }

  func testStopOnLocalSignOutClosesTheStreamUntilTheNextFollow() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    await client.stop()
    try await waitUntil { harness.transport.isTerminated(0) }
    let stopped = await client.state
    XCTAssertEqual(stopped, .signedOut)
    XCTAssertEqual(harness.transport.openCount, 1)
    // Signed in again: the next screen's follow reopens with a new ticket.
    let next = await client.follow([board])
    defer { withExtendedLifetime(next) {} }
    try await harness.transport.waitForOpens(2)
  }

  func testRevokedFetchesAFreshTicketToo() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    harness.transport.push(event("revoked", "{\"reason\":\"access_changed\"}"), on: 0)
    try await harness.transport.waitForOpens(2)
    XCTAssertEqual(harness.tickets.requests.count, 2)
  }

  func testA401GetsANewTicketAtOnceThenBacksOff() async throws {
    let harness = Harness(statuses: [401, 401])
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(3)
    harness.transport.push(ready, on: 2)
    let event = await events.next()
    XCTAssertEqual(event.map(describe), "connected")
    XCTAssertEqual(harness.sleeps.values, [1.5], "first 401 retries at once; the second backs off (2 s ceiling)")
    XCTAssertEqual(harness.tickets.requests.count, 3)
  }

  func testA429WaitsForRetryAfter() async throws {
    let harness = Harness(statuses: [429], retryAfter: 7)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await harness.transport.waitForOpens(2)
    XCTAssertEqual(harness.sleeps.values, [7.5])
  }

  func testRefusalsBackOffExponentiallyUpToTheCap() async throws {
    let harness = Harness(statuses: Array(repeating: 500, count: 8), random: 0, ticketLimit: 8)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await waitUntil { await client.state == .off }
    XCTAssertEqual(harness.sleeps.values, [0.5, 1, 2, 4, 8, 16, 30, 30])
  }

  func testADroppedStreamReconnectsAfterAShortBackoff() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    harness.transport.finish(0)
    try await harness.transport.waitForOpens(2)
    harness.transport.push(ready, on: 1)
    let next = await events.next()
    XCTAssertEqual(next.map(describe), "reconnected")
    XCTAssertEqual(harness.sleeps.values, [2.0], "an established stream's drop waits the 1-3 s reconnect window")
  }

  // MARK: Review fixes (S1, S3, S6)

  func testAStreamThatOpensAndDropsAtOnceKeepsBackingOff() async throws {
    let harness = Harness(random: 0)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    for index in 0..<6 {
      try await harness.transport.waitForOpens(index + 1)
      harness.transport.push(ready, on: index)
      harness.transport.finish(index)
    }
    try await harness.transport.waitForOpens(7)
    // Never under the 1 s reconnect floor, and growing towards the cap.
    XCTAssertEqual(harness.sleeps.values, [1, 1, 2, 4, 8, 16])
  }

  func testAStreamThatStayedUpResetsTheBackoff() async throws {
    let harness = Harness(random: 0)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    for index in 0..<3 {
      try await harness.transport.waitForOpens(index + 1)
      harness.transport.push(ready, on: index)
      harness.transport.finish(index)
    }
    try await harness.transport.waitForOpens(4)
    harness.transport.push(ready, on: 3)
    try await waitUntil { await client.state == .open }
    harness.clock.advance(31)
    harness.transport.finish(3)
    try await harness.transport.waitForOpens(5)
    XCTAssertEqual(harness.sleeps.values, [1, 1, 2, 1])
  }

  func testARefusedTopicIsLeftOutAndTheOthersStayLive() async throws {
    let harness = Harness(refusedKeys: ["room"])
    let client = harness.client()
    let roomUpdates = await client.observe([room])
    let roomSeen = Recorder<String>()
    let roomReader = Task { for await update in roomUpdates { roomSeen.append(describe(update)) } }
    defer { roomReader.cancel() }
    try await harness.transport.waitForOpens(1)
    // A second follower with a new topic reopens the stream with one ticket for both.
    var boardUpdates = await client.observe([board]).makeAsyncIterator()
    try await harness.transport.waitForOpens(2)
    XCTAssertEqual(harness.tickets.requests.last.map { Set($0) }, Set([room, board]))
    harness.transport.push(ready, on: 1)
    harness.transport.push(event("changed", "{\"topic\":\"env/board\"}"), on: 1)
    let boardSeen = [await boardUpdates.next(), await boardUpdates.next(), await boardUpdates.next()]
      .compactMap { $0.map(describe) }
    XCTAssertEqual(boardSeen, ["live:true", "connected", "changed:board/"])
    try await Task.sleep(nanoseconds: 100_000_000)
    // The refused follower is never told it is live and gets no events.
    XCTAssertEqual(roomSeen.values, [])
    XCTAssertEqual(harness.transport.openCount, 2, "a refused topic does not cycle the stream")
  }

  func testAFailedTicketRequestBacksOffToTheCapWithoutStopping() async throws {
    let harness = Harness(random: 0, failures: 8)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await harness.transport.waitForOpens(1)
    XCTAssertEqual(harness.sleeps.values, [0.5, 1, 2, 4, 8, 16, 30, 30])
  }

  func testObserveReportsLiveOnlyWhileTheStreamIsOpen() async throws {
    let harness = Harness()
    let client = harness.client()
    var updates = await client.observe([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    let opened = [await updates.next(), await updates.next()].compactMap { $0.map(describe) }
    XCTAssertEqual(opened, ["live:true", "connected"])
    harness.transport.finish(0)
    let dropped = await updates.next()
    XCTAssertEqual(dropped.map(describe), "live:false")
    try await harness.transport.waitForOpens(2)
    harness.transport.push(ready, on: 1)
    let reopened = [await updates.next(), await updates.next()].compactMap { $0.map(describe) }
    XCTAssertEqual(reopened, ["live:true", "reconnected"])
    await client.setActive(false)
    let paused = await updates.next()
    XCTAssertEqual(paused.map(describe), "live:false")
  }

  @MainActor
  func testTheEventQueueRunsOneAtATimeAndKeepsTheNewestPerTopic() async throws {
    let gate = Gate()
    var ran: [String] = []
    let queue = LiveEventQueue { event in
      ran.append(describe(event))
      if ran.count == 1 { await gate.wait() }
    }
    let other = LiveTopic(key: "board")
    queue.submit(.changed(room))
    try await Task.sleep(nanoseconds: 20_000_000)
    queue.submit(.changed(room))
    queue.submit(.changed(other))
    queue.submit(.rows(LiveRows(topic: room, json: Data("{\"x\":2}".utf8))))
    XCTAssertEqual(ran, ["changed:room/abc"], "nothing overlaps the refetch in progress")
    await gate.open()
    try await waitUntil { @MainActor in ran.count == 3 }
    XCTAssertEqual(ran, ["changed:room/abc", "rows:room/abc:{\"x\":2}", "changed:board/"])
  }

  // MARK: Off, signed out, lifecycle

  func testANilTicketLeavesTheClientInert() async throws {
    let harness = Harness(ticketLimit: 0)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await waitUntil { await client.state == .off }
    XCTAssertEqual(harness.transport.openCount, 0)
  }

  func testNoProviderLeavesTheClientIdle() async throws {
    let client = LiveClient(transport: FakeTransport())
    let stream = await client.follow([LiveTopic(key: "room")])
    defer { withExtendedLifetime(stream) {} }
    let state = await client.state
    XCTAssertEqual(state, .idle)
  }

  func testSignedOutStopsUntilTheAppIsActiveAgain() async throws {
    let harness = Harness(signedOutFirst: true)
    let client = harness.client()
    let stream = await client.follow([room])
    defer { withExtendedLifetime(stream) {} }
    try await waitUntil { await client.state == .signedOut }
    XCTAssertEqual(harness.transport.openCount, 0)
    await client.setActive(false)
    await client.setActive(true)
    try await harness.transport.waitForOpens(1)
  }

  func testBackgroundClosesTheStreamAndForegroundReopensIt() async throws {
    let harness = Harness()
    let client = harness.client()
    var events = await client.follow([room]).makeAsyncIterator()
    try await harness.transport.waitForOpens(1)
    harness.transport.push(ready, on: 0)
    _ = await events.next()
    await client.setActive(false)
    let paused = await client.state
    XCTAssertEqual(paused, .paused)
    try await waitUntil { harness.transport.isTerminated(0) }
    await client.setActive(true)
    try await harness.transport.waitForOpens(2)
    harness.transport.push(ready, on: 1)
    let next = await events.next()
    XCTAssertEqual(next.map(describe), "reconnected")
  }

  func testTheLastFollowerLeavingClosesTheStream() async throws {
    let harness = Harness()
    let client = harness.client()
    let stream = await client.follow([room])
    let consumer = Task { for await _ in stream {} }
    try await harness.transport.waitForOpens(1)
    consumer.cancel()
    try await waitUntil { harness.transport.isTerminated(0) }
    try await waitUntil { await client.state == .idle }
  }

  // MARK: - Helpers

  private var ready: [String] { event("ready", "{\"topics\":[]}") }

  private func event(_ name: String, _ data: String) -> [String] {
    ["event: \(name)", "data: \(data)", ""]
  }
}

private func describe(_ update: LiveUpdate) -> String {
  switch update {
  case let .event(event): return describe(event)
  case let .live(value): return "live:\(value)"
  }
}

private actor Gate {
  private var isOpen = false
  private var waiters: [CheckedContinuation<Void, Never>] = []
  func wait() async {
    if isOpen { return }
    await withCheckedContinuation { waiters.append($0) }
  }
  func open() {
    isOpen = true
    waiters.forEach { $0.resume() }
    waiters = []
  }
}

private final class TestClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current = Date(timeIntervalSince1970: 1_800_000_000)
  var now: Date { lock.withLock { current } }
  func advance(_ seconds: TimeInterval) { lock.withLock { current += seconds } }
}

private func describe(_ event: LiveEvent) -> String {
  switch event {
  case .connected: return "connected"
  case .reconnected: return "reconnected"
  case let .changed(topic): return "changed:\(topic.key)/\(topic.resourceId ?? "")"
  case let .rows(rows):
    return "rows:\(rows.topic.key)/\(rows.topic.resourceId ?? ""):\(String(decoding: rows.json, as: UTF8.self))"
  }
}

private func waitUntil(
  timeout: TimeInterval = 2,
  _ condition: @escaping () async -> Bool
) async throws {
  let deadline = Date().addingTimeInterval(timeout)
  while Date() < deadline {
    if await condition() { return }
    try await Task.sleep(nanoseconds: 5_000_000)
  }
  XCTFail("condition not met within \(timeout) s")
}

private final class Recorder<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: [Value] = []
  var values: [Value] { lock.withLock { stored } }
  func append(_ value: Value) { lock.withLock { stored.append(value) } }
}

/// Grants every requested topic as env/<key>[/<resourceId>], each ticket with its own URL.
private final class FakeTickets: @unchecked Sendable {
  private let lock = NSLock()
  private var calls: [[LiveTopic]] = []
  private let limit: Int?
  private var signedOutFirst: Bool
  private var failures: Int
  private let refusedKeys: Set<String>

  private let baseURL: String

  init(
    limit: Int?,
    signedOutFirst: Bool,
    baseURL: String = "https://relay.test/subscribe",
    failures: Int = 0,
    refusedKeys: Set<String> = []
  ) {
    self.limit = limit
    self.signedOutFirst = signedOutFirst
    self.baseURL = baseURL
    self.failures = failures
    self.refusedKeys = refusedKeys
  }

  var requests: [[LiveTopic]] { lock.withLock { calls } }

  func ticket(_ topics: [LiveTopic]) throws -> LiveTicketGrant? {
    try lock.withLock {
      if signedOutFirst {
        signedOutFirst = false
        throw LiveClientError.signedOut
      }
      if failures > 0 {
        failures -= 1
        throw URLError(.cannotConnectToHost)
      }
      if let limit, calls.count >= limit { return nil }
      calls.append(topics)
      let grants = topics.filter { !refusedKeys.contains($0.key) }.map { topic in
        LiveTopicGrant(
          key: topic.key,
          resourceId: topic.resourceId,
          topic: "env/\(topic.key)" + (topic.resourceId.map { "/\($0)" } ?? "")
        )
      }
      return LiveTicketGrant(url: URL(string: "\(baseURL)?ticket=t\(calls.count)")!, topics: grants)
    }
  }
}

/// Opens scripted statuses first, then 200 streams the test feeds line by line.
private final class FakeTransport: LiveTransport, @unchecked Sendable {
  private let lock = NSLock()
  private var statuses: [Int]
  private let retryAfter: TimeInterval?
  private var continuations: [Int: AsyncThrowingStream<String, Error>.Continuation] = [:]
  private var terminated: Set<Int> = []
  private var urls: [URL] = []

  init(statuses: [Int] = [], retryAfter: TimeInterval? = nil) {
    self.statuses = statuses
    self.retryAfter = retryAfter
  }

  var openCount: Int { lock.withLock { urls.count } }
  var openedURLs: [URL] { lock.withLock { urls } }
  func isTerminated(_ index: Int) -> Bool { lock.withLock { terminated.contains(index) } }

  func open(_ url: URL) async throws -> LiveConnection {
    lock.withLock {
      let index = urls.count
      urls.append(url)
      if !statuses.isEmpty {
        let status = statuses.removeFirst()
        return LiveConnection(status: status, retryAfter: retryAfter, lines: AsyncThrowingStream { $0.finish() })
      }
      let (stream, continuation) = AsyncThrowingStream<String, Error>.makeStream()
      continuations[index] = continuation
      continuation.onTermination = { [weak self] _ in
        guard let self else { return }
        self.lock.withLock { _ = self.terminated.insert(index) }
      }
      return LiveConnection(status: 200, retryAfter: nil, lines: stream)
    }
  }

  func push(_ lines: [String], on index: Int) {
    let continuation = lock.withLock { continuations[index] }
    for line in lines { continuation?.yield(line) }
  }

  func finish(_ index: Int) {
    lock.withLock { continuations[index] }?.finish()
  }

  func waitForOpens(_ count: Int) async throws {
    try await waitUntil { self.openCount >= count }
  }
}

private struct Harness {
  let tickets: FakeTickets
  let transport: FakeTransport
  let sleeps = Recorder<TimeInterval>()
  let clock = TestClock()
  let random: Double

  init(
    statuses: [Int] = [],
    retryAfter: TimeInterval? = nil,
    random: Double = 0.5,
    ticketLimit: Int? = nil,
    signedOutFirst: Bool = false,
    ticketURL: String = "https://relay.test/subscribe",
    failures: Int = 0,
    refusedKeys: Set<String> = []
  ) {
    tickets = FakeTickets(
      limit: ticketLimit,
      signedOutFirst: signedOutFirst,
      baseURL: ticketURL,
      failures: failures,
      refusedKeys: refusedKeys
    )
    transport = FakeTransport(statuses: statuses, retryAfter: retryAfter)
    self.random = random
  }

  func client() -> LiveClient {
    let tickets = tickets
    let sleeps = sleeps
    let random = random
    let clock = clock
    return LiveClient(
      tickets: { try tickets.ticket($0) },
      transport: transport,
      sleep: { seconds in
        sleeps.append(seconds)
        await Task.yield()
      },
      random: { random },
      now: { clock.now }
    )
  }
}
