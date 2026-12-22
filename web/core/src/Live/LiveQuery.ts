/**
 * `live.query`: follow the app's own GET routes (docs/live.md "Tables").
 *
 *     live.query<Ride>(`/api/rides/${id}`, { on: "rides", ids: [id] }).subscribe(setRide)
 *     live.query<Ride[]>("/api/rides?status=requested", { on: "rides" }).subscribe(setOpen)
 *
 * The stream carries signals only ("row X of table T changed"); the client
 * refetches the GET, which is the only read and the only authorisation.
 * One multiplexed stream per page carries every follow: `ids` follow row
 * topics (`<on>:r:<id>`, plus `<on>:b` for statements too large to name
 * rows), without them the table topic `<on>:t`. More than 20 row topics in
 * all and the page follows the table instead.
 *
 * Refetch cost never exceeds polling: one GET in flight per follow (newer
 * signals collapse into one more), row refetches only for their id, lists
 * at most once a second with 0-500 ms jitter. The ticket (POST
 * /api/_live/ticket) re-runs admission on every (re)connect, and a 403 or
 * 404 on a refetch drops the follow at once (its subscribers get the error).
 *
 * Fallback: the same GETs every 5 s +-1 s while live is off (ticket null),
 * the stream is refused by a cap, or a disconnect backs off. A relay
 * `resync` (it dropped publishes), `connected` or `reconnected` refetches
 * each follow once. `stats()` counts it all and the mode is logged on each
 * change.
 *
 * `live.room(name, id)` (docs/live.md "Rooms") rides the same ticket and
 * stream: its topic carries the room's packed frame every tick, decoded
 * with the schema its `hello` answers. `send` keeps only the latest input,
 * at most 2 x hz a second, never retried; snapshots carry each player's
 * `ackSeq`, so `unacked` lists the inputs to replay. After 2 s without a
 * frame the client says `hello` again (live, ending, ended or lost). Only
 * while the stream is refused (2 s without it) does it fetch frames itself
 * (`polling`), at the room's hz.
 */

import {
    base64Bytes,
    decodeRoomFrame,
    isAcked,
    ROOM_FLAG_ENDED,
    ROOM_FLAG_ENDING,
    ROOM_FLAG_POSITIONS_ONLY,
    type RoomFrame,
    type RoomSchema,
} from "./LiveRoomFrame"
import {
    isLiveStreamUrl,
    LIVE_STABLE_MS,
    reconnectDelay,
    type LiveEventSourceLike,
    type LiveVisibility,
} from "./LiveClient"

export interface LiveQueryOptions {
    /** The live table's key (Services/Live/LiveTopics.ts: `rides: liveTopic.table(ridesTable)`). */
    on: string
    /** Row ids the GET returns: follow only those rows. Omit for a list. */
    ids?: readonly string[]
}

export interface LiveQuery<T> {
    /** Calls `next` with the GET's body now and after every change; `error` once if the follow is dropped (403/404). */
    subscribe(next: (value: T) => void, error?: (error: unknown) => void): () => void
}

export type LiveMode = "idle" | "live" | "polling"

export interface LiveStats {
    mode: LiveMode
    /** GETs sent by the fallback poll. */
    polls: number
    /** GETs sent because of a signal, a resync or a (re)connect. */
    refetches: number
    /** Signals received on the stream (changed and resync). */
    signals: number
    /** Room frames received on the stream. */
    frames: number
}

export type LiveFollowRequest = { path: string; on: string; ids?: string[] } | { room: string; id: string }

export type LiveRoomStatus = "live" | "ending" | "ended" | "lost"

/** One tick of a room, decoded. Players carry the room's declared fields and their latest meta. */
export interface LiveRoomSnapshot<P = Record<string, unknown>, E = Record<string, unknown>> {
    status: LiveRoomStatus
    tick: number
    secondsLeft: number
    /** Changes when another server process owns the room. */
    generation: number
    /** The frame was over the room's cap: positions only (no meta, no events). */
    positionsOnly: boolean
    players: (P & { slot: number; ackSeq: number })[]
    events: E[]
    /** This user's player, once they have sent input. */
    you: (P & { slot: number; ackSeq: number }) | undefined
    /** This user's inputs the server has not applied yet: replay them over `you`. */
    unacked: { seq: number; input: unknown }[]
}

export interface LiveRoom<P = Record<string, unknown>, E = Record<string, unknown>, I = unknown> {
    /** Calls `next` with every snapshot; `error` once if the room refuses this user (403) or does not exist. */
    subscribe(next: (snapshot: LiveRoomSnapshot<P, E>) => void, error?: (error: unknown) => void): () => void
    /** Sends this input (only the latest is kept, at most 2 x hz a second; never retried). */
    send(input: I): void
}

interface RoomHello {
    status: LiveRoomStatus
    hz: number
    schema: RoomSchema | null
    you: number | null
    secondsLeft: number
    frame: string | null
}

export interface LiveTicketAnswer {
    ticket: { url: string } | null
    refused?: { index: number; status: number }[]
}

export interface LiveQueriesOptions {
    /** The app's GET (session attached): resolves the parsed body; rejects with an error carrying `status`. */
    get: (path: string) => Promise<unknown>
    /** POST /api/_live/ticket with `{ follows }`. */
    ticket: (follows: LiveFollowRequest[]) => Promise<LiveTicketAnswer>
    /** A POST to the app's /api (session attached): resolves the parsed body (undefined for 204); rejects with `status`. Rooms need it. */
    post?: (path: string, body?: unknown) => Promise<unknown>
    createEventSource?: (url: string) => LiveEventSourceLike
    visibility?: LiveVisibility
    random?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (handle: unknown) => void
    now?: () => number
    log?: (message: string) => void
}

export interface LiveQueries {
    query<T>(path: string, options: LiveQueryOptions): LiveQuery<T>
    /** A live room's snapshots, on the page's one stream (docs/live.md "Rooms"). */
    room<P = Record<string, unknown>, E = Record<string, unknown>, I = unknown>(
        name: string,
        id: string,
    ): LiveRoom<P, E, I>
    stats(): LiveStats
    /** A new stream and ticket (the signed-in user changed), keeping every follow. */
    reconnect(): void
    close(): void
}

/** The relay's limit on topics per ticket. */
export const LIVE_QUERY_MAX_TOPICS = 20
/** The fallback poll: every 5 s +-1 s. */
export const LIVE_POLL_MS = 5_000
export const LIVE_POLL_JITTER_MS = 1_000
/** A list refetches at most this often, plus up to LIVE_LIST_JITTER_MS. */
export const LIVE_LIST_MIN_INTERVAL_MS = 1_000
export const LIVE_LIST_JITTER_MS = 500
/** A room with no frame for this long says hello again. */
export const LIVE_ROOM_GAP_MS = 2_000

interface RoomSubscriber {
    next: (snapshot: LiveRoomSnapshot) => void
    error?: (error: unknown) => void
}

interface RoomFollow {
    key: string
    name: string
    id: string
    topic: string
    subscribers: Set<RoomSubscriber>
    schema: RoomSchema | undefined
    hz: number
    you: number | null
    status: LiveRoomStatus
    meta: Map<number, Record<string, unknown>>
    lastTick: number
    lastGeneration: number
    /** This follow's own id: the server counts `seq` per session, so a reload or re-subscribe starts at 1. */
    session: string
    seq: number
    unacked: { seq: number; input: unknown }[]
    latest: { input: unknown } | undefined
    lastSendMs: number
    sendTimer: unknown
    gapTimer: unknown
    pollTimer: unknown
    helloInFlight: boolean
    done: boolean
    /** Since when the stream has not carried the room: the fallback poll starts LIVE_ROOM_GAP_MS later. */
    notLiveSinceMs: number | undefined
}

interface Subscriber {
    next: (value: unknown) => void
    error?: (error: unknown) => void
}

interface Follow {
    key: string
    path: string
    on: string
    ids: string[]
    subscribers: Set<Subscriber>
    hasValue: boolean
    value: unknown
    inFlight: boolean
    dirty: boolean
    dirtyKind: "poll" | "refetch"
    lastFetchMs: number
    listTimer: unknown
    pollTimer: unknown
}

/** The status of a failed GET, when the error carries one. */
function statusOf(error: unknown): number | undefined {
    const status = (error as { status?: unknown } | null)?.status
    return typeof status === "number" ? status : undefined
}

/** A session id for one room follow: 16 letters and digits. */
function newSession(random: () => number): string {
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    if (cryptoApi?.randomUUID !== undefined) return cryptoApi.randomUUID().replace(/-/g, "").slice(0, 16)
    let id = ""
    for (let index = 0; index < 16; index++) id += Math.floor(random() * 36).toString(36)
    return id
}

/** A room frame's base64 data, from a `message` event. */
function frameOf(event: { data?: unknown }): string | undefined {
    if (typeof event.data !== "string") return undefined
    try {
        const data = (JSON.parse(event.data) as { data?: unknown }).data
        return typeof data === "string" ? data : undefined
    } catch {
        return undefined
    }
}

function topicOf(event: { data?: unknown }): string | undefined {
    if (typeof event.data !== "string") return undefined
    try {
        const topic = (JSON.parse(event.data) as { topic?: unknown }).topic
        return typeof topic === "string" ? topic : undefined
    } catch {
        return undefined
    }
}

export function createLiveQueries(options: LiveQueriesOptions): LiveQueries {
    const random = options.random ?? Math.random
    const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
    const clearTimer =
        options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    const now = options.now ?? (() => Date.now())
    const log = options.log ?? ((message: string) => console.info(message))
    const createEventSource =
        options.createEventSource ?? ((url: string) => new EventSource(url) as unknown as LiveEventSourceLike)

    const follows = new Map<string, Follow>()
    const rooms = new Map<string, RoomFollow>()
    const stats: LiveStats = { mode: "idle", polls: 0, refetches: 0, signals: 0, frames: 0 }
    let source: LiveEventSourceLike | undefined
    let generation = 0
    let connectTimer: unknown
    let stableTimer: unknown
    let attempt = 0
    let opened = false
    let streamTopics = new Map<string, Set<Follow>>() // relay topic -> follows it refetches
    let roomTopics = new Map<string, RoomFollow>() // relay topic -> the room it carries
    let live = false
    let closed = false
    let retryTimer: unknown

    function setMode(): void {
        const mode: LiveMode = follows.size + rooms.size === 0 ? "idle" : live ? "live" : "polling"
        if (mode === stats.mode) return
        stats.mode = mode
        const frames = stats.frames > 0 ? `, frames ${stats.frames}` : ""
        log(
            `Live: ${mode} (polls ${stats.polls}, refetches ${stats.refetches}, signals ${stats.signals}${frames})`,
        )
        for (const follow of follows.values()) schedulePoll(follow)
        for (const room of rooms.values()) scheduleRoom(room)
    }

    function setLive(next: boolean): void {
        live = next
        setMode()
    }

    /** The follows as the ticket asks for them: by table instead of by row when all topics would pass 20. */
    function plannedFollows(): {
        request: LiveFollowRequest
        topics: string[]
        follow: Follow | RoomFollow
    }[] {
        const all = [...follows.values()]
        const topics = new Set<string>([...rooms.values()].map((room) => room.topic))
        for (const follow of all) {
            for (const id of follow.ids) topics.add(`${follow.on}:r:${id}`)
            topics.add(follow.ids.length > 0 ? `${follow.on}:b` : `${follow.on}:t`)
        }
        const byTable = topics.size > LIVE_QUERY_MAX_TOPICS
        const roomPlans = [...rooms.values()]
            .filter((room) => !room.done)
            .map((room) => ({
                follow: room,
                request: { room: room.name, id: room.id },
                topics: [room.topic],
            }))
        const tablePlans = all.map((follow) => {
            const rows = follow.ids.length > 0 && !byTable
            return {
                follow,
                request: rows
                    ? { path: follow.path, on: follow.on, ids: follow.ids }
                    : { path: follow.path, on: follow.on },
                topics: rows
                    ? [...follow.ids.map((id) => `${follow.on}:r:${id}`), `${follow.on}:b`]
                    : [`${follow.on}:t`],
            }
        })
        return [...roomPlans, ...tablePlans]
    }

    function disconnect(): void {
        generation++
        if (connectTimer !== undefined) clearTimer(connectTimer)
        connectTimer = undefined
        if (retryTimer !== undefined) clearTimer(retryTimer)
        retryTimer = undefined
        if (stableTimer !== undefined) clearTimer(stableTimer)
        stableTimer = undefined
        if (source !== undefined) {
            source.onerror = null
            source.close()
            source = undefined
        }
        streamTopics = new Map()
        roomTopics = new Map()
    }

    function scheduleConnect(delayMs: number): void {
        if (closed) return
        disconnect()
        setLive(false)
        if (follows.size + rooms.size === 0) return
        const mine = generation
        connectTimer = setTimer(() => {
            connectTimer = undefined
            void connect(mine)
        }, delayMs)
    }

    function backoff(): number {
        attempt++
        const ceiling = Math.min(60_000, 1_000 * 2 ** (attempt - 1))
        return ceiling / 2 + (random() * ceiling) / 2
    }

    async function connect(mine: number): Promise<void> {
        const plan = plannedFollows()
        if (plan.length === 0) return
        let answer: LiveTicketAnswer
        try {
            answer = await options.ticket(plan.map((entry) => entry.request))
        } catch (error) {
            if (mine !== generation) return
            log(
                `Live: the ticket failed (${error instanceof Error ? error.message : String(error)}); polling, retrying with backoff`,
            )
            scheduleConnect(backoff())
            return
        }
        if (mine !== generation) return
        const refused = new Set((answer.refused ?? []).map((entry) => entry.index))
        for (const index of refused) {
            // Refused by its own GET (or a room's admit): the refetch or hello reports why (and drops it on 403/404).
            const follow = plan[index]?.follow
            if (follow === undefined) continue
            if (isRoom(follow)) hello(follow)
            else refetch(follow, "refetch")
        }
        if (answer.ticket === null) {
            // Live is off (or nothing was admitted): poll, and ask again with a jittered backoff
            // (up to a minute), so a transient refusal never means polling until reload.
            scheduleConnect(backoff())
            return
        }
        if (!isLiveStreamUrl(answer.ticket.url)) {
            log("Live: refusing a ticket URL that is not https (or http to localhost); polling")
            return
        }
        if (refused.size > 0) {
            // Follows refused for now (a 503, say) are polled; a later ticket admits them again.
            retryTimer = setTimer(() => {
                retryTimer = undefined
                if (
                    mine === generation &&
                    ([...follows.values()].some((follow) => !covered(follow)) ||
                        [...rooms.values()].some((room) => !room.done && !roomTopics.has(room.topic)))
                ) {
                    scheduleConnect(0)
                }
            }, backoff())
        }
        const topics = new Map<string, Set<Follow>>()
        const roomsOnStream = new Map<string, RoomFollow>()
        plan.forEach((entry, index) => {
            if (refused.has(index)) return
            if (isRoom(entry.follow)) {
                roomsOnStream.set(entry.follow.topic, entry.follow)
                return
            }
            for (const topic of entry.topics) {
                const set = topics.get(topic) ?? new Set<Follow>()
                set.add(entry.follow as Follow)
                topics.set(topic, set)
            }
        })
        const stream = createEventSource(answer.ticket.url)
        source = stream
        streamTopics = topics
        roomTopics = roomsOnStream
        let established = false
        stream.addEventListener("ready", () => {
            if (mine !== generation) return
            established = true
            if (stableTimer !== undefined) clearTimer(stableTimer)
            stableTimer = setTimer(() => {
                stableTimer = undefined
                if (mine === generation) attempt = 0
            }, LIVE_STABLE_MS)
            const reconnected = opened
            opened = true
            setLive(true)
            // Connected or reconnected: anything missed meanwhile costs one refetch.
            for (const set of streamTopics.values()) {
                for (const follow of set) {
                    if (reconnected || follow.hasValue) refetch(follow, "refetch")
                }
            }
            // Rooms: frames come by themselves; a room without its schema says hello now.
            for (const room of roomTopics.values()) {
                if (room.schema === undefined) hello(room)
                scheduleRoom(room)
            }
        })
        const onSignal = (event: { data?: unknown }): void => {
            if (mine !== generation) return
            const topic = topicOf(event)
            const room = topic === undefined ? undefined : roomTopics.get(topic)
            if (room !== undefined) {
                // A frame (message) is the room's whole state; a resync needs nothing: the next frame is complete.
                const frame = frameOf(event)
                if (frame !== undefined) {
                    stats.frames++
                    applyFrame(room, frame)
                }
                return
            }
            stats.signals++
            if (topic === undefined) return
            for (const follow of streamTopics.get(topic) ?? []) {
                signal(follow, topic)
            }
        }
        stream.addEventListener("changed", onSignal)
        stream.addEventListener("message", onSignal)
        stream.addEventListener("resync", onSignal)
        for (const type of ["reconnect", "revoked"]) {
            stream.addEventListener(type, (event) => {
                if (mine !== generation) return
                let hint: number | undefined
                try {
                    const retryMs = (JSON.parse(String(event.data)) as { retryMs?: unknown }).retryMs
                    hint = typeof retryMs === "number" ? retryMs : undefined
                } catch {
                    hint = undefined
                }
                scheduleConnect(reconnectDelay(hint, random))
            })
        }
        stream.onerror = () => {
            if (mine !== generation) return
            // A ticket opens one stream once: start over with a new one (polling meanwhile).
            const delay = backoff()
            scheduleConnect(established ? Math.max(delay, reconnectDelay(undefined, random)) : delay)
        }
    }

    /**
     * A signal for one follow: a row topic (`:r:`, `:b`) refetches now; the
     * table topic `:t` (lists, and rows followed by table past 20 topics) at
     * most once a second per follow, with jitter.
     */
    function signal(follow: Follow, topic: string): void {
        if (!topic.endsWith(":t")) {
            refetch(follow, "refetch")
            return
        }
        if (follow.listTimer !== undefined) return
        const wait =
            Math.max(0, follow.lastFetchMs + LIVE_LIST_MIN_INTERVAL_MS - now()) +
            random() * LIVE_LIST_JITTER_MS
        follow.listTimer = setTimer(() => {
            follow.listTimer = undefined
            refetch(follow, "refetch")
        }, wait)
    }

    function refetch(follow: Follow, kind: "poll" | "refetch"): void {
        if (!follows.has(follow.key)) return
        if (follow.inFlight) {
            follow.dirty = true
            follow.dirtyKind = kind
            return
        }
        follow.inFlight = true
        follow.lastFetchMs = now()
        if (kind === "poll") stats.polls++
        else stats.refetches++
        options
            .get(follow.path)
            .then((value) => {
                follow.hasValue = true
                follow.value = value
                for (const subscriber of [...follow.subscribers]) {
                    try {
                        subscriber.next(value)
                    } catch (error) {
                        console.error("Live subscriber failed", error)
                    }
                }
            })
            .catch((error: unknown) => {
                const status = statusOf(error)
                if (status === 403 || status === 404) {
                    // No longer readable: drop the follow at once.
                    drop(follow, error)
                    return
                }
                log(
                    `Live: GET ${follow.path.split("?")[0]} failed (${status ?? (error instanceof Error ? error.message : String(error))})`,
                )
            })
            .finally(() => {
                follow.inFlight = false
                if (follow.dirty && follows.has(follow.key)) {
                    follow.dirty = false
                    refetch(follow, follow.dirtyKind)
                }
                schedulePoll(follow)
            })
    }

    function schedulePoll(follow: Follow): void {
        if (follow.pollTimer !== undefined) {
            clearTimer(follow.pollTimer)
            follow.pollTimer = undefined
        }
        if (
            (live && covered(follow)) ||
            closed ||
            !follows.has(follow.key) ||
            options.visibility?.hidden() === true
        ) {
            return
        }
        follow.pollTimer = setTimer(
            () => {
                follow.pollTimer = undefined
                refetch(follow, "poll")
            },
            LIVE_POLL_MS - LIVE_POLL_JITTER_MS + random() * 2 * LIVE_POLL_JITTER_MS,
        )
    }

    /** Whether the open stream carries a topic of this follow (a follow refused at admission is polled). */
    function covered(follow: Follow): boolean {
        for (const set of streamTopics.values()) {
            if (set.has(follow)) return true
        }
        return false
    }

    function drop(follow: Follow, error: unknown): void {
        remove(follow)
        for (const subscriber of follow.subscribers) {
            try {
                subscriber.error?.(error)
            } catch (handlerError) {
                console.error("Live subscriber failed", handlerError)
            }
        }
        follow.subscribers.clear()
    }

    function remove(follow: Follow): void {
        if (!follows.delete(follow.key)) return
        if (follow.pollTimer !== undefined) clearTimer(follow.pollTimer)
        if (follow.listTimer !== undefined) clearTimer(follow.listTimer)
        follow.pollTimer = undefined
        follow.listTimer = undefined
        for (const set of streamTopics.values()) set.delete(follow)
        // The open stream may keep the removed follow's topics (harmless); the last follow closes it.
        if (follows.size + rooms.size === 0) {
            disconnect()
            setLive(false)
        }
    }

    // ---- rooms ---------------------------------------------------------------------

    function newRoom(key: string, name: string, id: string): RoomFollow {
        return {
            key,
            name,
            id,
            topic: `room:${name}:${id}`,
            subscribers: new Set(),
            schema: undefined,
            hz: 10,
            you: null,
            status: "live",
            meta: new Map(),
            lastTick: -1,
            lastGeneration: -1,
            session: newSession(random),
            seq: 0,
            unacked: [],
            latest: undefined,
            lastSendMs: 0,
            sendTimer: undefined,
            gapTimer: undefined,
            pollTimer: undefined,
            helloInFlight: false,
            done: false,
            notLiveSinceMs: undefined,
        }
    }

    function isRoom(follow: Follow | RoomFollow): follow is RoomFollow {
        return "topic" in follow
    }

    function roomPath(room: RoomFollow, verb?: string): string {
        const base = `/api/_rooms/${encodeURIComponent(room.name)}/${encodeURIComponent(room.id)}`
        return verb === undefined ? base : `${base}/${verb}`
    }

    function post(path: string, body?: unknown): Promise<unknown> {
        if (options.post === undefined) {
            return Promise.reject(new Error("live.room needs the post option (createLiveQueries({ post }))"))
        }
        return options.post(path, body)
    }

    /** The room's status, schema and latest frame: on subscribe, after a gap, and as the fallback poll. */
    function hello(room: RoomFollow, poll = false): void {
        if (room.done || room.helloInFlight || !rooms.has(room.key)) return
        room.helloInFlight = true
        if (poll) stats.polls++
        const request = poll ? options.get(roomPath(room)) : post(roomPath(room, "hello"))
        request
            .then((answer) => applyHello(room, answer as RoomHello))
            .catch((error: unknown) => {
                const status = statusOf(error)
                if (status === 403 || status === 404) {
                    dropRoom(room, error)
                    return
                }
                log(
                    `Live: room ${room.name} hello failed (${status ?? (error instanceof Error ? error.message : String(error))})`,
                )
            })
            .finally(() => {
                room.helloInFlight = false
                scheduleRoom(room)
            })
    }

    function applyHello(room: RoomFollow, answer: RoomHello): void {
        if (answer.schema !== null && answer.schema !== undefined) room.schema = answer.schema
        if (answer.hz > 0) room.hz = answer.hz
        if (answer.you !== null && answer.you !== undefined) room.you = answer.you
        room.status = answer.status
        if (answer.frame !== null && answer.frame !== undefined) {
            applyFrame(room, answer.frame)
        } else if (answer.status === "ended" || answer.status === "lost") {
            deliver(room, {
                flags: 0,
                tick: room.lastTick,
                secondsLeft: 0,
                generation: room.lastGeneration,
                players: [],
                meta: [],
                events: [],
            })
        }
        if (answer.status === "ended" || answer.status === "lost") finishRoom(room)
    }

    function applyFrame(room: RoomFollow, base64: string): void {
        if (room.schema === undefined) {
            hello(room)
            return
        }
        let frame: RoomFrame
        try {
            frame = decodeRoomFrame(room.schema, base64Bytes(base64))
        } catch (error) {
            log(
                `Live: room ${room.name}: a frame did not decode (${error instanceof Error ? error.message : String(error)})`,
            )
            return
        }
        const ended = (frame.flags & ROOM_FLAG_ENDED) !== 0
        if (frame.generation === room.lastGeneration && frame.tick <= room.lastTick && !ended) {
            return // not newer than one already shown (a hello's frame racing the stream)
        }
        if (frame.generation !== room.lastGeneration) room.meta.clear()
        room.lastGeneration = frame.generation
        room.lastTick = frame.tick
        room.status = ended ? "ended" : (frame.flags & ROOM_FLAG_ENDING) !== 0 ? "ending" : "live"
        deliver(room, frame)
        if (ended) finishRoom(room)
        else scheduleRoom(room)
    }

    function deliver(room: RoomFollow, frame: RoomFrame): void {
        for (const entry of frame.meta) {
            const { slot, ...values } = entry
            room.meta.set(slot as number, values)
        }
        const players = frame.players.map(
            (player) =>
                ({ ...room.meta.get(player.slot as number), ...player }) as Record<string, unknown> & {
                    slot: number
                    ackSeq: number
                },
        )
        const you = room.you === null ? undefined : players.find((player) => player.slot === room.you)
        if (you !== undefined) room.unacked = room.unacked.filter((entry) => !isAcked(entry.seq, you.ackSeq))
        const snapshot: LiveRoomSnapshot = {
            status: room.status,
            tick: frame.tick,
            secondsLeft: frame.secondsLeft,
            generation: frame.generation,
            positionsOnly: (frame.flags & ROOM_FLAG_POSITIONS_ONLY) !== 0,
            players,
            events: frame.events,
            you,
            unacked: [...room.unacked],
        }
        for (const subscriber of [...room.subscribers]) {
            try {
                subscriber.next(snapshot)
            } catch (error) {
                console.error("Live room subscriber failed", error)
            }
        }
    }

    function flushInput(room: RoomFollow): void {
        const latest = room.latest
        if (latest === undefined || room.done) return
        room.latest = undefined
        room.seq += 1
        room.lastSendMs = now()
        const entry = { seq: room.seq, input: latest.input }
        room.unacked.push(entry)
        if (room.unacked.length > 64) room.unacked.shift()
        // Never retried: the next input supersedes it.
        post(roomPath(room, "input"), { session: room.session, ...entry })
            .then(() => {
                if (room.you === null) hello(room) // learn this user's slot after the first input
            })
            .catch((error: unknown) => {
                const status = statusOf(error)
                if (status === 403 || status === 404) dropRoom(room, error)
                else if (status === 409 || status === 410) hello(room)
            })
    }

    /** The gap check while the stream carries the room; otherwise the fallback poll at the room's hz. */
    function scheduleRoom(room: RoomFollow): void {
        if (room.gapTimer !== undefined) clearTimer(room.gapTimer)
        if (room.pollTimer !== undefined) clearTimer(room.pollTimer)
        room.gapTimer = undefined
        room.pollTimer = undefined
        if (room.done || closed || !rooms.has(room.key) || options.visibility?.hidden() === true) return
        if (live && roomTopics.has(room.topic)) {
            room.notLiveSinceMs = undefined
            room.gapTimer = setTimer(() => {
                room.gapTimer = undefined
                hello(room)
            }, LIVE_ROOM_GAP_MS)
            return
        }
        // Not while a stream is still opening: the poll starts 2 s after the room lost (or never had) the stream.
        room.notLiveSinceMs ??= now()
        const wait = Math.max(1000 / room.hz, room.notLiveSinceMs + LIVE_ROOM_GAP_MS - now())
        room.pollTimer = setTimer(() => {
            room.pollTimer = undefined
            hello(room, true)
        }, wait)
    }

    /** The match is over: no more hellos, polls or inputs. */
    function finishRoom(room: RoomFollow): void {
        room.done = true
        for (const timer of [room.gapTimer, room.pollTimer, room.sendTimer]) {
            if (timer !== undefined) clearTimer(timer)
        }
        room.gapTimer = undefined
        room.pollTimer = undefined
        room.sendTimer = undefined
    }

    function removeRoom(room: RoomFollow): void {
        if (!rooms.delete(room.key)) return
        finishRoom(room)
        roomTopics.delete(room.topic)
        if (follows.size + rooms.size === 0) {
            disconnect()
            setLive(false)
        }
    }

    function dropRoom(room: RoomFollow, error: unknown): void {
        const subscribers = [...room.subscribers]
        room.subscribers.clear()
        removeRoom(room)
        for (const subscriber of subscribers) {
            try {
                subscriber.error?.(error)
            } catch (handlerError) {
                console.error("Live room subscriber failed", handlerError)
            }
        }
    }

    const stopVisibility = options.visibility?.subscribe(() => {
        if (options.visibility?.hidden() === true) return
        // Shown again: catch up at once, then the stream or the poll carries on.
        for (const follow of follows.values()) {
            refetch(follow, live ? "refetch" : "poll")
        }
        for (const room of rooms.values()) hello(room)
    })

    return {
        query<T>(path: string, queryOptions: LiveQueryOptions): LiveQuery<T> {
            const ids = [...new Set(queryOptions.ids ?? [])].sort()
            const key = JSON.stringify([path, queryOptions.on, ids])
            return {
                subscribe(next, error) {
                    const subscriber: Subscriber = { next: next as (value: unknown) => void, error }
                    let follow = follows.get(key)
                    if (follow === undefined) {
                        follow = {
                            key,
                            path,
                            on: queryOptions.on,
                            ids,
                            subscribers: new Set(),
                            hasValue: false,
                            value: undefined,
                            inFlight: false,
                            dirty: false,
                            dirtyKind: "refetch",
                            lastFetchMs: 0,
                            listTimer: undefined,
                            pollTimer: undefined,
                        }
                        follows.set(key, follow)
                        follow.subscribers.add(subscriber)
                        closed = false
                        setMode()
                        refetch(follow, "refetch")
                        // Several follows mounted in one tick share one ticket.
                        scheduleConnect(0)
                    } else {
                        follow.subscribers.add(subscriber)
                        if (follow.hasValue) next(follow.value as T)
                    }
                    const mine = follow
                    let active = true
                    return () => {
                        if (!active) return
                        active = false
                        mine.subscribers.delete(subscriber)
                        if (mine.subscribers.size === 0) remove(mine)
                    }
                },
            }
        },
        room<P, E, I>(name: string, id: string): LiveRoom<P, E, I> {
            const key = `${name}\u0000${id}`
            return {
                subscribe(next, error) {
                    const subscriber: RoomSubscriber = {
                        next: next as (snapshot: LiveRoomSnapshot) => void,
                        error,
                    }
                    let room = rooms.get(key)
                    if (room === undefined) {
                        room = newRoom(key, name, id)
                        rooms.set(key, room)
                        room.subscribers.add(subscriber)
                        closed = false
                        setMode()
                        hello(room)
                        scheduleConnect(0)
                    } else {
                        room.subscribers.add(subscriber)
                    }
                    const mine = room
                    let active = true
                    return () => {
                        if (!active) return
                        active = false
                        mine.subscribers.delete(subscriber)
                        if (mine.subscribers.size === 0) removeRoom(mine)
                    }
                },
                send(input) {
                    const room = rooms.get(key)
                    if (room === undefined || room.done) return
                    room.latest = { input }
                    if (room.sendTimer !== undefined) return
                    const wait = Math.max(0, room.lastSendMs + 1000 / (2 * room.hz) - now())
                    room.sendTimer = setTimer(() => {
                        room.sendTimer = undefined
                        flushInput(room)
                    }, wait)
                },
            }
        },
        stats: () => ({ ...stats }),
        reconnect() {
            if (follows.size + rooms.size > 0) {
                attempt = 0
                scheduleConnect(0)
            }
        },
        close() {
            closed = true
            for (const follow of [...follows.values()]) remove(follow)
            for (const room of [...rooms.values()]) removeRoom(room)
            disconnect()
            stopVisibility?.()
        },
    }
}
