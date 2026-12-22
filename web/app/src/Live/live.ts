import {
    authenticatedFetch as authenticatedFetchWith,
    createLiveQueries,
    reconnectOnUserChange,
    type LiveFollowRequest,
    type LiveQueries,
    type LiveTicketAnswer,
} from "@base/core"
import { runtime } from "../Config/Runtime"

// `live.query` (docs/live.md "Tables"): follow the app's own GET routes and
// get their body again whenever a live table's rows change. Never poll /api.
//
//   useEffect(() => live.query<Ride>(`/api/rides/${id}`, { on: "rides", ids: [id] }).subscribe(setRide), [id])
//   useEffect(() => live.query<Ride[]>("/api/rides?status=requested", { on: "rides" }).subscribe(setOpen), [])
//
// Rooms (docs/live.md "Rooms"): a match's snapshots every tick, on the same stream.
//
//   const arena = live.room<ArenaPlayer>("arena", matchId)
//   useEffect(() => arena.subscribe(setSnapshot), [matchId])
//   arena.send({ dx, dz, shoot })   // latest only, at most 2 x hz a second
//
// One stream per page; refetches go through authenticatedFetch (the session
// token, one 401 recovery). `live.stats()` says whether the page is live or
// polling (it polls the same GETs every 5 s only while live is off).

/**
 * The session token and one 401 recovery, through @base/core directly (not
 * Config/authenticatedFetch.ts, which older projects refreshed to this
 * kernel do not have; this file is refresh-managed).
 */
function authenticatedFetch(input: string, init: RequestInit = {}): Promise<Response> {
    return authenticatedFetchWith(
        input,
        init,
        {},
        {
            authClient: runtime.authClient,
            recoverSandboxSession: async () => false,
            fetch: (...args) => globalThis.fetch(...args),
        },
    )
}

/** A GET that did not answer 2xx; a 403 or 404 drops the follow. */
export class LiveHttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message)
        this.name = "LiveHttpError"
    }
}

async function getJson(path: string): Promise<unknown> {
    const response = await authenticatedFetch(path, { headers: { accept: "application/json" } })
    if (!response.ok) {
        throw new LiveHttpError(response.status, `GET ${path.split("?")[0]} answered ${response.status}`)
    }
    return response.json()
}

/** A POST to the app's /api (rooms: hello and input); undefined for a 204. */
async function postJson(path: string, body?: unknown): Promise<unknown> {
    const response = await authenticatedFetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
        throw new LiveHttpError(response.status, `POST ${path.split("?")[0]} answered ${response.status}`)
    }
    return response.status === 204 ? undefined : response.json()
}

/** POST <prefix>/_live/ticket, under the same /api prefix as the follows' GET routes. */
async function requestTicket(follows: LiveFollowRequest[]): Promise<LiveTicketAnswer> {
    const path = follows
        .map((follow) => ("path" in follow ? follow.path : undefined))
        .find((value) => value !== undefined)
    const prefix = /^\/[^/?]+/.exec(path ?? "/api")?.[0] ?? "/api"
    const response = await authenticatedFetch(`${prefix}/_live/ticket`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ follows }),
    })
    if (!response.ok) {
        throw new LiveHttpError(response.status, `the live ticket answered ${response.status}`)
    }
    return (await response.json()) as LiveTicketAnswer
}

/** The page's live queries: one stream however many components follow GET routes. */
export const live: LiveQueries = createLiveQueries({ get: getJson, ticket: requestTicket, post: postJson })

// A stream belongs to the user whose ticket opened it: a new user (or
// sign-out) in this tab gets a new ticket at once.
reconnectOnUserChange({
    client: live,
    onAuthStateChange: (callback) => runtime.authClient.onAuthStateChange(callback),
    getToken: () => runtime.authClient.getToken(),
})
