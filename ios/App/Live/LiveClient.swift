import Foundation

/// Follows live topics over the platform's relay (docs/live.md), the native
/// twin of `createLiveClient` in web/core. One shared stream carries every
/// topic the app follows: followers register topics, the client asks the
/// backend for one ticket covering the union (at most 20 topics), opens the
/// stream it names and routes each event to the followers of that topic.
///
/// A ticket opens one stream once, so every (re)connect fetches a new one:
/// - `reconnect` / `revoked` from the relay: a new ticket after the relay's
///   `retry:` hint (clamped to 1-10 s) plus up to 1 s of jitter;
/// - 401 (ticket expired, spent or revoked): a new ticket at once, then backoff;
/// - 429: waits `Retry-After`;
/// - other refusals, network errors and dropped streams: exponential backoff
///   from 1 s to 60 s with jitter, reset only once a stream has stayed open
///   for 30 s; an established stream that drops waits at least 1-3 s.
/// Every (re)open emits `.connected` / `.reconnected` so followers refetch
/// once. A nil ticket (live updates off), or a stream URL that is not https
/// (http only to this machine), leaves the client inert; a signed-out
/// session, or `stop()` on local sign-out, stops it until the next follow or
/// return to the foreground.
///
/// Refusals are scoped and logged: the server leaves a refused topic out of
/// the ticket and the others stay live; each left-out topic, and each failed
/// ticket request's message, is printed once. `observe(_:)` also reports
/// `.live(true/false)`: true while the stream is open and carries all of the
/// follower's topics. Poll only while it is false.
actor LiveClient {
  /// The app's client. `Components.swift` gives it the `liveTicket` provider;
  /// without one it stays inert.
  static let shared = LiveClient()

  /// The relay's limit on topics per ticket.
  static let maxTopics = 20

  /// How long a stream must stay open before the backoff resets.
  static let stableSeconds: TimeInterval = 30

  private struct Follower {
    let topics: Set<LiveTopic>
    let send: @Sendable (LiveUpdate) -> Void
    /// Has this follower seen a stream open (so the next open is a reconnect)?
    var connected = false
    /// The last `.live` value sent.
    var live = false
  }

  private var tickets: LiveTicketProvider?
  private let transport: LiveTransport
  private let sleep: @Sendable (TimeInterval) async throws -> Void
  private let random: @Sendable () -> Double
  private let now: @Sendable () -> Date
  private let backoffBase: TimeInterval
  private let backoffMax: TimeInterval

  private var followers: [UUID: Follower] = [:]
  private var followerOrder: [UUID] = []
  private var grants: [String: LiveTopicGrant] = [:]
  private var connectedTopics: Set<LiveTopic> = [] {
    didSet { publishLive() }
  }
  private(set) var state: LiveClientState = .idle {
    didSet { publishLive() }
  }
  /// Refused topics and failure messages already logged once.
  private var logged: Set<String> = []
  private var active = true
  private var attempt = 0
  private var generation = 0
  private var runTask: Task<Void, Never>?

  init(
    tickets: LiveTicketProvider? = nil,
    transport: LiveTransport = URLSessionLiveTransport(),
    backoffBase: TimeInterval = 1,
    backoffMax: TimeInterval = 60,
    sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { seconds in
      try await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    },
    random: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) },
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.tickets = tickets
    self.transport = transport
    self.backoffBase = backoffBase
    self.backoffMax = backoffMax
    self.sleep = sleep
    self.random = random
    self.now = now
  }

  /// Sets (or clears) how tickets are fetched; reconnects followers.
  func setTicketProvider(_ provider: LiveTicketProvider?) {
    tickets = provider
    if state != .paused {
      state = .idle
    }
    restart()
  }

  /// Local sign-out: closes the stream now (its ticket belonged to the user
  /// who left) and stays stopped until the next follow or the app returning
  /// to the foreground. AuthComponent.signOut calls it.
  func stop() {
    cancelRun()
    if state != .off {
      state = .signedOut
    }
  }

  /// Whether a stream URL may carry a ticket (a bearer credential): https,
  /// or http to this machine (a local relay).
  static func isStreamURLAllowed(_ url: URL) -> Bool {
    switch url.scheme?.lowercased() {
    case "https":
      return true
    case "http":
      return ["localhost", "127.0.0.1", "::1", "[::1]"].contains(url.host?.lowercased() ?? "")
    default:
      return false
    }
  }

  /// The wait after the relay's `reconnect` / `revoked`: its `retry:` hint
  /// clamped to 1-10 s plus up to 1 s of jitter; 1-3 s without a hint.
  static func reconnectDelay(hintMs: Int?, random: Double) -> TimeInterval {
    guard let hintMs else { return 1 + random * 2 }
    return Double(min(10_000, max(1_000, hintMs))) / 1000 + random
  }

  /// Follows `topics` until the stream is cancelled (a SwiftUI `.task` ends,
  /// or the consuming task is cancelled). Never throws.
  func follow(_ topics: [LiveTopic]) -> AsyncStream<LiveEvent> {
    let (stream, continuation) = AsyncStream<LiveEvent>.makeStream(bufferingPolicy: .bufferingNewest(64))
    register(
      Set(topics),
      send: { update in
        if case let .event(event) = update { continuation.yield(event) }
      },
      continuation: continuation
    )
    return stream
  }

  /// `follow(_:)` plus `.live(Bool)` whenever it changes: true while the
  /// stream is open and carries every one of `topics`, false while it is
  /// connecting, backing off, paused, off, signed out or refused a topic.
  /// Starts false (not sent). Poll only while it is false.
  func observe(_ topics: [LiveTopic]) -> AsyncStream<LiveUpdate> {
    let (stream, continuation) = AsyncStream<LiveUpdate>.makeStream(bufferingPolicy: .bufferingNewest(64))
    register(Set(topics), send: { continuation.yield($0) }, continuation: continuation)
    return stream
  }

  private func register<Element>(
    _ wanted: Set<LiveTopic>,
    send: @escaping @Sendable (LiveUpdate) -> Void,
    continuation: AsyncStream<Element>.Continuation
  ) {
    guard !wanted.isEmpty else {
      continuation.finish()
      return
    }
    let id = UUID()
    let before = Set(wantedTopics())
    followers[id] = Follower(topics: wanted, send: send)
    followerOrder.append(id)
    continuation.onTermination = { [weak self] _ in
      Task { await self?.unfollow(id) }
    }
    let grew = !Set(wantedTopics()).isSubset(of: before)
    switch state {
    case .open where !grew && wanted.isSubset(of: connectedTopics):
      // The open stream already carries these topics: just tell the new
      // follower it is connected, so it fetches once.
      followers[id]?.connected = true
      send(.event(.connected))
      publishLive()
    case .connecting where !grew:
      break
    case .paused, .off:
      break
    default:
      attempt = 0
      restart()
    }
  }

  /// Foreground (true) or background (false). In the background the stream
  /// closes (iOS would kill it anyway); back in the foreground it reopens and
  /// followers get `.reconnected`.
  func setActive(_ isActive: Bool) {
    guard isActive != active else { return }
    active = isActive
    if isActive {
      state = .idle
      attempt = 0
      restart()
    } else {
      cancelRun()
      if state != .off {
        state = .paused
      }
    }
  }

  // MARK: - Followers

  private func unfollow(_ id: UUID) {
    guard followers.removeValue(forKey: id) != nil else { return }
    followerOrder.removeAll { $0 == id }
    if followers.isEmpty {
      cancelRun()
      if state != .off && state != .paused {
        state = .idle
      }
    }
  }

  private func wantedTopics() -> [LiveTopic] {
    var seen = Set<LiveTopic>()
    var union: [LiveTopic] = []
    for id in followerOrder {
      guard let follower = followers[id] else { continue }
      for topic in follower.topics.sorted(by: { ($0.key, $0.resourceId ?? "") < ($1.key, $1.resourceId ?? "") })
      where seen.insert(topic).inserted {
        union.append(topic)
      }
    }
    return Array(union.prefix(Self.maxTopics))
  }

  /// Tells every follower with a granted topic that the stream (re)opened.
  private func announceOpen() {
    for id in followers.keys {
      guard let follower = followers[id], !follower.topics.isDisjoint(with: connectedTopics) else { continue }
      follower.send(.event(follower.connected ? .reconnected : .connected))
      followers[id]?.connected = true
    }
  }

  private func dispatch(_ topic: LiveTopic, _ event: LiveEvent) {
    for follower in followers.values where follower.topics.contains(topic) {
      follower.send(.event(event))
    }
  }

  /// Sends `.live` to each follower whose answer changed.
  private func publishLive() {
    for id in followers.keys {
      guard let follower = followers[id] else { continue }
      let live = state == .open && follower.topics.isSubset(of: connectedTopics)
      guard live != follower.live else { continue }
      followers[id]?.live = live
      follower.send(.live(live))
    }
  }

  /// Prints `message` the first time `key` is seen (never a ticket or URL).
  private func logOnce(_ key: String, _ message: @autoclosure () -> String) {
    guard logged.insert(key).inserted else { return }
    print(message())
  }

  private static func describe(_ topic: LiveTopic) -> String {
    topic.resourceId.map { "\"\(topic.key)\" (resourceId \($0))" } ?? "\"\(topic.key)\""
  }

  // MARK: - Connection loop

  private func cancelRun() {
    generation += 1
    runTask?.cancel()
    runTask = nil
    connectedTopics = []
  }

  private func restart(after delay: TimeInterval = 0) {
    cancelRun()
    guard active, tickets != nil, !followers.isEmpty else { return }
    let mine = generation
    runTask = Task { await self.run(mine, initialDelay: delay) }
  }

  private func nextBackoff() -> TimeInterval {
    attempt += 1
    let ceiling = min(backoffMax, backoffBase * pow(2, Double(attempt - 1)))
    return ceiling / 2 + random() * ceiling / 2
  }

  private func run(_ mine: Int, initialDelay: TimeInterval) async {
    var delay = initialDelay
    while mine == generation, !Task.isCancelled {
      if delay > 0 {
        do { try await sleep(delay) } catch { return }
        guard mine == generation, !Task.isCancelled else { return }
      }
      let topics = wantedTopics()
      guard !topics.isEmpty, let tickets else {
        state = .idle
        return
      }
      state = .connecting
      let ticket: LiveTicketGrant?
      do {
        ticket = try await tickets(topics)
      } catch LiveClientError.signedOut {
        if mine == generation { state = .signedOut }
        return
      } catch {
        guard mine == generation else { return }
        // Logged once per message (a refused topic set, an outage), then
        // retried with the capped backoff: never silent, never a tight loop.
        let message = String(describing: error)
        logOnce(
          "error:\(message)",
          "[Live] liveTicket failed for \(topics.map(Self.describe).joined(separator: ", ")): \(message). Retrying with backoff; keep polling meanwhile."
        )
        delay = nextBackoff()
        continue
      }
      guard mine == generation, !Task.isCancelled else { return }
      guard let ticket else {
        state = .off
        return
      }
      guard Self.isStreamURLAllowed(ticket.url) else {
        // Never send a ticket in clear text: a misconfigured relay URL stays off.
        print("[Live] refusing a ticket URL that is not https (or http to localhost)")
        state = .off
        return
      }
      grants = Dictionary(ticket.topics.map { ($0.topic, $0) }, uniquingKeysWith: { first, _ in first })
      let granted = Set(ticket.topics.map(\.liveTopic))
      for topic in topics where !granted.contains(topic) {
        // The server refused this topic alone: the others stay live.
        logOnce(
          "topic:\(topic.key)\u{0}\(topic.resourceId ?? "")",
          "[Live] the server refused \(Self.describe(topic)) (undeclared, not allowed for this user, or a wrong resourceId); its followers get no live events and should keep polling. The other topics stay live."
        )
      }
      let connection: LiveConnection
      do {
        connection = try await transport.open(ticket.url)
      } catch {
        guard mine == generation else { return }
        delay = nextBackoff()
        continue
      }
      guard mine == generation, !Task.isCancelled else { return }
      switch connection.status {
      case 200:
        delay = await consume(connection, mine, topics: granted)
      case 401:
        // The ticket expired, was spent, or was minted before an access
        // change: a new one at once, and back off if that keeps happening.
        let first = attempt == 0
        let backoff = nextBackoff()
        delay = first ? 0 : backoff
      case 429:
        let backoff = nextBackoff()
        delay = min((connection.retryAfter ?? backoff) + random(), 600)
      default:
        delay = nextBackoff()
      }
    }
  }

  /// Reads one open stream until it ends; returns the delay before the next ticket.
  private func consume(_ connection: LiveConnection, _ mine: Int, topics: Set<LiveTopic>) async -> TimeInterval {
    var parser = LiveSSEParser()
    var openedAt: Date?
    /// After the stream ends: a stream that stayed up resets the backoff; one
    /// that opened and dropped at once keeps backing off.
    func settle() {
      if let openedAt, now().timeIntervalSince(openedAt) >= Self.stableSeconds {
        attempt = 0
      }
      connectedTopics = []
      if mine == generation, state == .open { state = .connecting }
    }
    do {
      for try await line in connection.lines {
        guard mine == generation else { return 0 }
        guard let message = try parser.feed(line) else { continue }
        switch message.event {
        case "ready":
          openedAt = now()
          state = .open
          connectedTopics = topics
          announceOpen()
        case "changed":
          if let grant = grant(in: message.data) {
            dispatch(grant.liveTopic, .changed(grant.liveTopic))
          }
        case "message":
          guard let found = rows(in: message.data) else { continue }
          let topic = found.grant.liveTopic
          if let json = found.json {
            dispatch(topic, .rows(LiveRows(topic: topic, json: json)))
          } else {
            dispatch(topic, .changed(topic))
          }
        case "reconnect", "revoked":
          // A relay rotation or deploy, or access changed: a new ticket
          // applies the topic rules again, after the relay's retry hint
          // (jittered per stream) plus our own jitter, so a herd spreads.
          settle()
          return Self.reconnectDelay(hintMs: parser.retryMs, random: random())
        default:
          continue
        }
      }
    } catch {
      // A dropped stream, or one over the line limit: fall through to the backoff below.
    }
    settle()
    let backoff = nextBackoff()
    // An established stream that drops (a relay crash) waits at least the
    // 1-3 s a reconnect does, so every client does not return at once.
    return openedAt == nil ? backoff : max(backoff, Self.reconnectDelay(hintMs: nil, random: random()))
  }

  private func object(in data: String) -> [String: Any]? {
    guard let bytes = data.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: bytes, options: [.fragmentsAllowed])) as? [String: Any]
  }

  private func grant(in data: String) -> LiveTopicGrant? {
    guard let topic = object(in: data)?["topic"] as? String else { return nil }
    return grants[topic]
  }

  /// The grant and the rows (re-encoded JSON) of a `message` event; rows nil when it carried none.
  private func rows(in data: String) -> (grant: LiveTopicGrant, json: Data?)? {
    guard let parsed = object(in: data), let topic = parsed["topic"] as? String, let grant = grants[topic] else {
      return nil
    }
    guard let payload = parsed["data"], !(payload is NSNull) else {
      return (grant, nil)
    }
    let json = try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed])
    return (grant, json)
  }
}
