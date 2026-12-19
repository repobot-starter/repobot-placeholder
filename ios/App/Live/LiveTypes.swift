import Foundation

// Live updates (docs/live.md): the app follows declared topics through the
// platform's relay instead of polling. Kernel-owned and refresh-managed; the
// app calls `.live(...)` (LiveView.swift) or `LiveClient.shared.follow(...)`.

/// A topic to follow: a key declared in the backend's
/// Services/Live/LiveTopics.ts, plus the resource for memberOnly topics.
struct LiveTopic: Hashable, Sendable {
  let key: String
  let resourceId: String?

  init(key: String, resourceId: String? = nil) {
    self.key = key
    self.resourceId = resourceId
  }
}

/// One topic the server granted, with the relay's name for it (events carry
/// that name as `topic`).
struct LiveTopicGrant: Hashable, Sendable {
  let key: String
  let resourceId: String?
  let topic: String

  var liveTopic: LiveTopic { LiveTopic(key: key, resourceId: resourceId) }
}

/// What `liveTicket` returns: the stream URL (the single-use ticket is in it)
/// and the granted topics.
struct LiveTicketGrant: Sendable {
  let url: URL
  let topics: [LiveTopicGrant]
}

/// Asks the app's backend for one ticket covering `topics` (the `liveTicket`
/// mutation). Returns nil when live updates are off for the app; the client
/// then stays inert and the app keeps its own refresh.
typealias LiveTicketProvider = @Sendable ([LiveTopic]) async throws -> LiveTicketGrant?

enum LiveClientError: Error, Equatable {
  /// No session (a guest session is enough): native tickets need one. The
  /// client stops until the next follow or return to the foreground.
  case signedOut
}

/// Rows the backend sent with a change (`liveService.publishQuery`), as JSON.
struct LiveRows: Sendable {
  let topic: LiveTopic
  let json: Data

  func decode<T: Decodable>(_ type: T.Type, decoder: JSONDecoder = JSONDecoder()) throws -> T {
    try decoder.decode(type, from: json)
  }
}

enum LiveEvent: Sendable {
  /// The stream opened: refetch once.
  case connected
  /// The stream opened again after a drop, a relay rotation or a return to the
  /// foreground: anything missed meanwhile needs one refetch.
  case reconnected
  /// The server says this topic changed: refetch it.
  case changed(LiveTopic)
  /// The new state arrived with the event.
  case rows(LiveRows)
}

/// What `LiveClient.observe(_:)` delivers: the events of `follow(_:)`, plus
/// whether live updates currently cover the follower's topics.
enum LiveUpdate: Sendable {
  case event(LiveEvent)
  /// True while the stream is open and carries every followed topic; false
  /// while it is down, paused, off, signed out or refused a topic. Poll only
  /// while it is false.
  case live(Bool)
}

enum LiveClientState: Equatable, Sendable {
  case idle
  case connecting
  case open
  /// In the background: closed until the app is active again.
  case paused
  /// `liveTicket` returned nil: live updates are off for this app.
  case off
  case signedOut
}
