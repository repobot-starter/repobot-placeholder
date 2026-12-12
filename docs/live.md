# Live updates

Pages follow **topics** instead of polling. When a write commits, the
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

| Rule (`liveTopic.…`)      | Who gets a ticket                        | One topic per | `publishQuery` sends rows                                     |
| ------------------------- | ---------------------------------------- | ------------- | ------------------------------------------------------------- |
| `publicField(reason)`     | any session (a guest one suffices)       | app           | see "Rows on app-wide topics"                                 |
| `workspaceShared(reason)` | signed-in callers (app-wide data only)   | app           | see "Rows on app-wide topics"                                 |
| `ownData()`               | that user                                | user          | only when the caller is that user, never operator-only fields |
| `accountData()`           | the account's people (the team)          | account       | never: "changed" only                                         |
| `memberOnly(note, check)` | callers `check` admits for that resource | resource id   | never: "changed" only                                         |
| `stateless()`             | signed-in callers                        | app           | never: a signal                                               |
| `operatorOnly()`          | operators (`OPERATOR_EMAILS`)            | app           | never: "changed" only                                         |

- `liveTicket` needs a session; a guest session suffices. Guests follow only
  `publicField` topics and topics declared `{ guests: true }`.
  `WORKSPACE_SHARED_ACCESS=operators` closes `workspaceShared` topics to
  everyone but operators, as it does the fields.
- A `memberOnly` topic names the service check that guards the resource
  (`async ({ resourceId, actor }) => { await projectService.getProjectForActor(resourceId, actor); return true }`).
  Only returning exactly `true` admits: `false`, `undefined`, `null`, any
  other value or a throw refuses, so a lookup that returns `undefined` for
  "not a member" is safe.
- Team and member topics never carry rows. Someone removed from a team may
  keep a stream for a few minutes, so those topics only say "changed" and the
  page refetches through the gate, which checks membership again.
- Never declare a person's or a team's data `workspaceShared` or
  `publicField`. `test/Live/LiveTopicRegistryTest.ts` pins the app-wide
  topics, so opening one is a deliberate change to that test too.

## Tickets: `liveTicket`

`liveTicket(input: { topics: [{ key, resourceId? }] })` checks every topic
for the caller and returns one ticket for all of them (1 to 20; the whole
request is refused if one is). It answers:

- `url`: the relay stream to open (`EventSource`), ticket included;
- `topics`: each key with its relay topic name (events carry it as `topic`);
- `expiresTime`: 60 seconds ahead. A ticket opens one stream once.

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
without `Origin`; only a signed-in user gets one. There is no wildcard.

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

useLive([{ key: "orders" }]) // "changed" refetches every active Apollo query

useLive([{ key: "project", resourceId: projectId }], {
    onChanged: () => void projectQuery.refetch(), // refetch only what this page shows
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
- **Inert when off.** If `liveTicket` answers `null` the client makes no more
  requests and nothing is opened: keep your normal fetching (and any polling)
  as the fallback, and use `useLive` only to refetch sooner.
- **Reconnects.** A ticket opens one stream once, so every reconnect fetches
  a new one. The relay's `reconnect` (rotation, deploys) and `revoked` (access
  changed) events reconnect within about two seconds, jittered. A refused or
  dropped stream backs off exponentially with jitter (1 s up to 60 s, reset
  once a stream opens). A 401 (`ticket_expired`, `ticket_revoked`) fetches a
  new ticket at once and a 429 waits `Retry-After`, but a browser
  `EventSource` does not expose the HTTP status of a refused stream, so those
  two are honoured only with a transport whose error carries `status` and
  `retryAfterSeconds` (pass it as `createEventSource`); the default takes the
  backoff for any refusal.
- **Hidden tabs.** A tab hidden for five minutes closes its stream; showing
  it again reconnects and refetches. Shorter absences keep the stream.
- Handlers that throw are logged and never stop other followers.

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

Relay failures are logged and never thrown: the write already committed,
and pages refetch when they reconnect. A page refetches once on every
(re)connect anyway, so a missed event costs one refetch, not stale data.

## Streams close when access changes

The kernel asks the relay to close a user's streams on sign-out, session
revocation, personal access token revocation, joining, leaving or being
removed from an account, account role changes, and project membership
changes. The page reconnects through `liveTicket`, which applies the rules
again. Do the same (`liveService.disconnectUser(userId)`) when your own
membership tables change.

This re-applies the rules for honest clients; it is not a credential kill.
A built-in sign-in access token stays valid for up to 60 minutes after
sign-out or session revocation (the same as for any GraphQL call), so whoever
holds one can ask for new tickets until it expires. Personal access tokens
are checked on every request and stop at once.

## The stream

Events: `ready`, `changed` (`{ topic }`), `message` (`{ topic, data }`),
`reconnect`, `revoked`, and a heartbeat every 25 seconds. The relay closes
each stream after 12 to 15 minutes; ask for a new ticket and reconnect.
Free development environments receive "changed" only.

## Configuration

The platform stages three values for an environment that declares `LIVE`
(`env.manifest.json`): `LIVE_URL`, `LIVE_PUBLISH_KEY` and `LIVE_TICKET_KEY`.
Any of them missing or malformed means live updates are off: `liveTicket`
answers `null`, and publishes and disconnects do nothing. Both keys stay on
the server. Tests run with a recording fake
(`setLiveRelayWrapperForTests(new FakeLiveRelayWrapper())`) and their own
registry (`setLiveTopicsForTests`); see `test/Live/LiveTest.ts`.
