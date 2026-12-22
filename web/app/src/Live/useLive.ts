import { gql } from "@apollo/client"
import {
    coalesceLatest,
    createLiveClient,
    liveTicketWithSessionRetry,
    reconnectOnUserChange,
    type LiveChangedEvent,
    type LiveClient,
    type LiveRowsEvent,
    type LiveTicket,
    type LiveTopicRef,
} from "@base/core"
import { useEffect, useRef, useState } from "react"
import { runtime } from "../Config/Runtime"

// Live updates (docs/live.md): follow topics instead of polling. The
// transport is the framework-free client in @base/core (web/core/src/Live/);
// this file binds it to the app's Apollo client and to React.

const LIVE_TICKET = gql`
    mutation LiveTicket($input: LiveTicketInput!) {
        liveTicket(input: $input) {
            url
            topics {
                key
                resourceId
                topic
            }
        }
    }
`

async function requestLiveTicket(topics: LiveTopicRef[]): Promise<LiveTicket | null> {
    const result = await runtime.apolloClient.mutate<{ liveTicket: LiveTicket | null }>({
        mutation: LIVE_TICKET,
        variables: { input: { topics } },
        // A refused ticket is retried quietly; it is not a user-facing error.
        // UNAUTHENTICATED is handled below (refresh once, then sign out).
        context: { suppressGlobalError: true, unauthenticatedHandledByCaller: true },
        fetchPolicy: "no-cache",
    })
    return result.data?.liveTicket ?? null
}

// An ended session (signed out, revoked) gets no ticket: one forced session
// refresh and retry, then the page signs out, which stops the stream.
const fetchLiveTicket = liveTicketWithSessionRetry({
    request: requestLiveTicket,
    refreshSession: runtime.authClient.refreshSession?.bind(runtime.authClient),
    signOut: () => runtime.authClient.signOut(),
})

let sharedClient: LiveClient | undefined

/** The page's one live client (one EventSource however many components follow topics). */
export function getLiveClient(): LiveClient {
    if (sharedClient === undefined) {
        const client = createLiveClient({ fetchTicket: fetchLiveTicket })
        sharedClient = client
        // A stream belongs to the user whose ticket opened it: a new user
        // (or sign-out) in this tab gets a new stream at once, without
        // waiting for the server's disconnect to reach the relay.
        reconnectOnUserChange({
            client,
            onAuthStateChange: (callback) => runtime.authClient.onAuthStateChange(callback),
            getToken: () => runtime.authClient.getToken(),
        })
    }
    return sharedClient
}

/**
 * Refetches every query on screen: the default reaction to "changed". Never
 * overlaps itself: a change during a refetch runs exactly one more refetch
 * when it settles, so the last change is never answered by a read that
 * started before it.
 */
export const refetchActiveQueries: () => void = coalesceLatest(() =>
    runtime.apolloClient.refetchQueries({ include: "active" }),
)

export interface UseLiveResult {
    /**
     * True while the stream is open and carries every topic of this call.
     * Poll only while it is false: `pollInterval: live ? 0 : 5000`.
     */
    live: boolean
}

export interface UseLiveOptions {
    /**
     * Something changed (or the stream just (re)connected and anything missed
     * needs one refetch): refetch what the page shows. Default: refetch every
     * active Apollo query. Pass your own to refetch only some, or to do
     * something else. Return the refetch's promise (`() => query.refetch()`)
     * and calls for the same topic never overlap: a change during a refetch
     * runs one more when it settles, so the last change is never lost.
     */
    onChanged?: (event: LiveChangedEvent) => unknown
    /**
     * The publisher sent the new rows with the change (publishQuery on an
     * app-wide or own topic): use them instead of refetching. Without it
     * those events call onChanged.
     */
    onRows?: (event: LiveRowsEvent) => void
}

/**
 * Follow live topics while the component is mounted. Many components share
 * one stream. Does nothing (no network after the first ticket request) when
 * the server says live updates are off. Returns `{ live }`: poll only while
 * it is false, so nothing loads twice and nothing goes stale.
 *
 *   const { live } = useLive([{ key: "orders" }])        // refetch active queries
 *   useQuery(ORDERS, { pollInterval: live ? 0 : 5000 })
 *   useLive([{ key: "project", resourceId: id }], { onChanged: () => refetch() })
 *
 * Topic keys are declared in firebase/functions/src/Services/Live/LiveTopics.ts.
 * Pass a stable-looking array: it is compared by content, not identity.
 */
let deprecationWarned = false

export function useLive(topics: LiveTopicRef[], options: UseLiveOptions = {}): UseLiveResult {
    if (!deprecationWarned) {
        deprecationWarned = true
        // The liveKeyedTopics flag (scripts/kernel-flags.json) keeps it until 2027-01-20.
        console.warn(
            "useLive is deprecated and works until 2027-01-20: use live.query (tables) or live.room (rooms) from Live/live.ts (`spaceboy api live-game`).",
        )
    }
    const handlers = useRef(options)
    handlers.current = options
    const [live, setLive] = useState(false)
    const topicsKey = JSON.stringify(topics.map((topic) => [topic.key, topic.resourceId ?? null]))

    useEffect(() => {
        const followed: LiveTopicRef[] = (JSON.parse(topicsKey) as [string, string | null][]).map(
            ([key, resourceId]) => (resourceId === null ? { key } : { key, resourceId }),
        )
        // One coalescing runner per topic for a custom onChanged.
        const runners = new Map<string, (event: LiveChangedEvent) => void>()
        const changed = (event: LiveChangedEvent): void => {
            const custom = handlers.current.onChanged
            if (custom === undefined) {
                refetchActiveQueries()
                return
            }
            const id = `${event.key}\u0000${event.resourceId ?? ""}`
            let runner = runners.get(id)
            if (runner === undefined) {
                runner = coalesceLatest((latest: LiveChangedEvent) => handlers.current.onChanged?.(latest))
                runners.set(id, runner)
            }
            runner(event)
        }
        const stop = getLiveClient().subscribe(followed, {
            onChanged: changed,
            onRows: (event) => {
                const current = handlers.current
                if (current.onRows) current.onRows(event)
                else changed({ key: event.key, resourceId: event.resourceId, reason: "changed" })
            },
            onLive: setLive,
        })
        return () => {
            stop()
            setLive(false)
        }
    }, [topicsKey])

    return { live }
}
