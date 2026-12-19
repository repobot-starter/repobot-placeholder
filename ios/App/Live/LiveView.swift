import SwiftUI

extension View {
  /// Follows live topics while the view is on screen (docs/live.md):
  ///
  ///     // "fills" is liveTopic.ownData(): rows reach only this user.
  ///     FillsView(fills: fills)
  ///       .live([LiveTopic(key: "fills")]) { event in
  ///         switch event {
  ///         case .rows(let rows): fills = (try? rows.decode(FillsPayload.self).fills) ?? fills
  ///         case .changed, .connected, .reconnected: fills = (try? await api.fills()) ?? fills
  ///         }
  ///       }
  ///
  ///     // A room is memberOnly: it only ever says "changed", so refetch.
  ///     // Poll only while live is down.
  ///     ArenaView(room: room)
  ///       .live([LiveTopic(key: "room", resourceId: code)], isLive: $live) { _ in
  ///         if let latest = try? await api.room(code) { room = latest }
  ///       }
  ///
  /// `perform` may await (a refetch): calls never overlap, and an event that
  /// arrives while one runs is kept (the newest per topic) and run once it
  /// settles, so the last change is never lost or overtaken by an older read.
  /// `isLive` is true while the stream is open and carries every topic: poll
  /// only while it is false.
  ///
  /// Rows arrive only on publicField, workspaceShared and ownData topics;
  /// team (accountData), member (memberOnly, such as rooms) and operator
  /// topics deliver `.changed` for now. `.connected` / `.reconnected` arrive
  /// on every (re)open, including the return from the background: refetch
  /// once. When live updates are off (`liveTicket` returns nil) nothing
  /// arrives and `isLive` stays false.
  func live(
    _ topics: [LiveTopic],
    client: LiveClient = .shared,
    isLive: Binding<Bool>? = nil,
    perform: @escaping @MainActor (LiveEvent) async -> Void
  ) -> some View {
    modifier(LiveModifier(topics: topics, client: client, isLive: isLive, perform: perform))
  }
}

private struct LiveModifier: ViewModifier {
  let topics: [LiveTopic]
  let client: LiveClient
  let isLive: Binding<Bool>?
  let perform: @MainActor (LiveEvent) async -> Void
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    content
      .task(id: topics) {
        let queue = LiveEventQueue(perform)
        let updates = await client.observe(topics)
        for await update in updates {
          switch update {
          case let .live(value): isLive?.wrappedValue = value
          case let .event(event): queue.submit(event)
          }
        }
        queue.cancel()
        isLive?.wrappedValue = false
      }
      .onChange(of: scenePhase) { _, phase in
        // Close in the background (iOS kills the socket there anyway); reopen
        // and refetch when the app is back.
        Task { await client.setActive(phase != .background) }
      }
  }
}

/// Runs a (possibly async) live handler one event at a time. While it runs,
/// new events wait, only the newest per topic (`.connected` / `.reconnected`
/// share one slot), so a burst of changes costs one more refetch, never a
/// lost one, and an older read never lands after a newer one. `.live(...)`
/// uses it; use it with `LiveClient.shared.follow(...)` outside a view.
@MainActor
final class LiveEventQueue {
  private let perform: @MainActor (LiveEvent) async -> Void
  private var pending: [String: LiveEvent] = [:]
  private var order: [String] = []
  private var worker: Task<Void, Never>?

  init(_ perform: @escaping @MainActor (LiveEvent) async -> Void) {
    self.perform = perform
  }

  func submit(_ event: LiveEvent) {
    let key = Self.slot(of: event)
    if pending.updateValue(event, forKey: key) == nil {
      order.append(key)
    }
    guard worker == nil else { return }
    worker = Task { @MainActor [weak self] in
      while let queue = self, !Task.isCancelled, let next = queue.takeNext() {
        await queue.perform(next)
      }
      self?.worker = nil
    }
  }

  /// Stops after the handler in progress; drops what was waiting.
  func cancel() {
    worker?.cancel()
    worker = nil
    pending = [:]
    order = []
  }

  private func takeNext() -> LiveEvent? {
    guard !order.isEmpty else { return nil }
    let key = order.removeFirst()
    return pending.removeValue(forKey: key)
  }

  private static func slot(of event: LiveEvent) -> String {
    switch event {
    case .connected, .reconnected:
      return "open"
    case let .changed(topic):
      return "topic:\(topic.key)\u{0}\(topic.resourceId ?? "")"
    case let .rows(rows):
      return "topic:\(rows.topic.key)\u{0}\(rows.topic.resourceId ?? "")"
    }
  }
}
