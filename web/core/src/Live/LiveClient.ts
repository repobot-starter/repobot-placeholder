/**
 * Framework-free client for live updates (docs/live.md). One shared stream per
 * page multiplexes every topic the page follows: subscribers register the
 * topics they care about, the client asks the app for one ticket covering the
 * union (the `liveTicket` mutation, supplied as `fetchTicket`), opens one
 * EventSource on the URL it names, and routes each event to the subscribers
 * following that topic.
 *
 * A ticket opens one stream once, so every (re)connect fetches a new one.
 * Recovery is uniform: close, back off with jitter, fetch a new ticket. A
 * ticket_expired / ticket_revoked refusal reconnects at once; a 429 waits for
 * Retry-After. The browser's EventSource hides the HTTP status of a refused
 * stream, so those two are honoured only when the stream's error event
 * carries `status` / `retryAfterSeconds` (a fetch-based transport or
 * polyfill passed as `createEventSource` does); otherwise any refusal takes
 * the exponential backoff, which is also safe for 429.
 *
 * Refusals are scoped and logged. The server grants the topics it admits and
 * leaves the others out; the client logs each left-out topic once and keeps
 * the rest live. A whole request refused (every topic refused, or an error)
 * is logged once per message and retried with the capped backoff. Each
 * follower hears `onLive(true)` while the stream is open and carries all of
 * its topics, and `onLive(false)` otherwise: poll only while it is false.
 */

export interface LiveTopicRef {
    key: string
    resourceId?: string
}

export interface LiveTicketGrant extends LiveTopicRef {
    /** The relay's name for the topic; events carry it as `topic`. */
    topic: string
}

export interface LiveTicket {
    url: string
    topics: LiveTicketGrant[]
}

export type LiveChangeReason = "changed" | "connected" | "reconnected"

export interface LiveChangedEvent extends LiveTopicRef {
    /**
     * "changed": the server said so. "connected" / "reconnected": the stream
     * (re)opened, so anything missed meanwhile needs one refetch.
     */
    reason: LiveChangeReason
}

export interface LiveRowsEvent extends LiveTopicRef {
    /** The rows the publisher sent with the change (parsed JSON). */
    data: unknown
}

export interface LiveHandlers {
    onChanged?: (event: LiveChangedEvent) => void
    onRows?: (event: LiveRowsEvent) => void
    /**
     * True while the stream is open and carries every topic this follower
     * asked for; false while it is connecting, backing off, paused, off, or
     * the server refused one of its topics. Called on every change, never
     * twice in a row with the same value; starts false (not called).
     */
    onLive?: (live: boolean) => void
}

export type LiveClientState = "idle" | "connecting" | "open" | "paused" | "off"

/** What the client reads from a stream event; an error event may carry the refusal's HTTP status. */
export interface LiveStreamEvent {
    data?: unknown
    status?: number
    retryAfterSeconds?: number
}

/** The part of EventSource the client uses. */
export interface LiveEventSourceLike {
    addEventListener(type: string, listener: (event: LiveStreamEvent) => void): void
    close(): void
    onerror: ((event: LiveStreamEvent) => void) | null
}

export interface LiveVisibility {
    hidden(): boolean
    subscribe(listener: () => void): () => void
}

export interface LiveClientOptions {
    /** Asks the app for one ticket covering all topics; null when live is off. */
    fetchTicket: (topics: LiveTopicRef[]) => Promise<LiveTicket | null>
    createEventSource?: (url: string) => LiveEventSourceLike
    visibility?: LiveVisibility
    /** A tab hidden this long closes its stream until shown again. Default 5 minutes. */
    hiddenPauseMs?: number
    /** First retry delay and cap for failures with no server hint. Defaults 1 s and 60 s. */
    backoffBaseMs?: number
    backoffMaxMs?: number
    random?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (handle: unknown) => void
}

export interface LiveClient {
    /** Follows topics until the returned function is called. Never throws. */
    subscribe(topics: LiveTopicRef[], handlers: LiveHandlers): () => void
    state(): LiveClientState
    /**
     * Drops the stream and opens a new one with a new ticket, keeping the
     * subscribers (the signed-in user changed: the old ticket was theirs).
     * Followers get "reconnected" once it opens.
     */
    reconnect(): void
    /** Closes the stream and forgets every subscriber. */
    close(): void
}

/** A stream must stay open this long before the backoff resets (an open-then-drop loop keeps backing off). */
export const LIVE_STABLE_MS = 30_000

/** The relay limit on topics per ticket (docs/live.md). */
export const MAX_LIVE_TOPICS = 20

/** The relay's retry hints lie in this range (docs/live.md); others are clamped into it. */
export const LIVE_RETRY_MIN_MS = 1_000
export const LIVE_RETRY_MAX_MS = 10_000

/**
 * Whether a stream URL may carry a ticket: https, or http to this machine
 * (a local relay). A ticket is a bearer credential.
 */
export function isLiveStreamUrl(value: string): boolean {
    try {
        const url = new URL(value)
        if (url.protocol === "https:") return true
        return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    } catch {
        return false
    }
}

/** The relay's retry hint on a reconnect / revoked event (`retryMs` in its data), if any. */
function retryHintOf(event: { data?: unknown }): number | undefined {
    if (typeof event.data !== "string") return undefined
    try {
        const parsed = JSON.parse(event.data) as { retryMs?: unknown }
        return typeof parsed.retryMs === "number" && Number.isFinite(parsed.retryMs)
            ? parsed.retryMs
            : undefined
    } catch {
        return undefined
    }
}

/**
 * The wait before a new ticket after the relay's reconnect / revoked: its
 * hint clamped to 1-10 s plus up to 1 s of jitter; without a hint (an
 * older relay) 1-3 s.
 */
export function reconnectDelay(hintMs: number | undefined, random: () => number = Math.random): number {
    if (hintMs === undefined) return LIVE_RETRY_MIN_MS + random() * 2_000
    return Math.min(LIVE_RETRY_MAX_MS, Math.max(LIVE_RETRY_MIN_MS, hintMs)) + random() * 1_000
}

const refId = (ref: LiveTopicRef): string => `${ref.key}\u0000${ref.resourceId ?? ""}`

function browserVisibility(): LiveVisibility | undefined {
    if (typeof document === "undefined") return undefined
    return {
        hidden: () => document.visibilityState === "hidden",
        subscribe: (listener) => {
            document.addEventListener("visibilitychange", listener)
            return () => document.removeEventListener("visibilitychange", listener)
        },
    }
}

interface Subscriber {
    refs: Map<string, LiveTopicRef>
    handlers: LiveHandlers
    live: boolean
}

function describeRef(ref: LiveTopicRef): string {
    return ref.resourceId === undefined || ref.resourceId === null
        ? `"${ref.key}"`
        : `"${ref.key}" (resourceId ${ref.resourceId})`
}

function messageOf(error: unknown): string {
    if (error instanceof Error) return error.message
    return String(error)
}

export function createLiveClient(options: LiveClientOptions): LiveClient {
    const random = options.random ?? Math.random
    const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
    const clearTimer =
        options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    const createEventSource =
        options.createEventSource ?? ((url: string) => new EventSource(url) as unknown as LiveEventSourceLike)
    const visibility = options.visibility ?? browserVisibility()
    const hiddenPauseMs = options.hiddenPauseMs ?? 5 * 60_000
    const backoffBaseMs = options.backoffBaseMs ?? 1_000
    const backoffMaxMs = options.backoffMaxMs ?? 60_000

    const subscribers = new Set<Subscriber>()
    let state: LiveClientState = "idle"
    let source: LiveEventSourceLike | undefined
    let grants = new Map<string, LiveTicketGrant>() // relay topic name -> grant
    let grantedIds = new Set<string>() // refIds the open stream carries
    const loggedRefusals = new Set<string>() // refIds and messages already logged once
    let attempt = 0
    let generation = 0 // bumps whenever the current connection attempt is abandoned
    let connectTimer: unknown
    let hiddenTimer: unknown
    let stableTimer: unknown
    let opened = false // has any stream been open before (so the next ready is a reconnect)
    let stopVisibility: (() => void) | undefined

    function wantedTopics(): LiveTopicRef[] {
        const union = new Map<string, LiveTopicRef>()
        for (const subscriber of subscribers) {
            for (const [id, ref] of subscriber.refs) union.set(id, ref)
        }
        return [...union.values()].slice(0, MAX_LIVE_TOPICS)
    }

    /** Tells each follower whether live covers it now (only on a change). */
    function publishLive(): void {
        for (const subscriber of [...subscribers]) {
            const live = state === "open" && [...subscriber.refs.keys()].every((id) => grantedIds.has(id))
            if (live === subscriber.live) continue
            subscriber.live = live
            try {
                subscriber.handlers.onLive?.(live)
            } catch (error) {
                console.error("Live handler failed", error)
            }
        }
    }

    function setState(next: LiveClientState): void {
        state = next
        if (next !== "open") grantedIds = new Set()
        publishLive()
    }

    function warnOnce(id: string, message: string): void {
        if (loggedRefusals.has(id)) return
        loggedRefusals.add(id)
        console.warn(message)
    }

    function dispatch(grant: LiveTopicRef, call: (handlers: LiveHandlers) => void): void {
        const id = refId(grant)
        for (const subscriber of [...subscribers]) {
            if (!subscriber.refs.has(id)) continue
            try {
                call(subscriber.handlers)
            } catch (error) {
                console.error("Live handler failed", error)
            }
        }
    }

    function disconnect(): void {
        generation++
        if (connectTimer !== undefined) clearTimer(connectTimer)
        connectTimer = undefined
        if (stableTimer !== undefined) clearTimer(stableTimer)
        stableTimer = undefined
        if (source !== undefined) {
            source.onerror = null
            source.close()
            source = undefined
        }
    }

    function scheduleConnect(delayMs: number): void {
        if (state === "off" || state === "paused" || subscribers.size === 0) return
        disconnect()
        // A dropped stream is not live while it waits to reconnect.
        if (state === "open") setState("connecting")
        const mine = generation
        connectTimer = setTimer(() => {
            connectTimer = undefined
            void connect(mine)
        }, delayMs)
    }

    function retryDelay(error?: { status?: number; retryAfterSeconds?: number }): number {
        attempt++
        if (error?.status === 401) return 0
        if (error?.status === 429 && typeof error.retryAfterSeconds === "number") {
            return Math.min(error.retryAfterSeconds * 1000 + random() * 1000, 10 * 60_000)
        }
        const ceiling = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (attempt - 1))
        return ceiling / 2 + (random() * ceiling) / 2
    }

    async function connect(mine: number): Promise<void> {
        const topics = wantedTopics()
        if (topics.length === 0) return
        setState("connecting")
        let ticket: LiveTicket | null
        try {
            ticket = await options.fetchTicket(topics)
        } catch (error) {
            if (mine !== generation) return
            // Logged once per message (a refused topic set, an outage), then
            // retried with the capped backoff: never silent, never a tight loop.
            const message = messageOf(error)
            warnOnce(
                `error\u0000${message}`,
                `Live: liveTicket failed for ${topics.map(describeRef).join(", ")}: ${message}. Retrying with backoff; pages keep their normal fetching meanwhile.`,
            )
            scheduleConnect(retryDelay())
            return
        }
        if (mine !== generation) return
        if (ticket === null) {
            // Live is off for this app: stay inert, and poll as before.
            setState("off")
            return
        }
        if (!isLiveStreamUrl(ticket.url)) {
            // A ticket is a bearer credential: never send it in clear text.
            console.error("Live: refusing a ticket URL that is not https (or http to localhost)")
            setState("off")
            return
        }
        grants = new Map(ticket.topics.map((grant) => [grant.topic, grant]))
        const granted = new Set(ticket.topics.map(refId))
        for (const ref of topics) {
            const id = refId(ref)
            if (!granted.has(id)) {
                // The server refused this topic alone: the others stay live.
                warnOnce(
                    `topic\u0000${id}`,
                    `Live: the server refused ${describeRef(ref)} (undeclared, not allowed for this user, or a wrong resourceId); its followers get no live events and should keep polling. The other topics stay live.`,
                )
            }
        }
        const stream = createEventSource(ticket.url)
        source = stream
        let established = false
        stream.addEventListener("ready", () => {
            if (mine !== generation) return
            const reason: LiveChangeReason = opened ? "reconnected" : "connected"
            opened = true
            established = true
            // The backoff resets only once the stream has stayed up a while,
            // so a stream that opens and drops at once keeps backing off.
            if (stableTimer !== undefined) clearTimer(stableTimer)
            stableTimer = setTimer(() => {
                stableTimer = undefined
                if (mine === generation) attempt = 0
            }, LIVE_STABLE_MS)
            grantedIds = granted
            state = "open"
            publishLive()
            for (const grant of wantedTopics()) {
                if (!granted.has(refId(grant))) continue
                dispatch(grant, (handlers) => handlers.onChanged?.({ ...grant, reason }))
            }
        })
        stream.addEventListener("changed", (event) => {
            if (mine !== generation) return
            const grant = grantFor(event)
            if (grant)
                dispatch(grant, (handlers) =>
                    handlers.onChanged?.({ key: grant.key, resourceId: grant.resourceId, reason: "changed" }),
                )
        })
        stream.addEventListener("message", (event) => {
            if (mine !== generation) return
            const grant = grantFor(event)
            if (!grant) return
            const data = payloadOf(event)
            if (data === undefined) {
                dispatch(grant, (handlers) =>
                    handlers.onChanged?.({ key: grant.key, resourceId: grant.resourceId, reason: "changed" }),
                )
                return
            }
            dispatch(grant, (handlers) => {
                if (handlers.onRows) handlers.onRows({ key: grant.key, resourceId: grant.resourceId, data })
                else handlers.onChanged?.({ key: grant.key, resourceId: grant.resourceId, reason: "changed" })
            })
        })
        // The relay asks for a fresh stream (rotation every 5-6 minutes,
        // deploys) or says access changed: both mean a new ticket, which
        // applies the topic rules again. Wait the relay's retry hint (already
        // jittered per stream) plus a little of our own, so a deploy's herd
        // spreads over the 1-10 s the relay asks for.
        for (const type of ["reconnect", "revoked"]) {
            stream.addEventListener(type, (event) => {
                if (mine === generation) scheduleConnect(reconnectDelay(retryHintOf(event), random))
            })
        }
        stream.onerror = (event) => {
            if (mine !== generation) return
            // A ticket is single use, so the browser's own auto-reconnect can
            // never succeed: always close and start over with a new ticket.
            // An established stream that drops (a relay crash) waits at least
            // the 1-3 s a reconnect does, so every client does not return at once.
            const delay = retryDelay(event ?? undefined)
            scheduleConnect(established ? Math.max(delay, reconnectDelay(undefined, random)) : delay)
        }
    }

    function grantFor(event: { data?: unknown }): LiveTicketGrant | undefined {
        const parsed = parse(event.data)
        const topic = parsed && typeof parsed === "object" ? (parsed as { topic?: unknown }).topic : undefined
        return typeof topic === "string" ? grants.get(topic) : undefined
    }

    function payloadOf(event: { data?: unknown }): unknown {
        const parsed = parse(event.data)
        return parsed && typeof parsed === "object" ? (parsed as { data?: unknown }).data : undefined
    }

    function parse(raw: unknown): unknown {
        if (typeof raw !== "string") return undefined
        try {
            return JSON.parse(raw)
        } catch {
            return undefined
        }
    }

    function onVisibilityChange(): void {
        if (!visibility) return
        if (hiddenTimer !== undefined) {
            clearTimer(hiddenTimer)
            hiddenTimer = undefined
        }
        if (visibility.hidden()) {
            if (state === "off" || state === "idle") return
            hiddenTimer = setTimer(() => {
                hiddenTimer = undefined
                if (state === "off") return
                disconnect()
                setState("paused")
            }, hiddenPauseMs)
        } else if (state === "paused") {
            setState("idle")
            scheduleConnect(0)
        }
    }

    function ensureConnected(): void {
        if (state === "off" || state === "paused") return
        if (visibility && !stopVisibility) stopVisibility = visibility.subscribe(onVisibilityChange)
        scheduleConnect(0)
    }

    return {
        subscribe(topics, handlers) {
            const subscriber: Subscriber = {
                refs: new Map(
                    topics.map((ref) => [refId(ref), { key: ref.key, resourceId: ref.resourceId }]),
                ),
                handlers,
                live: false,
            }
            if (subscriber.refs.size === 0) return () => {}
            const before = new Set(wantedTopics().map(refId))
            subscribers.add(subscriber)
            const grew = wantedTopics().some((ref) => !before.has(refId(ref)))
            // Mounting several followers in one tick shares one connect: the
            // timer is replaced, not stacked. A stream already covering the
            // topics is left alone.
            if (state === "idle" || state === "connecting" || (state === "open" && grew)) {
                attempt = 0
                ensureConnected()
            } else {
                publishLive() // already covered by the open stream: live at once
            }
            let active = true
            return () => {
                if (!active) return
                active = false
                subscribers.delete(subscriber)
                if (subscribers.size === 0) {
                    disconnect()
                    if (hiddenTimer !== undefined) clearTimer(hiddenTimer)
                    hiddenTimer = undefined
                    stopVisibility?.()
                    stopVisibility = undefined
                    if (state !== "off") setState("idle")
                }
            }
        },
        state: () => state,
        reconnect() {
            if (subscribers.size === 0 || state === "off") return
            disconnect()
            attempt = 0
            if (state !== "paused") setState("idle")
            ensureConnected()
        },
        close() {
            subscribers.clear()
            disconnect()
            if (hiddenTimer !== undefined) clearTimer(hiddenTimer)
            stopVisibility?.()
            stopVisibility = undefined
            if (state !== "off") setState("idle")
        },
    }
}

/**
 * Wraps an async task (a refetch) so that calls never overlap and the last
 * call is never lost: a call while the task runs marks it dirty, and exactly
 * one more run starts when it settles, with the latest arguments. A "changed"
 * that arrives during a refetch therefore always gets a refetch that started
 * after it (an in-flight one may have read the data before the change).
 */
export function coalesceLatest<A extends unknown[]>(task: (...args: A) => unknown): (...args: A) => void {
    let running = false
    let pending: A | undefined
    const run = (args: A): void => {
        running = true
        let result: unknown
        try {
            result = task(...args)
        } catch (error) {
            console.error("Live refetch failed", error)
        }
        void Promise.resolve(result)
            .catch((error: unknown) => console.error("Live refetch failed", error))
            .finally(() => {
                running = false
                if (pending !== undefined) {
                    const next = pending
                    pending = undefined
                    run(next)
                }
            })
    }
    return (...args: A) => {
        if (running) pending = args
        else run(args)
    }
}
