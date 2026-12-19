# Live updates

> **Game, cursors or anything moving (more than 1 update a second)? Do not
> poll for positions; use live updates.**
>
> 1. Declare the `LIVE` capability and a topic with `{ guests: true, data: true }`
>    in `Services/Live/LiveTopics.ts`.
> 2. Server: one snapshot per tick, `liveService.publishData({ key, resourceId }, state)`.
>    Never one publish per player: development allows 10 publishes a second.
> 3. Client: the `liveTicket` mutation, then `new EventSource(ticket.url)`
>    (web `useLive`; phones: "Live updates on iPhone and Android").
> 4. Clients send input to an HTTP endpoint that never publishes.
>
> Full recipe with code: "A real-time game: the recipe" below
> (`grep -n "real-time game" docs/live.md`).

Live updates are the default for anything that changes on another device:
pages follow **topics** instead of polling (polling is only the fallback
below). When a write commits, the
backend publishes to the topic; the platform's live relay tells every open
page following it, and the page refetches (or takes the rows it was sent).
Declare the `LIVE` capability in `repobot.deploy.json` to turn it on.

```ts
// 1. Declare the topic and who may follow it (Services/Live/LiveTopics.ts).
export const liveTopics: LiveTopicRegistry = {
    orders: liveTopic.accountData(), // the team's orders
}

// 2. After the write commits, publish.
await ordersService.placeOrder(request)
await liveService.publish({ key: "orders", accountId })

// 3. The page asks for a ticket and opens the stream it names.
//    mutation { liveTicket(input: { topics: [{ key: "orders" }] }) { url topics { key topic } } }
const stream = new EventSource(ticket.url)
stream.addEventListener("changed", () => refetchOrders())
```

## Who may follow what

Every topic declares one of the GraphQL gate's seven rules
(`docs/authorization.md`), in `firebase/functions/src/Services/Live/LiveTopics.ts`.
That file is yours: a kernel update never changes it. A key that is not
declared there is refused.

| Rule (`liveTopic.…`)      | Who gets a ticket                        | One topic per | `publishQuery` sends rows                                            |
| ------------------------- | ---------------------------------------- | ------------- | -------------------------------------------------------------------- |
| `publicField(reason)`     | any session (a guest one suffices)       | app           | see "Rows on app-wide topics"                                        |
| `workspaceShared(reason)` | signed-in callers (app-wide data only)   | app           | see "Rows on app-wide topics"                                        |
| `ownData()`               | that user                                | user          | only when the caller is that user, never operator-only fields        |
| `accountData()`           | the account's people (the team)          | account       | never: "changed" only                                                |
| `memberOnly(note, check)` | callers `check` admits for that resource | resource id   | never ("changed" only); `publishData` when declared `{ data: true }` |
| `stateless()`             | signed-in callers                        | app           | never: a signal                                                      |
| `operatorOnly()`          | operators (`OPERATOR_EMAILS`)            | app           | never: "changed" only                                                |

- `liveTicket` needs a session; a guest session suffices. Guests follow only
  `publicField` topics and topics declared `{ guests: true }`.
  `WORKSPACE_SHARED_ACCESS=operators` closes `workspaceShared` topics to
  everyone but operators, as it does the fields.
- A `memberOnly` topic names the service check that guards the resource
  (`async ({ resourceId, actor }) => { await projectService.getProjectForActor(resourceId, actor); return true }`).
  Only returning exactly `true` admits: `false`, `undefined`, `null`, any
  other value or a throw refuses, so a lookup that returns `undefined` for
  "not a member" is safe.
- Team and member topics never carry rows (a member topic declared
  `{ data: true }` carries `publishData` data only). Someone removed from a team may
  keep a stream for a few minutes, so those topics only say "changed" and the
  page refetches through the gate, which checks membership again.
- Never declare a person's or a team's data `workspaceShared` or
  `publicField`. `test/Live/LiveTopicRegistryTest.ts` pins the app-wide
  topics, so opening one is a deliberate change to that test too.

## Tickets: `liveTicket`

`liveTicket(input: { topics: [{ key, resourceId? }] })` checks every topic
for the caller and returns one ticket for the ones it admits (ask for 1 to
20). A topic refused on its own (undeclared, not for this user or for
guests, a wrong `resourceId`) is left out of `topics` and the rest stay
live; the request is refused only when every topic is, or with
`UNAUTHENTICATED` when the session has ended. The kernel clients log each
left-out topic once. It answers:

- `url`: the relay stream to open (`EventSource`), ticket included;
- `topics`: each granted key with its relay topic name (events carry it as
  `topic`); a requested topic missing here was refused;
- `expiresTime`: 60 seconds ahead. A ticket opens one stream once.

One user gets at most 10 tickets at once and 30 a minute after that
(`RESOURCE_EXHAUSTED`), counted per function instance. A page needs one per
(re)connect, so only a reconnect loop hits this. A guest session's ticket
is marked as a guest, so the relay counts it against the environment's
guest cap even though the guest has a user id.

The server builds the topic names from the verified caller, never from the
request: `orders:a:<accountId>`, `fills:u:<userId>`, `project:r:<id>`,
`board:app`. Ids are letters, digits, `_` and `-`. Operator topics (and
`workspaceShared` ones while `WORKSPACE_SHARED_ACCESS=operators`) are named
`<key>:op:<hash of OPERATOR_EMAILS>`: after the operator list or the access
mode changes (a redeploy), publishes go to the new name, and streams opened
under the old settings receive nothing more.

**Origin.** A browser ticket is bound to the request's `Origin` header, and
the relay opens it only for that page origin. A request with no `Origin`
(a native app) gets a native ticket, which the relay opens only for a request
without `Origin`; any session with a user gets one, guests included (a
guest's ticket is flagged as a guest, as in a browser). There is no wildcard.
The "no `Origin`" rule only keeps native tickets out of web pages (browsers
always send `Origin`). It does not prove the caller is your app: any HTTP
client can leave the header out. The ticket is what grants access, so treat
it as a bearer credential and never log it.

**Off.** `liveTicket` answers `null` when live updates are off (no `LIVE`
capability, or the sandbox). Pages then poll as before. Checks still run, so
an undeclared key fails in the sandbox too.

**Read-only tokens.** `liveTicket` is a mutation, so a read-only personal
access token cannot call it. Use a session or a token that may write.

## In the web app: `useLive`

The kernel's web app ships the client side (`web/app/src/Live/useLive.ts`
over the framework-free `createLiveClient` in `@base/core`), so a page never
writes its own `EventSource`:

```tsx
import { useLive } from "../Live/useLive"

// "changed" refetches every active Apollo query; poll only while live is down.
const { live } = useLive([{ key: "orders" }])
const orders = useQuery(ORDERS, { pollInterval: live ? 0 : 5000 })

useLive([{ key: "project", resourceId: projectId }], {
    onChanged: () => projectQuery.refetch(), // return the promise: refetches never overlap
})

useLive([{ key: "board" }], { onRows: ({ data }) => setBoard(data) }) // rows sent with the change
```

- **One stream per page.** Every `useLive` in the page shares one
  `EventSource`; the client asks `liveTicket` for the union of the topics
  (at most 20) and routes each event to the components following that topic.
  A new topic reopens the stream with a new ticket; the last follower leaving
  closes it.
- **Refetch on connect.** The first time the stream opens, and after every
  reconnect, followers get `onChanged` with `reason: "connected"` or
  `"reconnected"`, so changes missed while disconnected cost one refetch.
  A page therefore loads its data twice on open: its own first query, then
  the refetch on "connected". That is deliberate: it covers any change
  between the first query and the stream opening.
- **Refetches never overlap.** The default refetch, and an `onChanged` that
  returns its promise, run one at a time per topic: a "changed" that arrives
  during a refetch runs exactly one more when it settles, so the last move
  is never answered by a read that started before it.
- **`live` says when to poll.** `useLive` returns `{ live }`: true while the
  stream is open and carries every topic of that call; false while
  connecting, backing off after a drop, paused, off (`liveTicket` answered
  `null`), or when the server refused one of its topics. Poll only while it
  is false (`pollInterval: live ? 0 : 5000`): nothing loads twice while live
  works, and nothing goes stale when it does not. The client's `state()` is
  `"connecting"` again as soon as a stream drops.
- **Refusals are scoped and logged.** A topic the server refused gets no
  events and is logged once (`console.warn`); the page's other topics stay
  live. It is asked for again on the next reconnect (rotation, or a new
  topic). A refused or failed ticket request is logged once per message and
  retried with the backoff below.
- **A new user gets a new stream.** When the signed-in user changes in the
  tab (sign-out, another sign-in, guest to account) the stream is dropped
  and reopened with the new user's ticket at once, without waiting for the
  server's disconnect to reach the relay. A token refresh changes nothing.
- **Reconnects.** A ticket opens one stream once, so every reconnect fetches
  a new one. The relay's `reconnect` (rotation, deploys) and `revoked` (access
  changed) events reconnect after the relay's retry hint (1 to 10 s, sent as
  `retry:` and as `retryMs` in the event's data) plus up to 1 s of jitter, so
  a deploy's reconnects spread out. A ticket URL that is not `https` (or
  `http` to localhost) is refused and the client stays off. A refused or
  dropped stream backs off exponentially with jitter (1 s up to 60 s, reset
  only once a stream has stayed open for 30 s, so a stream that opens and
  drops at once keeps backing off); a stream that was open and drops waits
  at least 1 to 3 s, like a reconnect. A 401 (`ticket_expired`, `ticket_revoked`) fetches a
  new ticket at once and a 429 waits `Retry-After`, but a browser
  `EventSource` does not expose the HTTP status of a refused stream, so those
  two are honoured only with a transport whose error carries `status` and
  `retryAfterSeconds` (pass it as `createEventSource`); the default takes the
  backoff for any refusal.
- **Hidden tabs.** A tab hidden for five minutes closes its stream; showing
  it again reconnects and refetches. Shorter absences keep the stream.
- Handlers that throw are logged and never stop other followers.

## Live updates on iPhone and Android

Two cases. Either way the stream needs a session (a guest one suffices), the
topic declared in `LiveTopics.ts`, and a poll fallback: `liveTicket` answers
`null` where live is off, and then the screen polls.

**The kernel's `ios/` and `android/` apps:** use the shipped client, the
snippets under "In the iPhone and Android apps" below (`.live(...)` on a
SwiftUI view, `LiveEffect(...)` in Compose). Nothing to install.

**Your own native app** (a fresh Xcode or Gradle project, no kernel client):
the protocol is three steps, with no SDK. (1) POST the `liveTicket` mutation
with the session's bearer token (`docs/native-and-clients.md`, "Calling the
backend from a native app"); (2) open the `url` it returns as server-sent
events with no `Origin` header; (3) on `changed` refetch, and when the
stream closes (every 5 to 6 minutes, or `reconnect` / `revoked`) ask for a
new ticket: a ticket opens one stream once. `Backend.graphql` is that page's
helper (Kotlin: the same call returning the response body).

```swift
func follow(_ key: String, refetch: () async -> Void) async {
    while !Task.isCancelled {
        let query = #"mutation { liveTicket(input: { topics: [{ key: "\#(key)" }] }) { url } }"#
        let reply = try? await Backend.graphql(query)
        let ticket = ((reply?["data"] as? [String: Any])?["liveTicket"] as? [String: Any])?["url"] as? String
        if let ticket, ticket.hasPrefix("https://"), let url = URL(string: ticket),
           let (bytes, response) = try? await URLSession.shared.bytes(from: url), // no Origin header
           (response as? HTTPURLResponse)?.statusCode == 200 {
            await refetch() // on every open: covers what was missed
            do { for try await line in bytes.lines where line == "event: changed" { await refetch() } } catch {}
        } else {
            await refetch() // live is off or refused: poll
            try? await Task.sleep(for: .seconds(5))
        }
        try? await Task.sleep(for: .seconds(1)) // a stream ends after 5 to 6 min: loop for a new ticket
    }
}
```

```kotlin
suspend fun follow(key: String, refetch: suspend () -> Unit) = withContext(Dispatchers.IO) {
    while (isActive) {
        val query = """mutation { liveTicket(input: { topics: [{ key: "$key" }] }) { url } }"""
        val ticket = runCatching { // null: live is off or refused
            JSONObject(Backend.graphql(query)).getJSONObject("data").getJSONObject("liveTicket").getString("url")
        }.getOrNull()
        val stream = ticket?.takeIf { it.startsWith("https://") }?.let {
            runCatching { (URL(it).openConnection() as HttpURLConnection).apply { readTimeout = 60_000 } }.getOrNull() // no Origin header
        }
        if (runCatching { stream?.responseCode }.getOrNull() == 200) {
            refetch() // on every open: covers what was missed
            runCatching { stream!!.inputStream.bufferedReader().use { r ->
                while (isActive) { val line = r.readLine() ?: break; if (line == "event: changed") refetch() } } }
        } else { refetch(); delay(5_000) } // live is off or refused: poll
        stream?.disconnect()
        delay(1_000) // a stream ends after 5 to 6 min: loop for a new ticket
    }
}
```

Run it from a `.task { await follow("orders") { await load() } }` (Swift) or a
`LaunchedEffect` (Compose) that is cancelled when the screen goes away. Add
exponential backoff if the ticket call fails repeatedly. `message` events
carry rows (`data:` line, JSON), but only refetching on `changed` is needed.

## In the iPhone and Android apps

The native templates ship the same client (`ios/App/Live/`,
`android/app/src/main/kotlin/com/baseapp/android/live/`): one shared stream,
a new ticket on every reconnect, `connected`/`reconnected` on every open.
Native tickets need a session; a guest session is enough (guests follow the
same topics they could in a browser).

```swift
// SwiftUI: follows while the view is on screen; closes in the background.
// "fills" is liveTopic.ownData(): rows reach only this user.
FillsView(fills: fills)
    .live([LiveTopic(key: "fills")], isLive: $live) { event in
        switch event {
        case .rows(let rows): fills = (try? rows.decode(FillsPayload.self).fills) ?? fills
        case .changed, .connected, .reconnected: fills = (try? await api.fills()) ?? fills
        }
    }
```

```kotlin
// Compose: follows while the screen is started. A room is memberOnly:
// it only ever says "changed", so refetch.
LiveEffect(listOf(LiveTopic("room", resourceId = code)), onLive = { live = it }) { room = api.room(code) }
```

- **Handlers may await, and never overlap.** The `.live` handler is `async`
  and `LiveEffect`'s suspends: write the refetch inline (no `Task { }`).
  While one runs, new events wait, only the newest per topic, and run once
  it returns, so the last change is never lost and an older response never
  lands after a newer one. Outside the helpers use `LiveEventQueue` (iOS)
  or `.coalescePerTopic()` (Android) on `LiveClient.shared.follow(...)`.
- **Live state.** `isLive` (iOS) / `onLive` (Android) is true while the
  stream is open and carries every topic; poll only while it is false.
  `LiveClient.shared.observe(topics)` delivers the same as `.live(Bool)` /
  `LiveUpdate.Live` alongside the events.
- **Refusals** are scoped and logged once, as on the web; a failed ticket
  request is logged once per message and retried with the backoff.

Rows arrive only on `publicField`, `workspaceShared` and `ownData` topics
(see the table above). Team, member (`memberOnly`, such as rooms) and
operator topics deliver "changed" for now: refetch.

- `LiveClient.shared.follow(topics)` (an `AsyncStream` on iOS, a `Flow` on
  Android) is the same thing without the view helper.
- The transport is `URLSession.bytes` on iOS and OkHttp on Android: no new
  dependency. Native code sees the HTTP status, so a 401 fetches a new ticket
  at once (then backs off if it repeats) and a 429 waits `Retry-After`.
- `reconnect` / `revoked` wait the relay's `retry:` hint (clamped to 1 to
  10 s) plus up to 1 s of jitter. A line or one event's data over 256 KB
  drops the stream (it reconnects), so a broken stream cannot grow memory.
  The backoff resets only after a stream stays open 30 s, as on the web.
- An Android follower that falls behind keeps the newest 64 events (the
  oldest are dropped), as on iOS.
- `liveTicket` answering `null`, or a stream URL that is not `https` (or
  `http` to localhost), leaves the client inert.
- **Signing out.** Signing out in the app calls `LiveClient.shared.stop()`
  (`AuthComponent.signOut`), which closes the stream at once; the next
  follow (the next signed-in screen) or the return to the foreground opens
  a new one with the new user's ticket. With no session at all, or an HTTP
  401 from the API, the client also stops. A session that ended on the
  server (revoked elsewhere) while the app still holds its access token is
  not detected yet: `liveTicket` refuses it with a GraphQL
  `UNAUTHENTICATED`, which the native GraphQL clients report as an ordinary
  error, so the live client logs it once and retries with the backoff (at
  most once a minute) until the access token expires (up to an hour). A
  later contract version maps it to "signed out".
- The client code is kernel-owned and refresh-managed. The `liveTicket`
  operation (`ios/ApolloGraphql/Operations/Live/LiveTicket.graphql`,
  `android/app/src/main/graphql/Live/LiveTicket.graphql`), its methods on
  the GraphQL clients and the line in `Components.swift` / `AppComponents.kt`
  that hands the client its tickets are app-owned: they arrive with
  `spaceboy kernel upgrade` (contract v16). Until then the client is inert.

## Publishing

Publish **after** the write commits, never inside the transaction:

- `liveService.publish({ key, userId | accountId | resourceId })` sends
  "changed". Pass exactly the id the topic's rule is scoped by
  (`ownData`: `userId`, `accountId`, `memberOnly`: `resourceId`, app-wide:
  none); anything else throws, as does an undeclared key.
- `liveService.publishQuery(context, topic, query, variables?)` runs a
  GraphQL query through the same gate and sends the result with the change
  where every follower may read it (below). Otherwise, and for errors,
  mutations or results over 16 KB, it sends "changed".

### Rows on app-wide topics

On `publicField` and `workspaceShared` topics the query **never runs as the
publisher**. It runs as no one in particular: with no session on a
`publicField` topic; otherwise as a signed-in caller with no user, account,
email or operator role, and as a guest when the topic admits guests. Rows go
out only when all of these hold, and otherwise "changed" does:

- every root field is `publicField` (for a `publicField` topic) or
  `publicField`/`workspaceShared` (for a `workspaceShared` topic);
- the query has no arguments and declares no variables;
- it runs without errors as that neutral caller. A field whose answer
  depends on who asks (`cfoClients`, anything calling `requireUserId`) fails
  and falls back to "changed"; a field closed to guests fails on a guest
  topic.

**Never publish a field whose argument is its access check as rows**, for
example `checkoutSession(id)`, where knowing the id is what grants access.
The no-arguments rule refuses such queries; do not work around it by baking
the id into a field of your own.

### Rows on a user's own topic

On an `ownData` topic the query runs as the caller, and rows go out only
when the caller is the topic's user and no root field is operator-only (a
user's streams may be held by a token that is not an operator token).

### Data many times a second: `publishData` (games, cursors)

`liveService.publishData(ref, data)` sends `data` as is, with no query and
no refetch: for state the server computes several times a second. It works
on `publicField` topics and on `memberOnly` topics declared
`{ data: true }`; any other topic throws. Data over 16 KB (8 KB on free
development), or data that cannot be serialised (a `bigint`, a cycle), goes
out as "changed" with a warning.

```ts
// Services/Live/LiveTopics.ts: one topic per match, for its players (guests too).
export const liveTopics: LiveTopicRegistry = {
    match: liveTopic.memberOnly(
        "matchService.isPlayer: the match's players",
        async ({ resourceId, actor }) => await matchService.isPlayer(resourceId, actor),
        { guests: true, data: true },
    ),
}
```

```ts
// Each tick of the match loop: one snapshot for everyone in the match.
await liveService.publishData({ key: "match", resourceId: matchId }, { tick, players, bots, tags })
```

**Every follower receives the whole snapshot.** Build it from named fields
(ids, positions, scores), never by spreading database rows into it, and
put nothing in it that a player must not see. Keep it well under 8 KB:
fixed-size numbers, and clamp anything a player typed (names) to a few
characters, so no player can push it over the cap (it would then go out
as "changed" and every client would refetch). Declare `data: true` only
for data every past member may see: someone the check would now refuse
keeps an open stream until its forced reconnect (5 to 6 minutes); call
`liveService.disconnectUser(userId)` when you remove a player.

Hidden state (a hand of cards, fog of war) goes on a second topic per
player, keyed by match and player, whose check admits only that player:

```ts
export const liveTopics: LiveTopicRegistry = {
    // match: as above.
    // resourceId is `${matchId}-${userId}`; only that user is admitted. Ids
    // contain "-", so never split on it: strip the caller's own id from the
    // end, and what is left is the matchId.
    hand: liveTopic.memberOnly(
        "matchService.isPlayer: one player's own view of a match",
        async ({ resourceId, actor }) => {
            const suffix = `-${actor.userId}`
            if (!resourceId.endsWith(suffix)) return false
            return await matchService.isPlayer(resourceId.slice(0, -suffix.length), actor)
        },
        { guests: true, data: true },
    ),
}
```

### A real-time game: the recipe

Measured on the development platform on 16 Dec 2026 with 6 followers:
publish to receive inside the region p50 23 ms, p95 about 40 ms; a 180 s
loop at 10 Hz delivered 1,800 of 1,800 ticks to every follower, none late.

1. **Clients send input to an HTTP endpoint** (`spaceboy add endpoint game`),
   not GraphQL: `POST /matches/:id/input` with position, aim and shots, at
   the client's frame budget (10 to 20 a second). The endpoint checks the
   player (the Bearer session, `principalService`), clamps speed, stores the
   latest input (an upsert per player: 120 a second measured p50 5 ms,
   p99 20 ms) and answers. It never publishes.
2. **One request runs the match.** `POST /matches/:id/run` holds the match
   loop for its length: each tick it reads the inputs, moves the bots,
   decides hits (server-authoritative), writes the results and sends **one**
   snapshot with `publishData`. Give that endpoint
   `lazyOnRequest({ cors: true, timeoutSeconds: 300 }, ...)` in
   `src/index.ts`: the default 60 s ends a 3-minute match. The loop keeps
   its CPU while the request is open and keeps running when the caller
   disconnects (measured), so the Play handler starts it with a `fetch` it
   abandons after about a second. Guard it, because anyone can post to it:
    - **Who may start it:** only a signed-in caller (`principalService`) who
      is a player of an existing match in the `waiting` state, at most a few
      starts a minute per user; never a match id the caller made up.
    - **Once per match:** claim it first (`INSERT ... ON CONFLICT DO NOTHING`
      on a `match_runs` row) so a second call answers at once. If the
      instance restarts, the claim row's age tells the next Play call to
      start a new run.
    - **Bounded:** cap the matches running at once per environment (one or
      two on free development, see the budget below); the loop ends at a
      fixed deadline (the match length) and early when no input has arrived
      for 15 seconds.
    - **By the clock:** tick on a fixed schedule and do not wait for the
      publish (a relay call can take up to 3 s during a relay deploy); skip a
      snapshot while the previous one is still in flight.
3. **Clients follow the match topic** and render from the snapshots,
   interpolating between ticks; their own player moves locally and is
   corrected by the server's position. Give `useLive` an `onRows` handler
   and an empty `onChanged`: without them every snapshot refetches every
   active query.

```tsx
import { useLive } from "../Live/useLive"

// Inside the match screen: apply each snapshot; never refetch per tick.
useLive([{ key: "match", resourceId: matchId }], {
    onRows: ({ data }) => applySnapshot(data as MatchSnapshot),
    onChanged: () => {},
})
```

Budget one publish per tick per match: free development allows 10 a
second per environment (one match at 10 Hz, or two at 5 Hz) and 64 KB a
second of fan-out (data size times followers: a 1 KB snapshot to 6
players at 10 Hz is 60 KB); a published environment allows 60 a second (120 a second
across all of an account's published environments) and 1 MB a second. Each
frame counts at least 256 bytes against the byte budgets, however small. Never publish per player per frame: fan-out bytes multiply
with every publish, clients see the players from different moments (torn
state), and 6 players at 10 Hz is 60 publishes a second, of which the
relay refused two thirds (`publish_rate_limited`, measured).

Work that publishes on a timer for as long as the app runs (a market tick
every second) belongs in the background worker (`docs/worker.md`), which
runs the environment's runtime settings, `LIVE_*` included. A match that
lasts minutes and starts when people play does not need it.

Relay failures are logged and never thrown: the write already committed,
and pages refetch when they reconnect. A failed publish is a warning (over a
limit, a throttled error: see the limits below). A page refetches once on every
(re)connect anyway, so a missed event costs one refetch, not stale data.

## Streams close when access changes

The kernel asks the relay to close a user's streams on sign-out, session
revocation, personal access token revocation, joining, leaving or being
removed from an account, account role changes, and project membership
changes. The page reconnects through `liveTicket`, which applies the rules
again. Do the same (`liveService.disconnectUser(userId)`) when your own
membership tables change.

The disconnect runs in the background: sign-out and membership changes
answer without waiting for the relay. One the relay refuses for a limit
(429), fails on (5xx, including 503 `relay_draining` during a relay
deploy) or cannot be reached for is retried up to four attempts in all,
honouring `Retry-After` up to 2 s. If every attempt fails,
`[Live] disconnect failed after 4 attempts` is logged at error level. The user's open streams then stay open until their forced
reconnect (at most 6 minutes), when `liveTicket` checks them again. The
relay never refuses a valid disconnect for a rate limit. A relay restart
forgets recent disconnects: a ticket minted up to 65 seconds before a
disconnect can then open one stream on the new relay (the platform's live
updates page has the exact bounds).

Ended sessions get no new tickets. A built-in sign-in access token stays
valid for GraphQL for up to 60 minutes after sign-out or session
revocation, but `liveTicket` also checks that the token's session (its
`sid`) is still live: one lookup per ticket. A signed-out or revoked
session, or a token without a session id, is refused with
`UNAUTHENTICATED`, which the web client treats as "sign in again" (it signs
the page out, so the live client stops). Personal access tokens are checked
on every request and stop at once; platform test sessions (development
only) have no sign-in session to check.

**The bound, after a sign-out or session revocation.** No new ticket, at
once. A stream already open closes when the relay gets the disconnect
(normally well under a second), and at the latest at its forced reconnect,
at most 6 minutes after it opened, because reconnecting needs a new ticket.
A ticket minted in the last 60 seconds before the sign-out is refused by
the relay's cutoff; only if the relay restarts in that minute can it open
one stream, which the same 6-minute rotation ends. Access tokens stay valid
for GraphQL for up to 60 minutes; that is the sign-in's own bound
(`docs/auth.md`), not a live-updates one.

## The stream

Events: `ready`, `changed` (`{ topic }`), `message` (`{ topic, data }`),
`reconnect`, `revoked`, and a heartbeat comment (`: hb`) every 15 seconds on
a quiet stream (treat 60 s of silence as a dead stream). The relay closes
each stream after 5 to 6 minutes; ask for a new ticket and reconnect.

Limits per environment: free development 20 streams, 10 publishes a second
(bursts of 20), data at most 8 KB; published 300 streams, 60 publishes a
second (120 a second per account), 16 KB. Publish on change, not per frame; a game publishes one snapshot per tick (above). Over a limit the relay
refuses the publish and the kernel logs `[Live] publish_rate_limited` (or
`fanout_budget_exceeded`) as an error, at most once a minute; data over the
cap is sent as "changed" instead. Once the relay has refused data over 8 KB
(a free development environment), the kernel sends larger data as
"changed" straight away for 10 minutes rather than posting it first, and
warns about it at most once a minute.

**Other clients** (React Native, Flutter, a game engine): call `liveTicket`,
open `url` (only over `https`) as server-sent events with no `Origin`
header, handle the events above, and on every close fetch a new ticket
(`reconnect` / `revoked`: after the `retry:` hint, 1 to 10 s, plus jitter;
401: at once; 429: after `Retry-After`; otherwise back off, resetting only
after a stream stays up for a while). A requested topic missing from the
answer's `topics` was refused: log it. Bound the line buffer; the relay
never sends a line over 20 KB.

## Configuration

The platform stages three values for an environment that declares `LIVE`
(`env.manifest.json`): `LIVE_URL`, `LIVE_PUBLISH_KEY` and `LIVE_TICKET_KEY`.
`LIVE_PUBLISH_KEY` is `lp1.…` or, after the platform rotated this
environment's keys, `lp2.<slug>.<epoch>.…`; tickets then name the epoch.
Any of them missing or malformed means live updates are off: `liveTicket`
answers `null`, and publishes and disconnects do nothing. Both keys stay on
the server. Tests run with a recording fake
(`setLiveRelayWrapperForTests(new FakeLiveRelayWrapper())`) and their own
registry (`setLiveTopicsForTests`); see `test/Live/LiveTest.ts`.
