import {
    FREE_ROOM_BUDGET,
    roomFieldProblems,
    roomsAtOnce,
    worstCaseChargedBytes,
    worstCaseFrameBytes,
    type RoomFields,
} from "./LiveRoomFrame.js"

/**
 * `liveRoom`: a real-time match the kit runs (docs/live.md "Rooms").
 *
 *     export const arenaRoom = liveRoom<ArenaState, ArenaInput, ArenaPlayer>("arena", {
 *         hz: 10, maxPlayers: 6, seconds: 180, path: "/api/matches/**",
 *         fields: { player: { x: field.cm(), z: field.cm(), yaw: field.angle() }, meta: { name: field.text(8) } },
 *         admit: async ({ id, user }) => await matches.isPlayer(id, user.userId),
 *         init: () => ({ bots: [] }),
 *         input: (raw) => clampInput(raw),
 *         step: (state, tick) => { for (const p of tick.players) move(p) },
 *         onEnd: async (state, reason) => { if (state) await matches.save(state) },
 *     })
 *
 * The app writes pure hooks; the kit owns the rest: one owner (the `rooms`
 * export, maxInstances 1, with a lease row), the tick clock, inputs with
 * client sequence numbers, the packed snapshot every tick, membership, the
 * caps, pausing, draining and the one `onEnd`. A room declared without `hz`
 * or `step` is a channel: `room.publish(id, data)` for cursors and presence,
 * with the same admission.
 */

/** Who is asking (the request's signed-in caller; guests included). */
export interface RoomUser {
    userId: string
    isGuest: boolean
}

/** Why a room ended: its deadline, the app's `end()`, drained by a deploy, or lost with its owner. */
export type RoomEndReason = "deadline" | "ended" | "drained" | "lost"

/** One player of a running room: the kit's fields plus the declared `player` and `meta` fields. */
export type RoomPlayer<I = unknown, P extends object = Record<string, unknown>> = P & {
    /** 0 .. maxPlayers - 1, stable for the match. */
    readonly slot: number
    /** The user's id, or `bot:<key>` for a bot. */
    readonly userId: string
    readonly bot: boolean
    /** The latest validated input (undefined before the first). */
    input: I | undefined
    /** Whether `input` arrived since the last tick. */
    inputFresh: boolean
}

/** What `step` gets each tick. */
export interface RoomTick<
    I = unknown,
    P extends object = Record<string, unknown>,
    E = Record<string, unknown>,
> {
    readonly id: string
    readonly tick: number
    /** Seconds since the last tick (1 / hz, longer after a pause). */
    readonly dt: number
    readonly secondsLeft: number
    /** Players and bots, by slot. */
    readonly players: readonly RoomPlayer<I, P>[]
    /** A shot, a tag: sent in this tick's frame (at most maxEvents a frame; the rest in the next). */
    emit(event: E): void
    /** Adds a bot (a player with no user) if a slot is free; the same key twice is a no-op. */
    addBot(key: string): RoomPlayer<I, P> | undefined
    /** Ends the match after this tick: onEnd(state, "ended"). */
    end(): void
}

export interface LiveRoomOptions<S, I, P extends object, E> {
    /** Ticks a second (at most 10 on free development). Omit, with `step`, for a channel. */
    hz?: number
    /** Players (and bots) per room. */
    maxPlayers: number
    /** Followers who never play (they count in the room's fan-out). Default 0. */
    spectators?: number
    /** The match length; the room ends with onEnd(state, "deadline"). Default 180. */
    seconds?: number
    /**
     * The most a frame may be charged (bytes, the relay's whole SSE frame).
     * Default: the largest frame the declared fields can make. A frame over
     * it fails the room's size test in CI; at run time it goes out with
     * positions only and `room_snapshot_too_large` is logged once.
     */
    snapshotBytes?: number
    /** Events a frame carries (the rest wait for the next). Default maxPlayers. */
    maxEvents?: number
    /**
     * The app's own REST routes for these matches (for example
     * "/api/matches/**"): they run on the `rooms` export, where room.get
     * and room.send work (the site routes them there; the api export
     * forwards them when called directly).
     */
    path?: string | string[]
    /** The packed snapshot's fields. Required for a timed room. */
    fields?: RoomFields
    /** Whether `user` may follow room `id`. Re-run on every ticket and on a player's first input. */
    admit(request: { id: string; user: RoomUser }): boolean | Promise<boolean>
    /** The match's starting state, made when the room starts (first hello, input, get or send). */
    init?(id: string): S | Promise<S>
    /** A player (or bot) joined: place it. */
    join?(state: S, player: RoomPlayer<I, P>): void
    /** Validates one input; undefined drops it. */
    input?(raw: unknown, player: RoomPlayer<I, P>): I | undefined
    /** One tick: move players and bots, decide hits, emit events. Pure: no awaits, no I/O. */
    step?(state: S, tick: RoomTick<I, P, E>): void
    /** What room.get returns besides the players (default: the state as is). */
    view?(state: S): unknown
    /** Once per room: save the result. `state` is null when the room was lost with its owner. */
    onEnd?(state: S | null, reason: RoomEndReason, room: { id: string }): void | Promise<void>
}

export interface LiveRoomDefinition<
    S = unknown,
    I = unknown,
    P extends object = Record<string, unknown>,
    E = Record<string, unknown>,
> {
    readonly name: string
    readonly options: LiveRoomOptions<S, I, P, E>
    /** Ticks a second; 0 for a channel. */
    readonly hz: number
    readonly seconds: number
    readonly spectators: number
    readonly maxEvents: number
    /** The charged size of the largest frame the fields make (ids of 40 characters). */
    readonly worstCaseBytes: number
    /** The cap a frame is held to (snapshotBytes, or worstCaseBytes). */
    readonly snapshotBytes: number
    /** Path prefixes from `path`, without the trailing "/**". */
    readonly pathPrefixes: string[]
}

/** Any room, as the registry (LiveRooms.ts) lists them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a list of rooms with different state types
export type AnyLiveRoom = LiveRoomDefinition<any, any, any, any>

/** Room names: a lowercase letter then 2 to 31 letters, digits or "-" (at least 3, so never a table topic's "r", "t", "b" or "op"). */
export const ROOM_NAME_PATTERN = /^[a-z][a-z0-9-]{2,31}$/
/** Room ids: the app's match id, letters, digits, "_" and "-", at most 40. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/
/** The longest a timed room may run: the rooms export's timeout is the longest room plus 60 s, at most 3,600 s. */
export const ROOM_MAX_SECONDS = 3540
/** Meta entries a frame carries (round-robin). */
export const ROOM_META_PER_TICK = 1

/**
 * Declares a room. Throws at module load when it cannot run on free
 * development: a tick rate over the per-topic publish rate, a frame so large
 * that not even one room fits, or fields that do not pack.
 */
export function liveRoom<
    S,
    I = unknown,
    P extends object = Record<string, unknown>,
    E = Record<string, unknown>,
>(name: string, options: LiveRoomOptions<S, I, P, E>): LiveRoomDefinition<S, I, P, E> {
    const problems: string[] = []
    if (!ROOM_NAME_PATTERN.test(name)) {
        problems.push(`the name "${name}" must be a lowercase letter then 2 to 31 letters, digits or "-"`)
    }
    const timed = options.hz !== undefined || options.step !== undefined
    const hz = options.hz ?? 0
    if (timed && (options.hz === undefined || options.step === undefined)) {
        problems.push("a timed room declares both hz and step (a channel declares neither)")
    }
    if (timed && !(Number.isInteger(hz) && hz >= 1)) problems.push("hz is a whole number of ticks a second")
    if (timed && hz > FREE_ROOM_BUDGET.topicPublishesPerSecond) {
        problems.push(
            `hz ${hz} is over the relay's ${FREE_ROOM_BUDGET.topicPublishesPerSecond} publishes a second per topic on free development`,
        )
    }
    if (!(Number.isInteger(options.maxPlayers) && options.maxPlayers >= 1 && options.maxPlayers <= 64)) {
        problems.push("maxPlayers is 1 to 64")
    }
    const seconds = options.seconds ?? 180
    if (!(Number.isInteger(seconds) && seconds >= 1 && seconds <= ROOM_MAX_SECONDS)) {
        problems.push(`seconds is 1 to ${ROOM_MAX_SECONDS}`)
    }
    const spectators = options.spectators ?? 0
    const maxEvents = options.maxEvents ?? options.maxPlayers
    if (!(Number.isInteger(maxEvents) && maxEvents >= 0 && maxEvents <= 64))
        problems.push("maxEvents is 0 to 64")
    let worstCaseBytes = 0
    if (timed) {
        if (options.fields === undefined) {
            problems.push("a timed room declares its fields (the packed snapshot)")
        } else {
            problems.push(...roomFieldProblems(options.fields))
            worstCaseBytes = worstCaseChargedBytes(
                name,
                worstCaseFrameBytes(options.fields, options.maxPlayers, maxEvents, ROOM_META_PER_TICK),
            )
        }
    }
    const snapshotBytes = options.snapshotBytes ?? worstCaseBytes
    if (timed && problems.length === 0) {
        const rooms = roomsAtOnce(FREE_ROOM_BUDGET, {
            hz,
            chargedBytes: snapshotBytes,
            followers: options.maxPlayers + spectators,
        })
        if (rooms < 1) {
            problems.push(
                `not even one room fits free development: ${options.maxPlayers + spectators} followers at ${hz} Hz ` +
                    `and ${snapshotBytes} B frames is over ${FREE_ROOM_BUDGET.fanoutBytesPerSecond} B/s of fan-out; ` +
                    "send fewer fields, fewer events or a lower hz",
            )
        }
    }
    const paths =
        options.path === undefined ? [] : Array.isArray(options.path) ? options.path : [options.path]
    const pathPrefixes: string[] = []
    for (const path of paths) {
        if (!/^(\/[A-Za-z0-9._~-]+)+(\/\*\*)?$/.test(path) || path.startsWith("/api/_")) {
            problems.push(`path "${path}" is a route prefix like "/api/matches/**"`)
        } else {
            pathPrefixes.push(path.replace(/\/\*\*$/, ""))
        }
    }
    if (problems.length > 0) {
        throw new Error(`liveRoom("${name}"): ${problems.join("; ")}.`)
    }
    return {
        name,
        options,
        hz,
        seconds,
        spectators,
        maxEvents,
        worstCaseBytes,
        snapshotBytes,
        pathPrefixes,
    }
}

/** Problems with a set of rooms (the registry test and boot fail on any). */
export function liveRoomRegistryProblems(rooms: readonly AnyLiveRoom[]): string[] {
    const problems: string[] = []
    const names = new Set<string>()
    for (const room of rooms) {
        if (names.has(room.name)) problems.push(`two rooms are named "${room.name}"`)
        names.add(room.name)
    }
    return problems
}

/** The `rooms` export's timeout for these rooms: the longest room plus 60 s, at most 3,600 s. */
export function roomsTimeoutSeconds(rooms: readonly { seconds: number; hz: number }[]): number {
    const longest = Math.max(0, ...rooms.filter((room) => room.hz > 0).map((room) => room.seconds))
    return Math.min(3600, Math.max(60, longest + 60))
}
