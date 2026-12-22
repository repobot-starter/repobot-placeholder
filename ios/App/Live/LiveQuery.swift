import Foundation

/// The app's live queries (docs/live.md "Tables"). Use it with `for try await`:
///
///     for try await ride in live.query(Ride.self, "/api/rides/\(id)", on: "rides", ids: [id]) { self.ride = ride }
///     for try await open in live.query([Ride].self, "/api/rides?status=requested", on: "rides") { self.open = open }
var live: LiveQueries { LiveQueries.shared }

/// One follow as the ticket asks for it: a GET route over a live table, or a live room.
struct LiveFollowRequest: Codable, Equatable, Sendable {
  let path: String?
  let on: String?
  let ids: [String]?
  /// A live room follow (`live.room`): the room's name and id instead of a path.
  let room: String?
  let id: String?

  init(path: String, on: String, ids: [String]?) {
    self.path = path
    self.on = on
    self.ids = ids
    room = nil
    id = nil
  }

  init(room: String, id: String) {
    path = nil
    on = nil
    ids = nil
    self.room = room
    self.id = id
  }
}

/// `POST /api/_live/ticket`'s answer: a nil ticket means poll.
struct LiveTicketAnswer: Decodable, Sendable {
  struct Ticket: Decodable, Sendable {
    let url: URL
  }

  struct Refusal: Decodable, Sendable {
    let index: Int
    let status: Int
  }

  let ticket: Ticket?
  let refused: [Refusal]?
}

enum LiveMode: String, Sendable {
  case idle, live, polling
}

struct LiveStats: Equatable, Sendable {
  var mode: LiveMode = .idle
  /// GETs sent by the fallback poll.
  var polls = 0
  /// GETs sent because of a signal, a resync or a (re)connect.
  var refetches = 0
  /// Signals received on the stream (changed and resync).
  var signals = 0
  /// Room frames received on the stream.
  var frames = 0
}

/// `live.query` on iPhone, the twin of `createLiveQueries` in web/core
/// (web/core/src/Live/LiveQuery.ts): follow the app's own GET routes and get
/// their body again whenever a live table's rows change.
///
/// - One stream carries every follow: `ids` follow `<on>:r:<id>` (and
///   `<on>:b`), no ids the table `<on>:t`; past 20 row topics, by table.
/// - The ticket (`api.post("/api/_live/ticket")`) re-runs admission through
///   the GETs on every (re)connect; refetches go through `api` (session, one
///   401 refresh). A 403 or 404 drops the follow: its stream ends with that
///   error. Other failures are logged and the follow keeps polling.
/// - One GET in flight per follow (signals meanwhile collapse into one more);
///   rows refetch at once, lists at most once a second plus 0-500 ms.
/// - Polls the same GETs every 5 s +-1 s only while live is off, the stream
///   is refused, or a disconnect backs off. `resync`, `connected` and
///   `reconnected` refetch each follow once. `stats()` counts it all; each
///   mode change is printed.
/// - `room(_:_:)` (docs/live.md "Rooms") rides the same ticket and stream:
///   its topic carries the room's packed frame every tick, decoded with the
///   schema its `hello` answers. `send` keeps only the latest input, at most
///   2 x hz a second, never retried; snapshots carry `ackSeq`, so `unacked`
///   lists the inputs to replay. After 2 s without a frame the client says
///   `hello` again; only while the stream is refused does it fetch frames
///   itself (`polling`).
actor LiveQueries {
  /// The app's client, over the `api` client `Components.swift` hands it
  /// (`LiveQueries.useApi(_:)`); before that, calls fail and follows poll.
  static let shared = LiveQueries(
    get: { path in try await requireApi().getData(path) },
    ticket: { follows in
      try await requireApi().post(
        "\(LiveQueries.prefix(of: follows.lazy.compactMap(\.path).first))/_live/ticket", body: ["follows": follows])
    },
    open: LiveQueries.openStream,
    post: { path, body in try await requireApi().postData(path, json: body) }
  )

  private static let apiLock = NSLock()
  nonisolated(unsafe) private static var sharedApi: ApiClient?

  /// Sets the `api` client `live` uses (Components.swift, at start-up).
  static func useApi(_ client: ApiClient?) {
    apiLock.withLock { sharedApi = client }
  }

  private static func requireApi() throws -> ApiClient {
    guard let client = apiLock.withLock({ sharedApi }) else {
      throw ApiError.validation(status: 0, message: "live has no api client yet: run `spaceboy app config` and rebuild.")
    }
    return client
  }

  /// The ticket lives under the follows' first path segment ("/api/rides/r1" -> "/api").
  static func prefix(of path: String?) -> String {
    let first = path?.split(separator: "/").first?.split(separator: "?").first
    return "/" + (first.map(String.init) ?? "api")
  }

  static let maxTopics = 20
  static let pollSeconds: TimeInterval = 5
  static let pollJitterSeconds: TimeInterval = 1
  static let listMinIntervalSeconds: TimeInterval = 1
  static let listJitterSeconds: TimeInterval = 0.5
  static let stableSeconds: TimeInterval = 30

  typealias Get = @Sendable (String) async throws -> Data
  typealias Ticket = @Sendable ([LiveFollowRequest]) async throws -> LiveTicketAnswer
  typealias Open = @Sendable (URL) async throws -> LiveConnection
  /// A POST to the app's /api with a JSON body; its answer's bytes (empty for a 204).
  typealias Post = @Sendable (String, Data) async throws -> Data

  static let roomGapSeconds: TimeInterval = 2

  private struct RoomSubscriber {
    let send: @Sendable (LiveRoomSnapshot) -> Void
    let fail: @Sendable (Error) -> Void
  }

  private final class RoomFollow {
    let name: String
    let id: String
    var key: String { "\(name)\u{0}\(id)" }
    var topic: String { "room:\(name):\(id)" }
    var subscribers: [UUID: RoomSubscriber] = [:]
    var schema: RoomSchema?
    var hz = 10
    var you: Int?
    var status = LiveRoomStatus.live
    var meta: [Int: [String: RoomValue]] = [:]
    var lastTick = -1
    var lastGeneration = -1
    /// This follow's own id: the server counts `seq` per session, so a re-subscribe starts at 1.
    let session = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(16))
    var seq = 0
    var unacked: [(seq: Int, input: Data)] = []
    var latest: Data?
    var lastSend: Date?
    var sendTask: Task<Void, Never>?
    var gapTask: Task<Void, Never>?
    var pollTask: Task<Void, Never>?
    var helloInFlight = false
    var done = false
    /// Since when the stream has not carried the room: the fallback poll starts `roomGapSeconds` later.
    var notLiveSince: Date?

    init(name: String, id: String) {
      self.name = name
      self.id = id
    }
  }

  private struct Subscriber {
    let send: @Sendable (Data) -> Void
    let fail: @Sendable (Error) -> Void
  }

  private final class Follow {
    let key: String
    let path: String
    let on: String
    let ids: [String]
    var subscribers: [UUID: Subscriber] = [:]
    var value: Data?
    var inFlight = false
    var dirty = false
    var dirtyIsPoll = false
    var lastFetch = Date.distantPast
    var listTask: Task<Void, Never>?
    var pollTask: Task<Void, Never>?

    init(key: String, path: String, on: String, ids: [String]) {
      self.key = key
      self.path = path
      self.on = on
      self.ids = ids
    }
  }

  private let get: Get
  private let ticket: Ticket
  private let open: Open
  private let post: Post?
  private let sleep: @Sendable (TimeInterval) async throws -> Void
  private let random: @Sendable () -> Double
  private let now: @Sendable () -> Date

  private var follows: [String: Follow] = [:]
  private var rooms: [String: RoomFollow] = [:]
  private var roomTopics: [String: String] = [:] // relay topic -> room key
  private var order: [String] = []
  private var streamTopics: [String: Set<String>] = [:]
  private var isLive = false
  private var active = true
  private var opened = false
  private var attempt = 0
  private var generation = 0
  private var runTask: Task<Void, Never>?
  private var retryTask: Task<Void, Never>?
  private var counters = LiveStats()

  init(
    get: @escaping Get,
    ticket: @escaping Ticket,
    open: @escaping Open,
    post: Post? = nil,
    sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { seconds in
      try await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    },
    random: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) },
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.get = get
    self.ticket = ticket
    self.open = open
    self.post = post
    self.sleep = sleep
    self.random = random
    self.now = now
  }

  /// Follows `path`'s body as `T` until the consuming task is cancelled.
  /// Ends with an error when the follow is dropped (403/404 or signed out).
  nonisolated func query<T: Decodable & Sendable>(
    _ type: T.Type, _ path: String, on: String, ids: [String] = []
  ) -> AsyncThrowingStream<T, Error> {
    let (stream, continuation) = AsyncThrowingStream<T, Error>.makeStream(bufferingPolicy: .bufferingNewest(1))
    let id = UUID()
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let subscriber = Subscriber(
      send: { data in
        do {
          continuation.yield(try decoder.decode(T.self, from: data))
        } catch {
          print("[Live] \(path.split(separator: "?").first ?? ""): the body does not decode as \(T.self): \(error)")
        }
      },
      fail: { continuation.finish(throwing: $0) }
    )
    let sortedIds = Array(Set(ids)).sorted()
    let key = "\(path)\u{0}\(on)\u{0}\(sortedIds.joined(separator: ","))"
    Task { await self.add(key: key, path: path, on: on, ids: sortedIds, id: id, subscriber: subscriber) }
    continuation.onTermination = { [weak self] _ in
      Task { await self?.remove(key: key, id: id) }
    }
    return stream
  }

  func stats() -> LiveStats { counters }

  /// A live room's snapshots (docs/live.md "Rooms"), on the app's one stream.
  nonisolated func room(_ name: String, _ id: String) -> LiveRoomHandle {
    LiveRoomHandle(client: self, name: name, id: id)
  }

  nonisolated func roomSnapshots(_ name: String, _ id: String) -> AsyncThrowingStream<LiveRoomSnapshot, Error> {
    let (stream, continuation) = AsyncThrowingStream<LiveRoomSnapshot, Error>.makeStream(bufferingPolicy: .bufferingNewest(64))
    let subscriberId = UUID()
    let subscriber = RoomSubscriber(send: { continuation.yield($0) }, fail: { continuation.finish(throwing: $0) })
    Task { await self.addRoom(name, id, subscriberId, subscriber) }
    continuation.onTermination = { [weak self] _ in
      Task { await self?.removeRoomSubscriber(name, id, subscriberId) }
    }
    return stream
  }

  func roomSend(_ name: String, _ id: String, _ input: Data) {
    guard let room = rooms["\(name)\u{0}\(id)"], !room.done else { return }
    room.latest = input
    guard room.sendTask == nil else { return }
    let wait = room.lastSend.map { max(0, $0.addingTimeInterval(1 / (2 * Double(room.hz))).timeIntervalSince(now())) } ?? 0
    room.sendTask = Task {
      if wait > 0 { try? await sleep(wait) }
      self.flushInput(room)
    }
  }

  /// A new ticket (the signed-in user changed), keeping every follow.
  func reconnect() {
    attempt = 0
    scheduleConnect(after: 0)
  }

  /// Foreground (true) or background (false): in the background the stream
  /// and the polls stop; back in the foreground everything refetches once.
  func setActive(_ isActive: Bool) {
    guard isActive != active else { return }
    active = isActive
    if isActive {
      for follow in follows.values { refetch(follow, poll: false) }
      for room in rooms.values { hello(room, poll: false) }
      attempt = 0
      scheduleConnect(after: 0)
    } else {
      cancelRun()
      setLive(false)
      for follow in follows.values { follow.pollTask?.cancel() }
      for room in rooms.values {
        room.pollTask?.cancel()
        room.gapTask?.cancel()
      }
    }
  }

  // MARK: - Follows

  private func add(key: String, path: String, on: String, ids: [String], id: UUID, subscriber: Subscriber) {
    if let follow = follows[key] {
      follow.subscribers[id] = subscriber
      if let value = follow.value { subscriber.send(value) }
      return
    }
    let follow = Follow(key: key, path: path, on: on, ids: ids)
    follow.subscribers[id] = subscriber
    follows[key] = follow
    order.append(key)
    setMode()
    refetch(follow, poll: false)
    scheduleConnect(after: 0)
  }

  private func remove(key: String, id: UUID) {
    guard let follow = follows[key] else { return }
    follow.subscribers[id] = nil
    if follow.subscribers.isEmpty { drop(follow, error: nil) }
  }

  private func drop(_ follow: Follow, error: Error?) {
    guard follows.removeValue(forKey: follow.key) != nil else { return }
    order.removeAll { $0 == follow.key }
    follow.listTask?.cancel()
    follow.pollTask?.cancel()
    for key in streamTopics.keys { streamTopics[key]?.remove(follow.key) }
    if let error {
      for subscriber in follow.subscribers.values { subscriber.fail(error) }
    }
    follow.subscribers = [:]
    // The open stream may keep the dropped follow's topics (harmless); the last follow closes it.
    if follows.isEmpty && rooms.isEmpty {
      cancelRun()
      setLive(false)
    }
  }

  // MARK: - Refetching

  private func refetch(_ follow: Follow, poll: Bool) {
    guard follows[follow.key] === follow, active else { return }
    if follow.inFlight {
      follow.dirty = true
      follow.dirtyIsPoll = poll
      return
    }
    follow.inFlight = true
    follow.lastFetch = now()
    if poll { counters.polls += 1 } else { counters.refetches += 1 }
    let path = follow.path
    Task {
      do {
        let data = try await get(path)
        self.fetched(follow, .success(data))
      } catch {
        self.fetched(follow, .failure(error))
      }
    }
  }

  private func fetched(_ follow: Follow, _ result: Result<Data, Error>) {
    follow.inFlight = false
    switch result {
    case let .success(data):
      follow.value = data
      for subscriber in follow.subscribers.values { subscriber.send(data) }
    case let .failure(error):
      if Self.drops(error) {
        drop(follow, error: error)
        return
      }
      print("[Live] GET \(follow.path.split(separator: "?").first ?? "") failed: \(error)")
    }
    if follow.dirty, follows[follow.key] === follow {
      follow.dirty = false
      refetch(follow, poll: follow.dirtyIsPoll)
    }
    schedulePoll(follow)
  }

  /// A 401 after a refresh, a 403 or a 404: the follow cannot be read any more.
  static func drops(_ error: Error) -> Bool {
    switch error as? ApiError {
    case .auth: true
    case let .validation(status, _): status == 404
    default: false
    }
  }

  /// A row topic (`:r:`, `:b`) refetches now; the table topic `:t` (lists,
  /// and rows followed by table past 20 topics) at most once a second per follow.
  private func signal(_ follow: Follow, topic: String) {
    if !topic.hasSuffix(":t") {
      refetch(follow, poll: false)
      return
    }
    guard follow.listTask == nil else { return }
    let wait = max(0, follow.lastFetch.addingTimeInterval(Self.listMinIntervalSeconds).timeIntervalSince(now()))
      + random() * Self.listJitterSeconds
    follow.listTask = Task {
      try? await sleep(wait)
      self.listDue(follow)
    }
  }

  private func listDue(_ follow: Follow) {
    follow.listTask = nil
    refetch(follow, poll: false)
  }

  private func covered(_ follow: Follow) -> Bool {
    streamTopics.values.contains { $0.contains(follow.key) }
  }

  private func schedulePoll(_ follow: Follow) {
    follow.pollTask?.cancel()
    follow.pollTask = nil
    guard active, follows[follow.key] === follow, !(isLive && covered(follow)) else { return }
    let wait = Self.pollSeconds - Self.pollJitterSeconds + random() * 2 * Self.pollJitterSeconds
    follow.pollTask = Task {
      do { try await sleep(wait) } catch { return }
      self.pollDue(follow)
    }
  }

  private func pollDue(_ follow: Follow) {
    follow.pollTask = nil
    refetch(follow, poll: true)
  }

  private func setLive(_ value: Bool) {
    isLive = value
    setMode()
  }

  private func setMode() {
    let mode: LiveMode = follows.isEmpty && rooms.isEmpty ? .idle : isLive ? .live : .polling
    guard mode != counters.mode else { return }
    counters.mode = mode
    let frames = counters.frames > 0 ? ", frames \(counters.frames)" : ""
    print("[Live] \(mode.rawValue) (polls \(counters.polls), refetches \(counters.refetches), signals \(counters.signals)\(frames))")
    for follow in follows.values { schedulePoll(follow) }
    for room in rooms.values { scheduleRoom(room) }
  }

  // MARK: - The stream

  private func retryRefused(_ mine: Int) {
    retryTask = nil
    guard mine == generation,
          follows.values.contains(where: { !covered($0) })
            || rooms.values.contains(where: { !$0.done && roomTopics[$0.topic] == nil })
    else { return }
    scheduleConnect(after: 0)
  }

  private func cancelRun() {
    generation += 1
    runTask?.cancel()
    runTask = nil
    retryTask?.cancel()
    retryTask = nil
    streamTopics = [:]
    roomTopics = [:]
  }

  private func scheduleConnect(after delay: TimeInterval) {
    cancelRun()
    setLive(false)
    guard active, !(follows.isEmpty && rooms.isEmpty) else { return }
    let mine = generation
    runTask = Task { await self.run(mine, initialDelay: delay) }
  }

  private func nextBackoff() -> TimeInterval {
    attempt += 1
    let ceiling = min(60, pow(2, Double(attempt - 1)))
    return ceiling / 2 + random() * ceiling / 2
  }

  /// The follows as the ticket asks for them: by table instead of by row when all topics would pass 20.
  private func plan() -> [(follow: Follow?, room: RoomFollow?, request: LiveFollowRequest, topics: [String])] {
    let list = order.compactMap { follows[$0] }
    let roomList = rooms.values.filter { !$0.done }.sorted { $0.key < $1.key }
    var topics = Set(roomList.map(\.topic))
    for follow in list {
      follow.ids.forEach { topics.insert("\(follow.on):r:\($0)") }
      topics.insert(follow.ids.isEmpty ? "\(follow.on):t" : "\(follow.on):b")
    }
    let byTable = topics.count > Self.maxTopics
    var planned: [(follow: Follow?, room: RoomFollow?, request: LiveFollowRequest, topics: [String])] = roomList.map {
      (nil, $0, LiveFollowRequest(room: $0.name, id: $0.id), [$0.topic])
    }
    for follow in list {
      if follow.ids.isEmpty || byTable {
        planned.append((follow, nil, LiveFollowRequest(path: follow.path, on: follow.on, ids: nil), ["\(follow.on):t"]))
      } else {
        planned.append((
          follow, nil, LiveFollowRequest(path: follow.path, on: follow.on, ids: follow.ids),
          follow.ids.map { "\(follow.on):r:\($0)" } + ["\(follow.on):b"]
        ))
      }
    }
    return planned
  }

  private func run(_ mine: Int, initialDelay: TimeInterval) async {
    var delay = initialDelay
    while mine == generation, !Task.isCancelled {
      if delay > 0 {
        do { try await sleep(delay) } catch { return }
        guard mine == generation else { return }
      }
      let planned = plan()
      guard !planned.isEmpty else { return }
      let answer: LiveTicketAnswer
      do {
        answer = try await ticket(planned.map(\.request))
      } catch {
        guard mine == generation else { return }
        print("[Live] the ticket failed (\(error)); polling, retrying with backoff")
        delay = nextBackoff()
        continue
      }
      guard mine == generation else { return }
      let refused = Set((answer.refused ?? []).map(\.index))
      for index in refused where index < planned.count {
        // Refused by its own GET (or a room's admit): the refetch or hello says why (and drops it on 403/404).
        if let follow = planned[index].follow { refetch(follow, poll: false) }
        if let room = planned[index].room { hello(room, poll: false) }
      }
      guard let url = answer.ticket?.url else {
        // Live is off (or nothing was admitted): poll, and ask again with a jittered
        // backoff (up to a minute), so a transient refusal never means polling until relaunch.
        delay = nextBackoff()
        continue
      }
      if !refused.isEmpty {
        // Follows refused for now (a 503, say) are polled; a later ticket admits them again.
        let wait = nextBackoff()
        retryTask = Task {
          try? await sleep(wait)
          self.retryRefused(mine)
        }
      }
      guard LiveClient.isStreamURLAllowed(url) else {
        print("[Live] refusing a ticket URL that is not https (or http to localhost); polling")
        return
      }
      var topics: [String: Set<String>] = [:]
      var onStream: [String: String] = [:]
      for (index, entry) in planned.enumerated() where !refused.contains(index) {
        if let room = entry.room { onStream[room.topic] = room.key }
        guard let follow = entry.follow else { continue }
        for topic in entry.topics { topics[topic, default: []].insert(follow.key) }
      }
      let connection: LiveConnection
      do {
        connection = try await open(url)
      } catch {
        guard mine == generation else { return }
        delay = nextBackoff()
        continue
      }
      guard mine == generation else { return }
      switch connection.status {
      case 200:
        streamTopics = topics
        roomTopics = onStream
        delay = await consume(connection, mine)
      case 401:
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
  private func consume(_ connection: LiveConnection, _ mine: Int) async -> TimeInterval {
    var parser = LiveSSEParser()
    var openedAt: Date?
    func settle() {
      if let openedAt, now().timeIntervalSince(openedAt) >= Self.stableSeconds { attempt = 0 }
      if mine == generation {
        streamTopics = [:]
        roomTopics = [:]
        setLive(false)
      }
    }
    do {
      for try await line in connection.lines {
        guard mine == generation else { return 0 }
        guard let message = try parser.feed(line) else { continue }
        switch message.event {
        case "ready":
          openedAt = now()
          let reconnected = opened
          opened = true
          setLive(true)
          // Connected or reconnected: anything missed meanwhile costs one refetch.
          for key in Set(streamTopics.values.flatMap { $0 }) {
            if let follow = follows[key], reconnected || follow.value != nil { refetch(follow, poll: false) }
          }
          // Rooms: frames come by themselves; a room without its schema says hello now.
          for key in roomTopics.values {
            guard let room = rooms[key] else { continue }
            if room.schema == nil { hello(room, poll: false) }
            scheduleRoom(room)
          }
        case "changed", "message", "resync":
          let topic = Self.topic(in: message.data)
          if let topic, let key = roomTopics[topic] {
            // A frame is the room's whole state; a resync needs nothing (the next frame is complete).
            if message.event == "message", let room = rooms[key], let frame = Self.frameData(in: message.data) {
              counters.frames += 1
              applyFrame(room, frame)
            }
            continue
          }
          counters.signals += 1
          guard let topic else { continue }
          for key in streamTopics[topic] ?? [] {
            if let follow = follows[key] { signal(follow, topic: topic) }
          }
        case "reconnect", "revoked":
          settle()
          return LiveClient.reconnectDelay(hintMs: parser.retryMs, random: random())
        default:
          continue
        }
      }
    } catch {
      // A dropped stream: back off below, polling meanwhile.
    }
    settle()
    let backoff = nextBackoff()
    return openedAt == nil ? backoff : max(backoff, LiveClient.reconnectDelay(hintMs: nil, random: random()))
  }

  private static func frameData(in data: String) -> String? {
    guard let bytes = data.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    else { return nil }
    return object["data"] as? String
  }

  // MARK: - Rooms

  private func addRoom(_ name: String, _ id: String, _ subscriberId: UUID, _ subscriber: RoomSubscriber) {
    let key = "\(name)\u{0}\(id)"
    if let room = rooms[key] {
      room.subscribers[subscriberId] = subscriber
      return
    }
    let room = RoomFollow(name: name, id: id)
    room.subscribers[subscriberId] = subscriber
    rooms[key] = room
    setMode()
    hello(room, poll: false)
    scheduleConnect(after: 0)
  }

  private func removeRoomSubscriber(_ name: String, _ id: String, _ subscriberId: UUID) {
    guard let room = rooms["\(name)\u{0}\(id)"] else { return }
    room.subscribers[subscriberId] = nil
    if room.subscribers.isEmpty { dropRoom(room, error: nil) }
  }

  private func roomPath(_ room: RoomFollow, _ verb: String? = nil) -> String {
    let base = "/api/_rooms/\(room.name)/\(room.id)"
    return verb.map { "\(base)/\($0)" } ?? base
  }

  /// The room's status, schema and latest frame: on subscribe, after a gap, and as the fallback poll.
  private func hello(_ room: RoomFollow, poll: Bool) {
    guard !room.done, !room.helloInFlight, rooms[room.key] === room else { return }
    guard poll || post != nil else {
      print("[Live] live.room needs LiveQueries(post:) (LiveQueries.shared passes it)")
      return
    }
    room.helloInFlight = true
    if poll { counters.polls += 1 }
    let path = poll ? roomPath(room) : roomPath(room, "hello")
    let get = get
    let post = post
    Task {
      do {
        let data = poll ? try await get(path) : try await post!(path, Data("{}".utf8))
        self.helloAnswered(room, .success(data))
      } catch {
        self.helloAnswered(room, .failure(error))
      }
    }
  }

  private func helloAnswered(_ room: RoomFollow, _ result: Result<Data, Error>) {
    room.helloInFlight = false
    switch result {
    case let .success(data):
      if let hello = try? JSONDecoder().decode(LiveRoomHello.self, from: data) { applyHello(room, hello) }
    case let .failure(error):
      if Self.drops(error) {
        dropRoom(room, error: error)
        return
      }
      print("[Live] room \(room.name) hello failed: \(error)")
    }
    scheduleRoom(room)
  }

  private func applyHello(_ room: RoomFollow, _ hello: LiveRoomHello) {
    if let schema = hello.schema { room.schema = schema }
    if hello.hz > 0 { room.hz = hello.hz }
    if let you = hello.you { room.you = you }
    room.status = LiveRoomStatus(rawValue: hello.status) ?? .live
    if let frame = hello.frame {
      applyFrame(room, frame)
    } else if room.status == .ended || room.status == .lost {
      deliver(room, RoomFrame(flags: 0, tick: room.lastTick, secondsLeft: 0, generation: room.lastGeneration, players: [], meta: [], events: []))
    }
    if room.status == .ended || room.status == .lost { finishRoom(room) }
  }

  private func applyFrame(_ room: RoomFollow, _ base64: String) {
    guard let schema = room.schema else {
      hello(room, poll: false)
      return
    }
    guard let frame = try? RoomFrames.decode(schema, base64: base64) else {
      print("[Live] room \(room.name): a frame did not decode")
      return
    }
    let ended = frame.flags & RoomFrames.flagEnded != 0
    if frame.generation == room.lastGeneration, frame.tick <= room.lastTick, !ended { return }
    if frame.generation != room.lastGeneration { room.meta = [:] }
    room.lastGeneration = frame.generation
    room.lastTick = frame.tick
    room.status = ended ? .ended : frame.flags & RoomFrames.flagEnding != 0 ? .ending : .live
    deliver(room, frame)
    if ended { finishRoom(room) } else { scheduleRoom(room) }
  }

  private func deliver(_ room: RoomFollow, _ frame: RoomFrame) {
    for entry in frame.meta {
      guard let slot = entry["slot"]?.number else { continue }
      var values = entry
      values["slot"] = nil
      room.meta[Int(slot)] = values
    }
    let players = frame.players.map { entry -> LiveRoomPlayer in
      let slot = Int(entry["slot"]?.number ?? 0)
      var fields = room.meta[slot] ?? [:]
      for (name, value) in entry where name != "slot" && name != "ackSeq" { fields[name] = value }
      return LiveRoomPlayer(slot: slot, ackSeq: Int(entry["ackSeq"]?.number ?? 0), fields: fields)
    }
    let you = room.you.flatMap { slot in players.first { $0.slot == slot } }
    if let you { room.unacked.removeAll { RoomFrames.isAcked($0.seq, by: you.ackSeq) } }
    let snapshot = LiveRoomSnapshot(
      status: room.status, tick: frame.tick, secondsLeft: frame.secondsLeft, generation: frame.generation,
      positionsOnly: frame.flags & RoomFrames.flagPositionsOnly != 0, players: players, events: frame.events,
      you: you, unacked: room.unacked)
    for subscriber in room.subscribers.values { subscriber.send(snapshot) }
  }

  /// Sends the latest input; never retried (the next input supersedes it).
  private func flushInput(_ room: RoomFollow) {
    room.sendTask = nil
    guard let post, let input = room.latest, !room.done else { return }
    room.latest = nil
    room.seq += 1
    room.lastSend = now()
    let seq = room.seq
    room.unacked.append((seq, input))
    if room.unacked.count > 64 { room.unacked.removeFirst() }
    var body = Data("{\"session\":\"\(room.session)\",\"seq\":\(seq),\"input\":".utf8)
    body.append(input)
    body.append(Data("}".utf8))
    let path = roomPath(room, "input")
    Task {
      do {
        _ = try await post(path, body)
        self.inputSent(room, nil)
      } catch {
        self.inputSent(room, error)
      }
    }
  }

  private func inputSent(_ room: RoomFollow, _ error: Error?) {
    guard let error else {
      if room.you == nil { hello(room, poll: false) } // learn this user's slot after the first input
      return
    }
    if Self.drops(error) {
      dropRoom(room, error: error)
    } else if case let .validation(status, _) = error as? ApiError, status == 409 || status == 410 {
      hello(room, poll: false)
    }
  }

  /// The gap check while the stream carries the room; otherwise the fallback poll at the room's hz.
  private func scheduleRoom(_ room: RoomFollow) {
    room.gapTask?.cancel()
    room.pollTask?.cancel()
    room.gapTask = nil
    room.pollTask = nil
    guard !room.done, active, rooms[room.key] === room else { return }
    if isLive, roomTopics[room.topic] != nil {
      room.notLiveSince = nil
      room.gapTask = Task {
        do { try await sleep(Self.roomGapSeconds) } catch { return }
        self.roomDue(room, poll: false)
      }
      return
    }
    // Not while a stream is still opening: the poll starts 2 s after the room lost (or never had) the stream.
    let since = room.notLiveSince ?? now()
    room.notLiveSince = since
    let wait = max(1 / Double(room.hz), since.addingTimeInterval(Self.roomGapSeconds).timeIntervalSince(now()))
    room.pollTask = Task {
      do { try await sleep(wait) } catch { return }
      self.roomDue(room, poll: true)
    }
  }

  private func roomDue(_ room: RoomFollow, poll: Bool) {
    if poll { room.pollTask = nil } else { room.gapTask = nil }
    hello(room, poll: poll)
  }

  private func finishRoom(_ room: RoomFollow) {
    room.done = true
    room.gapTask?.cancel()
    room.pollTask?.cancel()
    room.sendTask?.cancel()
    room.gapTask = nil
    room.pollTask = nil
    room.sendTask = nil
  }

  private func dropRoom(_ room: RoomFollow, error: Error?) {
    guard rooms.removeValue(forKey: room.key) != nil else { return }
    finishRoom(room)
    roomTopics[room.topic] = nil
    if let error {
      for subscriber in room.subscribers.values { subscriber.fail(error) }
    }
    room.subscribers = [:]
    if follows.isEmpty && rooms.isEmpty {
      cancelRun()
      setLive(false)
    } else {
      setMode()
    }
  }

  private static func topic(in data: String) -> String? {
    guard let bytes = data.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    else { return nil }
    return object["topic"] as? String
  }

  /// Opens the relay stream through `HttpTransport.stream` (no `Origin` header).
  @Sendable static func openStream(_ url: URL) async throws -> LiveConnection {
    var request = URLRequest(url: url)
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    let (bytes, http) = try await HttpTransport.shared.stream(request)
    let retryAfter = http.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
    guard http.statusCode == 200 else {
      bytes.task.cancel()
      return LiveConnection(status: http.statusCode, retryAfter: retryAfter, lines: AsyncThrowingStream { $0.finish() })
    }
    let lines = AsyncThrowingStream<String, Error> { continuation in
      let reader = Task {
        var splitter = LiveLineSplitter()
        do {
          for try await byte in bytes {
            if let line = try splitter.push(byte) { continuation.yield(line) }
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
