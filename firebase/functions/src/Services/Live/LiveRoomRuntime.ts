/* eslint-disable drizzle/enforce-delete-with-where -- in-memory Maps and Sets only; this file has no tables */
import { randomBytes, randomUUID } from "node:crypto"
import { getLiveRelayWrapper } from "../../DependencyWrappers/LiveRelayWrapper/index.js"
import type { LiveFrameDelivery } from "../../DependencyWrappers/LiveRelayWrapper/LiveRelayWrapper.js"
import { liveConfig } from "./LiveConfig.js"
import {
    ROOM_ID_PATTERN,
    ROOM_META_PER_TICK,
    type AnyLiveRoom,
    type LiveRoomDefinition,
    type RoomEndReason,
    type RoomPlayer,
    type RoomTick,
    type RoomUser,
} from "./LiveRoom.js"
import {
    chargedFrameBytes,
    FREE_ROOM_BUDGET,
    packFrame,
    PUBLISHED_ROOM_BUDGET,
    RELAY_MIN_FRAME_BYTES,
    ROOM_FLAG_ENDED,
    ROOM_FLAG_ENDING,
    ROOM_FLAG_POSITIONS_ONLY,
    roomSchemaJson,
    roomTopic,
    type RoomBudget,
    type RoomSchemaJson,
} from "./LiveRoomFrame.js"
import { sqlLiveRoomStore, type LiveRoomStore } from "./LiveRoomStore.js"

/**
 * The engine behind `liveRoom` (docs/live.md "Rooms"). One per process; the
 * rooms live in this process's memory, which is the only copy because the
 * `rooms` export runs with maxInstances 1 and the lease row
 * (LiveRoomStore) keeps any second instance (a deploy, a restart) from
 * taking a room over.
 *
 * - Ticks: a drift-corrected clock (tick n at start + n / hz) that never
 *   waits for a publish; a tick whose previous frame is still in flight
 *   sends nothing (the next frame is complete anyway).
 * - Pause: no followers (every publish answers how many streams it reached)
 *   and no activity (stream input, room.send, room.get, hello) for 10 s.
 *   The next activity resumes the room. The deadline never moves.
 * - Drain: a beat that finds the row `wanted` (another instance got traffic
 *   for the room) marks the room ending; only then does 15 s without input
 *   end it, with onEnd(state, "drained"). SIGTERM ends every room at once
 *   with "drained" (Cloud Run gives 10 s).
 * - Lost: a row whose beat is older than 15 s is finalised once with
 *   onEnd(null, "lost"), when a room process boots or someone says hello.
 * - Caps: the rooms of an environment share its publish ceiling and fan-out
 *   budget; one that does not fit is refused 429 room_full. On free
 *   development, 4 room-hours a day.
 */

export const ROOM_BEAT_MS = 5_000
export const ROOM_STALE_MS = 15_000
export const ROOM_PAUSE_MS = 10_000
export const ROOM_DRAIN_IDLE_MS = 15_000
/** Room-hours free development allows per environment per day. */
export const ROOM_FREE_SECONDS_PER_DAY = 4 * 3600
/** The CPU hold lasts at most the match plus this. */
export const ROOM_HOLD_EXTRA_MS = 30_000
/** Frames of one room in flight to the relay at once; a tick past it sends nothing. */
export const ROOM_FRAMES_IN_FLIGHT = 2

export type RoomStatus = "live" | "ending" | "ended" | "lost"

/** A refusal with the HTTP status the routes answer. */
export class RoomRefusal extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly retryAfterSeconds?: number,
    ) {
        super(message)
        this.name = "RoomRefusal"
    }
}

export interface RoomClock {
    now(): number
    setTimeout(callback: () => void, ms: number): unknown
    clearTimeout(handle: unknown): void
}

export interface RoomRelay {
    /** One frame; `timeoutMs`: give up (undefined) after this long. */
    publish(topic: string, frame: string, timeoutMs?: number): Promise<LiveFrameDelivery | undefined>
    disconnectUser(userId: string): void
}

/** Keeps the instance's CPU while a room runs (a self-request); returns how to stop it. */
export type RoomHold = (room: { name: string; id: string; token: string; untilMs: number }) => () => void

export interface LiveRoomRuntimeDependencies {
    rooms: () => readonly AnyLiveRoom[]
    store?: LiveRoomStore
    clock?: RoomClock
    relay?: RoomRelay
    hold?: RoomHold
    owner?: string
    log?: (level: "info" | "warn" | "error", message: string) => void
}

/**
 * Room admission, the one function every door uses (hello, the fallback
 * poll, a player's first input, and the live ticket in LiveQueryTicket.ts):
 * refused when the user was kicked from the room, then when `admit` does
 * not answer exactly true. Throws a 403 RoomRefusal.
 */
export async function admitRoomUser(
    def: {
        name: string
        options: { admit(request: { id: string; user: RoomUser }): boolean | Promise<boolean> }
    },
    id: string,
    user: RoomUser,
    isKicked: (name: string, id: string, userId: string) => Promise<boolean>,
): Promise<void> {
    if (await isKicked(def.name, id, user.userId)) {
        throw new RoomRefusal(403, "room_kicked", "You were removed from this match.")
    }
    let admitted: unknown
    try {
        admitted = await def.options.admit({ id, user })
    } catch {
        admitted = false
    }
    if (admitted !== true) {
        throw new RoomRefusal(403, "room_not_admitted", "You are not in this match.")
    }
}

export interface RoomHelloAnswer {
    status: RoomStatus
    hz: number
    schema: RoomSchemaJson | null
    /** Your slot, when you play in the room. */
    you: number | null
    secondsLeft: number
    /** The latest frame (base64), so a client renders before the next tick. */
    frame: string | null
}

interface PlayerState {
    /** The client connection whose counter lastSeq is (a reload or re-subscribe starts a new one). */
    session: string | undefined
    lastSeq: number
    /** The meta as last sent, to send a changed name or score first. */
    metaSent: string
}

type AnyPlayer = RoomPlayer<unknown, Record<string, unknown>>
type AnyRoom = LiveRoomDefinition<unknown, unknown, Record<string, unknown>, Record<string, unknown>>

interface Room {
    def: AnyRoom
    id: string
    topic: string
    state: unknown
    players: Map<string, AnyPlayer>
    slots: (AnyPlayer | undefined)[]
    internal: Map<AnyPlayer, PlayerState>
    kicked: Set<string>
    status: "live" | "ending"
    startedMs: number
    deadlineMs: number
    tick: number
    nextTickMs: number
    lastTickMs: number
    lastActivityMs: number
    lastFollowedMs: number
    lastInputMs: number
    drainStartMs: number
    paused: boolean
    ended: boolean
    endRequested: boolean
    timer: unknown
    /** Frames sent and not yet answered. */
    publishing: number
    events: Record<string, unknown>[]
    metaCursor: number
    lastFrame: string | null
    tooLargeLogged: boolean
    stepFailedLogged: boolean
    holdToken: string
    stopHold?: () => void
    /** Hold requests waiting for this room to end or pause. */
    holdWaiters: Set<() => void>
}

export class LiveRoomRuntime {
    private readonly store: LiveRoomStore
    private readonly clock: RoomClock
    private readonly relay: RoomRelay
    private readonly hold: RoomHold | undefined
    readonly owner: string
    private readonly log: NonNullable<LiveRoomRuntimeDependencies["log"]>
    private readonly rooms = new Map<string, Room>()
    private readonly starting = new Map<string, Promise<Room>>()
    /** One byte per process, in every frame: a client sees a new owner as a new generation. */
    private readonly generation = randomBytes(1)[0]!
    private budget: RoomBudget = FREE_ROOM_BUDGET
    /** Rooms between the capacity check and running (start awaits the lease). */
    private readonly reserved = new Map<object, AnyRoom>()
    private beatTimer: unknown
    private booted: Promise<void> | undefined

    constructor(private readonly dependencies: LiveRoomRuntimeDependencies) {
        this.store = dependencies.store ?? sqlLiveRoomStore
        this.clock = dependencies.clock ?? {
            now: () => Date.now(),
            setTimeout: (callback, ms) => {
                const handle = setTimeout(callback, ms)
                handle.unref?.()
                return handle
            },
            clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        }
        this.relay = dependencies.relay ?? defaultRelay()
        this.hold = dependencies.hold
        this.owner = dependencies.owner ?? `rooms-${randomUUID()}`
        this.log =
            dependencies.log ??
            ((level, message) => {
                if (level === "error") console.error(message)
                else if (level === "warn") console.warn(message)
                else console.info(message)
            })
    }

    /** The room definition, or a 404 refusal. */
    definition(name: string): AnyRoom {
        const def = this.dependencies.rooms().find((room) => room.name === name) as AnyRoom | undefined
        if (def === undefined) {
            throw new RoomRefusal(
                404,
                "room_unknown",
                `No room is named "${name}" (Services/Live/LiveRooms.ts).`,
            )
        }
        return def
    }

    /** Finalises rooms left behind by a previous process (once per process, before its first room). */
    boot(): Promise<void> {
        this.booted ??= this.finaliseStale().then(
            () => undefined,
            (error: unknown) => {
                this.log("warn", `[Live] rooms: finalising stale rooms failed: ${message(error)}`)
            },
        )
        return this.booted
    }

    private async finaliseStale(only?: { name: string; id: string }): Promise<boolean> {
        const now = this.clock.now()
        const lost = await this.store.finaliseStale(now - ROOM_STALE_MS, now, only)
        for (const row of lost) {
            const def = this.dependencies.rooms().find((room) => room.name === row.name) as
                AnyRoom | undefined
            this.log(
                "warn",
                `[Live] room ${row.name}/${row.id} was lost with its owner (no beat for ${ROOM_STALE_MS / 1000} s)`,
            )
            await this.runOnEnd(def, null, "lost", row.id)
        }
        return lost.length > 0
    }

    private key(name: string, id: string): string {
        return `${name}\u0000${id}`
    }

    /** The running room, starting it if needed; refusals carry their HTTP status. */
    private async ensure(def: AnyRoom, id: string): Promise<Room> {
        if (def.hz === 0) {
            throw new RoomRefusal(
                400,
                "room_is_channel",
                `"${def.name}" is a channel: use room.publish(id, data).`,
            )
        }
        if (!ROOM_ID_PATTERN.test(id)) {
            throw new RoomRefusal(400, "room_id_invalid", 'Room ids are 1 to 40 letters, digits, "_" or "-".')
        }
        const key = this.key(def.name, id)
        const running = this.rooms.get(key)
        if (running !== undefined) return running
        let pending = this.starting.get(key)
        if (pending === undefined) {
            pending = this.start(def, id).finally(() => this.starting.delete(key))
            this.starting.set(key, pending)
        }
        return pending
    }

    private async start(def: AnyRoom, id: string): Promise<Room> {
        // Reserved before any await, so concurrent starts cannot both pass the check.
        const reservation = this.reserveCapacity(def)
        try {
            await this.boot()
            await this.assertRoomHours()
            return await this.open(def, id)
        } finally {
            this.reserved.delete(reservation)
        }
    }

    private async open(def: AnyRoom, id: string): Promise<Room> {
        const now = this.clock.now()
        const deadlineMs = now + def.seconds * 1000
        const result = await this.store.start({
            name: def.name,
            id,
            owner: this.owner,
            nowMs: now,
            deadlineMs,
        })
        if (!result.started) {
            const row = result.row
            if (row.state === "ended") throw new RoomRefusal(410, "room_ended", "This match is over.")
            if (row.state === "lost")
                throw new RoomRefusal(410, "room_lost", "This match ended when its server restarted.")
            if (now - row.beatMs < ROOM_STALE_MS) {
                // Its owner is alive (a deploy is under way): it drains the room.
                await this.store.want(def.name, id)
                throw new RoomRefusal(
                    409,
                    "room_ending",
                    "This match is ending (the server is being replaced).",
                    5,
                )
            }
            await this.finaliseStale({ name: def.name, id })
            throw new RoomRefusal(410, "room_lost", "This match ended when its server restarted.")
        }
        let state: unknown
        try {
            state = (await def.options.init?.(id)) ?? {}
        } catch (error) {
            await this.store.end(def.name, id, this.owner, "lost", this.clock.now())
            throw error
        }
        const room: Room = {
            def,
            id,
            topic: roomTopic(def.name, id),
            state,
            players: new Map(),
            slots: new Array(def.options.maxPlayers).fill(undefined),
            internal: new Map(),
            kicked: new Set(),
            status: "live",
            startedMs: now,
            deadlineMs,
            tick: 0,
            nextTickMs: now,
            lastTickMs: now - 1000 / def.hz,
            lastActivityMs: now,
            lastFollowedMs: now,
            lastInputMs: now,
            drainStartMs: 0,
            paused: false,
            ended: false,
            endRequested: false,
            timer: undefined,
            publishing: 0,
            events: [],
            metaCursor: 0,
            lastFrame: null,
            tooLargeLogged: false,
            stepFailedLogged: false,
            holdToken: randomUUID(),
            holdWaiters: new Set(),
        }
        this.rooms.set(this.key(def.name, id), room)
        this.startHold(room)
        this.ensureBeat()
        this.schedule(room)
        return room
    }

    /**
     * Refuses a room the environment's publish ceiling, fan-out budget or
     * streams cannot take, counting running rooms and rooms still starting;
     * synchronous, so it is atomic for concurrent starts. Returns the
     * reservation, released once the room runs (or failed to start).
     */
    private reserveCapacity(def: AnyRoom): object {
        const budget = this.budget
        const cost = (room: AnyRoom) => ({
            publishes: room.hz,
            bytes:
                Math.max(room.snapshotBytes, RELAY_MIN_FRAME_BYTES) *
                (room.options.maxPlayers + room.spectators) *
                room.hz,
        })
        let publishes = cost(def).publishes
        let bytes = cost(def).bytes
        let soonestEndMs = Number.POSITIVE_INFINITY
        let streams = def.options.maxPlayers + def.spectators
        for (const room of this.rooms.values()) {
            publishes += cost(room.def).publishes
            bytes += cost(room.def).bytes
            streams += room.def.options.maxPlayers + room.def.spectators
            soonestEndMs = Math.min(soonestEndMs, room.deadlineMs)
        }
        for (const starting of this.reserved.values()) {
            publishes += cost(starting).publishes
            bytes += cost(starting).bytes
            streams += starting.options.maxPlayers + starting.spectators
        }
        const now = this.clock.now()
        const retryAfterSeconds = Number.isFinite(soonestEndMs)
            ? Math.max(1, Math.ceil((soonestEndMs - now) / 1000))
            : 5
        if (
            publishes > budget.publishesPerSecond ||
            bytes > budget.fanoutBytesPerSecond ||
            streams > budget.streams
        ) {
            throw new RoomRefusal(
                429,
                "room_full",
                `Every room this environment can run at once is running (${budget.tier === "FREE" ? "free development" : "published"}: ` +
                    `${budget.publishesPerSecond} frames a second, ${budget.fanoutBytesPerSecond} B/s of fan-out and ${budget.streams} streams across rooms).`,
                retryAfterSeconds,
            )
        }
        const reservation = {}
        this.reserved.set(reservation, def)
        return reservation
    }

    /** Free development: 4 room-hours a day per environment. */
    private async assertRoomHours(): Promise<void> {
        const budget = this.budget
        const now = this.clock.now()
        if (budget.tier === "FREE") {
            const used = await this.store.roomSecondsSince(now - 24 * 3600_000, now)
            if (used >= ROOM_FREE_SECONDS_PER_DAY) {
                throw new RoomRefusal(
                    429,
                    "room_full",
                    `Free development runs ${ROOM_FREE_SECONDS_PER_DAY / 3600} room-hours a day per environment, and today's are used; publish the project for more.`,
                    3600,
                )
            }
        }
    }

    // ---- the clock -----------------------------------------------------------

    private schedule(room: Room): void {
        if (room.paused || room.ended) return
        const delay = Math.max(0, room.nextTickMs - this.clock.now())
        room.timer = this.clock.setTimeout(() => {
            room.timer = undefined
            this.runTick(room)
        }, delay)
    }

    private runTick(room: Room): void {
        if (room.ended || room.paused) return
        const now = this.clock.now()
        if (now >= room.deadlineMs) {
            void this.end(room, "deadline")
            return
        }
        if (
            room.status === "ending" &&
            now - Math.max(room.lastInputMs, room.drainStartMs) >= ROOM_DRAIN_IDLE_MS
        ) {
            void this.end(room, "drained")
            return
        }
        if (now - room.lastActivityMs >= ROOM_PAUSE_MS && now - room.lastFollowedMs >= ROOM_PAUSE_MS) {
            this.pause(room)
            return
        }
        const period = 1000 / room.def.hz
        const dt = Math.max(period, now - room.lastTickMs) / 1000
        room.lastTickMs = now
        room.tick += 1
        this.step(room, dt, now)
        this.publish(room, now)
        if (room.endRequested) {
            void this.end(room, "ended")
            return
        }
        room.nextTickMs += period
        if (room.nextTickMs < now - period) {
            // Far behind (a stalled CPU): skip the missed ticks rather than burst them.
            room.nextTickMs = now + period
        }
        this.schedule(room)
    }

    private step(room: Room, dt: number, now: number): void {
        const step = room.def.options.step
        if (step === undefined) return
        const players = room.slots.filter((player): player is AnyPlayer => player !== undefined)
        const tick: RoomTick<unknown, Record<string, unknown>, Record<string, unknown>> = {
            id: room.id,
            tick: room.tick,
            dt,
            secondsLeft: Math.max(0, (room.deadlineMs - now) / 1000),
            players,
            emit: (event) => {
                room.events.push(event)
                // Bounded: a room that emits faster than frames carry drops the oldest.
                if (room.events.length > room.def.maxEvents * 4)
                    room.events.splice(0, room.events.length - room.def.maxEvents * 4)
            },
            addBot: (key) => this.addPlayer(room, `bot:${key}`, true),
            end: () => {
                room.endRequested = true
            },
        }
        try {
            step(room.state, tick)
        } catch (error) {
            if (!room.stepFailedLogged) {
                room.stepFailedLogged = true
                this.log(
                    "error",
                    `[Live] room ${room.def.name}/${room.id}: step threw (logged once per room): ${message(error)}`,
                )
            }
        }
        for (const player of players) player.inputFresh = false
    }

    /**
     * The frame for the room as it is now (base64), within the room's cap.
     * It takes its events off the queue and marks its meta sent; `undo`
     * puts both back, for a frame the relay refused or never answered.
     */
    private frame(room: Room, now: number, ended = false): { frame: string; undo: () => void } {
        const fields = room.def.options.fields!
        const players = room.slots
            .filter((player): player is AnyPlayer => player !== undefined)
            .map((player) => ({
                slot: player.slot,
                ackSeq: room.internal.get(player)?.lastSeq ?? 0,
                values: player as unknown as Record<string, unknown>,
            }))
        const meta = this.nextMeta(room)
        const events = room.events.slice(0, room.def.maxEvents)
        const flags = (ended ? ROOM_FLAG_ENDED : 0) | (room.status === "ending" ? ROOM_FLAG_ENDING : 0)
        const base = {
            tick: room.tick,
            tenthsLeft: Math.max(0, (room.deadlineMs - now) / 100),
            generation: this.generation,
            players,
        }
        let frame = packFrame(fields, { ...base, flags, meta, events }).toString("base64")
        const charged = chargedFrameBytes(room.topic, frame.length)
        if (charged > Math.max(room.def.snapshotBytes, RELAY_MIN_FRAME_BYTES)) {
            if (!room.tooLargeLogged) {
                room.tooLargeLogged = true
                this.log(
                    "error",
                    `[Live] room_snapshot_too_large ${JSON.stringify({ room: room.def.name, bytes: charged, cap: room.def.snapshotBytes })}: ` +
                        "sending positions only (no meta, no events) for this room; raise snapshotBytes or send fewer fields",
                )
            }
            frame = packFrame(fields, {
                ...base,
                flags: flags | ROOM_FLAG_POSITIONS_ONLY,
                meta: [],
                events: [],
            }).toString("base64")
            // Events stay queued (bounded by emit): a frame that fits again carries them.
            return { frame, undo: () => undefined }
        }
        room.events.splice(0, events.length)
        const player = meta.length > 0 ? room.slots[meta[0]!.slot] : undefined
        const internal = player === undefined ? undefined : room.internal.get(player)
        const previousMeta = internal?.metaSent
        if (internal !== undefined) internal.metaSent = metaKey(room, player!)
        return {
            frame,
            undo: () => {
                room.events.unshift(...events)
                if (room.events.length > room.def.maxEvents * 4) room.events.length = room.def.maxEvents * 4
                if (internal !== undefined && internal.metaSent === metaKey(room, player!)) {
                    internal.metaSent = previousMeta ?? ""
                }
            },
        }
    }

    /** One player's meta a tick: a changed one first, otherwise the next slot round-robin. */
    private nextMeta(room: Room): { slot: number; values: Record<string, unknown> }[] {
        if (Object.keys(room.def.options.fields?.meta ?? {}).length === 0) return []
        const occupied = room.slots.filter((player): player is AnyPlayer => player !== undefined)
        if (occupied.length === 0) return []
        const changed = occupied.find(
            (player) => room.internal.get(player)?.metaSent !== metaKey(room, player),
        )
        let pick = changed
        if (pick === undefined) {
            pick = occupied[room.metaCursor % occupied.length]
            room.metaCursor = (room.metaCursor + 1) % occupied.length
        }
        return pick === undefined
            ? []
            : [{ slot: pick.slot, values: pick as unknown as Record<string, unknown> }].slice(
                  0,
                  ROOM_META_PER_TICK,
              )
    }

    /**
     * One frame to the relay, never waited for. Frames do not queue behind a
     * slow publish: each has its own short timeout (three ticks, at least
     * 300 ms), up to ROOM_FRAMES_IN_FLIGHT may be in flight, and a tick past
     * that sends nothing (its events wait for the next frame; the next frame
     * is complete anyway). A frame the relay refused puts its events and
     * meta back; one that timed out does not (it may have been delivered, and
     * events go out at most once). With live off there is no relay: nothing
     * is undone. Clients show only frames newer than the last one shown.
     */
    private publish(room: Room, now: number): void {
        if (room.publishing >= ROOM_FRAMES_IN_FLIGHT) return
        const { frame, undo } = this.frame(room, now)
        room.lastFrame = frame
        room.publishing += 1
        const timeoutMs = Math.max(300, 3000 / room.def.hz)
        void this.relay
            .publish(room.topic, frame, timeoutMs)
            .then((delivery) => {
                // undefined: no answer (a timeout), maybe delivered: never resend.
                if (delivery === undefined) return
                if (delivery.refused !== undefined) {
                    undo()
                    return
                }
                if (delivery.delivered > 0) room.lastFollowedMs = this.clock.now()
                if (delivery.tier !== undefined)
                    this.budget = delivery.tier === "FREE" ? FREE_ROOM_BUDGET : PUBLISHED_ROOM_BUDGET
            })
            .catch(() => undefined)
            .finally(() => {
                room.publishing -= 1
            })
    }

    private pause(room: Room): void {
        room.paused = true
        if (room.timer !== undefined) this.clock.clearTimeout(room.timer)
        room.timer = undefined
        this.stopHold(room)
        this.log(
            "info",
            `[Live] room ${room.def.name}/${room.id} paused: no followers and no activity for ${ROOM_PAUSE_MS / 1000} s`,
        )
    }

    /** Activity (stream input, room.send, room.get, hello): resumes a paused room. */
    private touch(room: Room): void {
        const now = this.clock.now()
        room.lastActivityMs = now
        if (!room.paused || room.ended) return
        if (now >= room.deadlineMs) {
            void this.end(room, "deadline")
            return
        }
        room.paused = false
        room.lastFollowedMs = now
        room.nextTickMs = now
        room.lastTickMs = now - 1000 / room.def.hz
        this.startHold(room)
        this.schedule(room)
    }

    // ---- ending --------------------------------------------------------------

    private async end(room: Room, reason: RoomEndReason): Promise<void> {
        if (room.ended) return
        room.ended = true
        if (room.timer !== undefined) this.clock.clearTimeout(room.timer)
        room.timer = undefined
        const now = this.clock.now()
        // The last frame says "ended", so clients stop at once.
        room.lastFrame = this.frame(room, now, true).frame
        void this.relay.publish(room.topic, room.lastFrame).catch(() => undefined)
        this.rooms.delete(this.key(room.def.name, room.id))
        this.stopHold(room)
        let mine = false
        try {
            mine = await this.store.end(room.def.name, room.id, this.owner, reason, now)
        } catch (error) {
            this.log(
                "error",
                `[Live] room ${room.def.name}/${room.id}: recording its end failed: ${message(error)}`,
            )
        }
        if (mine) {
            await this.runOnEnd(room.def, room.state, reason, room.id)
        }
        if (this.rooms.size === 0 && this.beatTimer !== undefined) {
            this.clock.clearTimeout(this.beatTimer)
            this.beatTimer = undefined
        }
    }

    private async runOnEnd(
        def: AnyRoom | undefined,
        state: unknown,
        reason: RoomEndReason,
        id: string,
    ): Promise<void> {
        try {
            await def?.options.onEnd?.(state, reason, { id })
        } catch (error) {
            this.log("error", `[Live] room ${def?.name ?? "?"}/${id}: onEnd threw: ${message(error)}`)
        }
    }

    /** Drains every room (a beat found it wanted, or the process is stopping). */
    private drain(room: Room): void {
        if (room.status === "ending") return
        room.status = "ending"
        room.drainStartMs = this.clock.now()
        this.log(
            "info",
            `[Live] room ${room.def.name}/${room.id} is ending: another instance got traffic for it`,
        )
    }

    /** SIGTERM: Cloud Run gives 10 s, too little to drain, so every room ends now with its state. */
    async stopAll(): Promise<void> {
        await Promise.all([...this.rooms.values()].map((room) => this.end(room, "drained")))
    }

    private ensureBeat(): void {
        if (this.beatTimer !== undefined) return
        const beat = () => {
            this.beatTimer = undefined
            void this.beat().finally(() => {
                if (this.rooms.size > 0 && this.beatTimer === undefined) {
                    this.beatTimer = this.clock.setTimeout(beat, ROOM_BEAT_MS)
                }
            })
        }
        this.beatTimer = this.clock.setTimeout(beat, ROOM_BEAT_MS)
    }

    /** Renews the lease of every room; drains the wanted ones; drops the ones finalised elsewhere. */
    async beat(): Promise<void> {
        const now = this.clock.now()
        let rows: { name: string; id: string; wanted: boolean }[]
        try {
            rows = await this.store.beat(this.owner, now)
        } catch (error) {
            this.log("warn", `[Live] rooms: the lease beat failed: ${message(error)}`)
            return
        }
        const held = new Map(rows.map((row) => [this.key(row.name, row.id), row.wanted]))
        for (const [key, room] of this.rooms) {
            const wanted = held.get(key)
            if (wanted === undefined) {
                this.log(
                    "warn",
                    `[Live] room ${room.def.name}/${room.id} was finalised elsewhere; dropping it`,
                )
                room.ended = true
                if (room.timer !== undefined) this.clock.clearTimeout(room.timer)
                this.rooms.delete(key)
                this.stopHold(room)
                continue
            }
            if (wanted) this.drain(room)
            if (room.paused && now >= room.deadlineMs) void this.end(room, "deadline")
        }
    }

    // ---- the CPU hold ----------------------------------------------------------

    private startHold(room: Room): void {
        if (this.hold === undefined || room.stopHold !== undefined) return
        room.stopHold = this.hold({
            name: room.def.name,
            id: room.id,
            token: room.holdToken,
            untilMs: room.startedMs + room.def.seconds * 1000 + ROOM_HOLD_EXTRA_MS,
        })
    }

    private stopHold(room: Room): void {
        room.stopHold?.()
        room.stopHold = undefined
        for (const release of room.holdWaiters) release()
        room.holdWaiters.clear()
    }

    /**
     * The hold request's handler: resolves when the room pauses, ends or
     * reaches `untilMs`. False at once when the token is not this process's
     * (the request reached another instance).
     */
    async holdOpen(name: string, id: string, token: string): Promise<boolean> {
        const room = this.rooms.get(this.key(name, id))
        if (room === undefined || room.holdToken !== token || room.paused || room.ended) return false
        const untilMs = room.startedMs + room.def.seconds * 1000 + ROOM_HOLD_EXTRA_MS
        await new Promise<void>((resolve) => {
            const timer = this.clock.setTimeout(
                () => {
                    room.holdWaiters.delete(release)
                    resolve()
                },
                Math.max(0, untilMs - this.clock.now()),
            )
            const release = () => {
                this.clock.clearTimeout(timer)
                resolve()
            }
            room.holdWaiters.add(release)
        })
        return true
    }

    // ---- players, inputs and the REST verbs ------------------------------------

    private addPlayer(room: Room, userId: string, bot: boolean): AnyPlayer | undefined {
        const existing = room.players.get(userId)
        if (existing !== undefined) return existing
        const slot = room.slots.indexOf(undefined)
        if (slot < 0) return undefined
        const values: Record<string, unknown> = {}
        for (const [name, declared] of Object.entries({
            ...room.def.options.fields?.player,
            ...room.def.options.fields?.meta,
        })) {
            values[name] = declared.type === "text" ? "" : declared.type === "bool" ? false : 0
        }
        const player = { ...values, slot, userId, bot, input: undefined, inputFresh: false } as AnyPlayer
        room.slots[slot] = player
        room.players.set(userId, player)
        room.internal.set(player, { session: undefined, lastSeq: 0, metaSent: "" })
        try {
            room.def.options.join?.(room.state, player)
        } catch (error) {
            this.log("error", `[Live] room ${room.def.name}/${room.id}: join threw: ${message(error)}`)
        }
        return player
    }

    /** The player for this user, joining (after `admit`, unless the app's own code vouches) if needed. */
    private async player(room: Room, userId: string, admit: RoomUser | undefined): Promise<AnyPlayer> {
        const existing = room.players.get(userId)
        if (existing !== undefined) return existing
        if (room.kicked.has(userId))
            throw new RoomRefusal(403, "room_kicked", "You were removed from this match.")
        if (admit !== undefined) await this.admission(room.def, room.id, admit)
        const player = this.addPlayer(room, userId, false)
        if (player === undefined) {
            throw new RoomRefusal(
                409,
                "room_players_full",
                `This match has its ${room.def.options.maxPlayers} players.`,
            )
        }
        return player
    }

    private applyInput(
        room: Room,
        player: AnyPlayer,
        seq: number | undefined,
        raw: unknown,
        session?: string,
    ): void {
        const internal = room.internal.get(player)!
        if (session !== undefined && session !== internal.session) {
            // A new client connection (a reload, a re-subscribe) counts from 1 again.
            internal.session = session
            internal.lastSeq = 0
        }
        const next = seq ?? internal.lastSeq + 1
        if (!Number.isInteger(next) || next < 1) {
            throw new RoomRefusal(
                400,
                "room_input_invalid",
                "seq is the client's input counter, a whole number from 1.",
            )
        }
        if (next <= internal.lastSeq) return // not newer: dropped
        internal.lastSeq = next
        const validated = room.def.options.input === undefined ? raw : room.def.options.input(raw, player)
        const now = this.clock.now()
        room.lastInputMs = now
        if (validated === undefined) return
        player.input = validated
        player.inputFresh = true
    }

    /** POST .../input from a client stream. */
    async input(
        name: string,
        id: string,
        user: RoomUser,
        seq: unknown,
        raw: unknown,
        session?: unknown,
    ): Promise<void> {
        if (
            session !== undefined &&
            !(typeof session === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(session))
        ) {
            throw new RoomRefusal(
                400,
                "room_input_invalid",
                "session is the client connection's id (letters, digits, _ or -).",
            )
        }
        if (typeof seq !== "number") {
            throw new RoomRefusal(
                400,
                "room_input_invalid",
                "Send { seq, input }: seq is the client's input counter.",
            )
        }
        const room = await this.ensure(this.definition(name), id)
        const player = await this.player(room, user.userId, user)
        this.touch(room)
        this.applyInput(room, player, seq, raw, session as string | undefined)
    }

    /** room.send: the app's own REST acting as a player (no admit: the app's route decides). */
    async send(name: string, id: string, userId: string, raw: unknown, seq?: number): Promise<void> {
        const room = await this.ensure(this.definition(name), id)
        const player = await this.player(room, userId, undefined)
        this.touch(room)
        this.applyInput(room, player, seq, raw)
    }

    /** room.get: the current view as JSON. */
    async get(name: string, id: string): Promise<RoomView> {
        const room = await this.ensure(this.definition(name), id)
        this.touch(room)
        return this.view(room)
    }

    private view(room: Room): RoomView {
        const now = this.clock.now()
        return {
            id: room.id,
            room: room.def.name,
            status: room.status,
            tick: room.tick,
            secondsLeft: Math.max(0, (room.deadlineMs - now) / 1000),
            players: room.slots
                .filter((player): player is AnyPlayer => player !== undefined)
                .map((player) => {
                    const {
                        input: _input,
                        inputFresh: _fresh,
                        ...rest
                    } = player as AnyPlayer & Record<string, unknown>
                    return { ...rest, ackSeq: room.internal.get(player)?.lastSeq ?? 0 }
                }),
            state: room.def.options.view === undefined ? room.state : room.def.options.view(room.state),
        }
    }

    /** hello: the room's status for a follower; starts the room, or finalises a lost one. */
    async hello(name: string, id: string, user: RoomUser): Promise<RoomHelloAnswer> {
        const def = this.definition(name)
        const schema = def.options.fields === undefined ? null : roomSchemaJson(def.options.fields)
        const answer = (status: RoomStatus, room?: Room): RoomHelloAnswer => ({
            status,
            hz: def.hz,
            schema,
            you: room?.players.get(user.userId)?.slot ?? null,
            secondsLeft: room === undefined ? 0 : Math.max(0, (room.deadlineMs - this.clock.now()) / 1000),
            frame: room?.lastFrame ?? null,
        })
        if (!ROOM_ID_PATTERN.test(id)) {
            throw new RoomRefusal(400, "room_id_invalid", 'Room ids are 1 to 40 letters, digits, "_" or "-".')
        }
        const running = this.rooms.get(this.key(name, id))
        if (running === undefined || !running.players.has(user.userId)) {
            // Kicked users included: they get neither the frame nor the stream.
            await this.admission(def, id, user)
        }
        try {
            const room = await this.ensure(def, id)
            this.touch(room)
            return answer(room.status, room)
        } catch (error) {
            if (error instanceof RoomRefusal) {
                if (error.code === "room_ending") return answer("ending")
                if (error.code === "room_lost") return answer("lost")
                if (error.code === "room_ended") return answer("ended")
            }
            throw error
        }
    }

    /** admitRoomUser, with this process's own record of kicks first. */
    private admission(def: AnyRoom, id: string, user: RoomUser): Promise<void> {
        return admitRoomUser(def, id, user, async (name, roomId, userId) => {
            const room = this.rooms.get(this.key(name, roomId))
            return room?.kicked.has(userId) === true || (await this.store.isKicked(name, roomId, userId))
        })
    }

    /** GET .../<id> (the fallback poll): the latest frame. */
    async snapshot(name: string, id: string, user: RoomUser): Promise<RoomHelloAnswer> {
        return this.hello(name, id, user)
    }

    /** room.kick: removes the player, refuses them new tickets, and closes their streams ("revoked"). */
    async kick(name: string, id: string, userId: string): Promise<void> {
        const def = this.definition(name)
        const room = this.rooms.get(this.key(name, id))
        if (room !== undefined) {
            room.kicked.add(userId)
            const player = room.players.get(userId)
            if (player !== undefined) {
                room.players.delete(userId)
                room.slots[player.slot] = undefined
                room.internal.delete(player)
            }
        }
        await this.store.kick(def.name, id, userId)
        this.relay.disconnectUser(userId)
    }

    /** room.end: ends the match now with onEnd(state, "ended"). */
    async endRoom(name: string, id: string): Promise<void> {
        const room = this.rooms.get(this.key(name, id))
        if (room !== undefined) await this.end(room, "ended")
    }

    /** The running rooms (tests and stats). */
    running(): { name: string; id: string; paused: boolean; status: string; tick: number }[] {
        return [...this.rooms.values()].map((room) => ({
            name: room.def.name,
            id: room.id,
            paused: room.paused,
            status: room.status,
            tick: room.tick,
        }))
    }

    /** Test-only: forget everything without onEnd. */
    resetForTests(): void {
        for (const room of this.rooms.values()) {
            room.ended = true
            if (room.timer !== undefined) this.clock.clearTimeout(room.timer)
            this.stopHold(room)
        }
        this.rooms.clear()
        if (this.beatTimer !== undefined) this.clock.clearTimeout(this.beatTimer)
        this.beatTimer = undefined
        this.booted = undefined
        this.budget = FREE_ROOM_BUDGET
    }
}

export interface RoomView {
    id: string
    room: string
    status: "live" | "ending"
    tick: number
    secondsLeft: number
    players: Record<string, unknown>[]
    state: unknown
}

function metaKey(room: Room, player: AnyPlayer): string {
    const values = player as unknown as Record<string, unknown>
    return JSON.stringify(Object.keys(room.def.options.fields?.meta ?? {}).map((name) => values[name]))
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function defaultRelay(): RoomRelay {
    return {
        async publish(topic, frame, timeoutMs) {
            const config = liveConfig()
            // Live off (no LIVE_URL, local development): sent nowhere, so nothing to undo.
            if (config === undefined) return { delivered: 0 }
            return getLiveRelayWrapper().publishFrame(
                { url: config.url, publishKey: config.publishKey },
                topic,
                frame,
                timeoutMs,
            )
        },
        disconnectUser(userId) {
            const config = liveConfig()
            if (config === undefined) return
            void getLiveRelayWrapper()
                .disconnectUser({ url: config.url, publishKey: config.publishKey }, userId)
                .catch(() => undefined)
        },
    }
}
