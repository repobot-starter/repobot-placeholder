import type { AnyLiveRoom, RoomEndReason } from "./LiveRoom.js"
import {
    chargedFrameBytes,
    FREE_ROOM_BUDGET,
    PUBLISHED_ROOM_BUDGET,
    roomSchemaJson,
    roomsAtOnce,
    unpackFrame,
    type DecodedFrame,
} from "./LiveRoomFrame.js"
import { LiveRoomRuntime, type RoomClock, type RoomView } from "./LiveRoomRuntime.js"
import type { LiveRoomRow, LiveRoomStore } from "./LiveRoomStore.js"

/**
 * Test helpers for an app's rooms (`spaceboy add room` writes a test that
 * uses them): the frame-size check CI runs, and a match played on a fake
 * clock with an in-memory lease and relay, so a room's test needs no
 * database, network or real time.
 */

export interface LiveRoomCapacity {
    /** The charged size of the largest frame the room's fields can make. */
    worstCaseBytes: number
    /** The cap the room declares (snapshotBytes). */
    snapshotBytes: number
    /** Rooms of this kind that run at once on free development, and on a published environment. */
    freeDevelopmentRooms: number
    publishedRooms: number
}

export function liveRoomCapacity(room: AnyLiveRoom): LiveRoomCapacity {
    const shape = {
        hz: room.hz,
        chargedBytes: room.snapshotBytes,
        followers: room.options.maxPlayers + room.spectators,
    }
    return {
        worstCaseBytes: room.worstCaseBytes,
        snapshotBytes: room.snapshotBytes,
        freeDevelopmentRooms: roomsAtOnce(FREE_ROOM_BUDGET, shape),
        publishedRooms: roomsAtOnce(PUBLISHED_ROOM_BUDGET, shape),
    }
}

export interface SimulatedPlayer {
    userId: string
    /** The input this player sends before tick `tick` (undefined sends nothing). */
    input?: (tick: number) => unknown
}

export interface SimulatedMatch {
    /** Every frame the room published, decoded. */
    frames: DecodedFrame[]
    /** The largest charged frame (bytes, envelope included). */
    maxChargedBytes: number
    /** room.get at the end (or the last view before the room ended). */
    view: RoomView | undefined
    /** onEnd's calls. */
    ends: { reason: RoomEndReason }[]
    /** What the kit logged (room_snapshot_too_large, a throwing step). */
    logs: string[]
}

/**
 * Plays `seconds` of room `id` on a fake clock: before each tick every
 * player sends its input through room.send, as a client or the app's REST
 * would. Runs past the room's deadline when `seconds` does.
 */
export async function simulateLiveRoom(
    room: AnyLiveRoom,
    options: { id?: string; seconds: number; players: SimulatedPlayer[] },
): Promise<SimulatedMatch> {
    if (room.hz === 0) throw new Error(`"${room.name}" is a channel: there is no match to simulate.`)
    const id = options.id ?? "test-match"
    const clock = new FakeRoomClock()
    const frames: DecodedFrame[] = []
    const ends: { reason: RoomEndReason }[] = []
    const logs: string[] = []
    let maxChargedBytes = 0
    const schema = roomSchemaJson(room.options.fields!)
    const onEnd = room.options.onEnd
    const observed: AnyLiveRoom = {
        ...room,
        options: {
            ...room.options,
            onEnd: async (state, reason, info) => {
                ends.push({ reason })
                await onEnd?.(state, reason, info)
            },
        },
    }
    const runtime = new LiveRoomRuntime({
        rooms: () => [observed],
        clock,
        store: memoryLiveRoomStore(),
        relay: {
            async publish(topic, frame) {
                maxChargedBytes = Math.max(maxChargedBytes, chargedFrameBytes(topic, frame.length))
                frames.push(unpackFrame(schema, Buffer.from(frame, "base64")))
                return { delivered: options.players.length }
            },
            disconnectUser: () => undefined,
        },
        log: (_level, line) => logs.push(line),
    })
    const period = 1000 / room.hz
    let view: RoomView | undefined
    try {
        for (let tick = 0; tick < options.seconds * room.hz; tick++) {
            if (ends.length > 0) break
            for (const player of options.players) {
                const input = player.input?.(tick)
                if (input !== undefined)
                    await runtime.send(room.name, id, player.userId, input).catch(() => undefined)
            }
            await clock.advance(period)
            if (ends.length === 0) view = await runtime.get(room.name, id).catch(() => view)
        }
    } finally {
        runtime.resetForTests()
    }
    return { frames, maxChargedBytes, view, ends, logs }
}

/** The lease in memory (tests): the same answers as the live_rooms table. */
export function memoryLiveRoomStore(): LiveRoomStore {
    const rows = new Map<string, LiveRoomRow & { startedMs: number; endedMs?: number }>()
    const key = (name: string, id: string) => `${name}\u0000${id}`
    return {
        async start({ name, id, owner, nowMs }) {
            const existing = rows.get(key(name, id))
            if (existing !== undefined) return { started: false, row: { ...existing } }
            rows.set(key(name, id), {
                name,
                id,
                owner,
                state: "live",
                wanted: false,
                beatMs: nowMs,
                kicked: [],
                startedMs: nowMs,
            })
            return { started: true }
        },
        async beat(owner, nowMs) {
            const held = [...rows.values()].filter(
                (row) => row.owner === owner && (row.state === "live" || row.state === "ending"),
            )
            for (const row of held) row.beatMs = nowMs
            return held.map((row) => ({ name: row.name, id: row.id, wanted: row.wanted }))
        },
        async want(name, id) {
            const row = rows.get(key(name, id))
            if (row !== undefined && (row.state === "live" || row.state === "ending")) row.wanted = true
        },
        async end(name, id, owner, _reason, nowMs) {
            const row = rows.get(key(name, id))
            if (row === undefined || row.owner !== owner || !(row.state === "live" || row.state === "ending"))
                return false
            row.state = "ended"
            row.endedMs = nowMs
            return true
        },
        async finaliseStale(staleBeforeMs, nowMs, only) {
            const lost = [...rows.values()].filter(
                (row) =>
                    (row.state === "live" || row.state === "ending") &&
                    row.beatMs < staleBeforeMs &&
                    (only === undefined || (row.name === only.name && row.id === only.id)),
            )
            for (const row of lost) {
                row.state = "lost"
                row.endedMs = nowMs
            }
            return lost.map((row) => ({ name: row.name, id: row.id }))
        },
        async kick(name, id, userId) {
            const row = rows.get(key(name, id))
            if (row !== undefined && !row.kicked.includes(userId)) row.kicked.push(userId)
        },
        async isKicked(name, id, userId) {
            return rows.get(key(name, id))?.kicked.includes(userId) ?? false
        },
        async roomSecondsSince(sinceMs, nowMs) {
            let seconds = 0
            for (const row of rows.values()) {
                if (row.startedMs >= sinceMs)
                    seconds += (Math.min(row.endedMs ?? nowMs, nowMs) - row.startedMs) / 1000
            }
            return seconds
        },
    }
}

/** A clock that only moves when told to, firing due timers in order. */
export class FakeRoomClock implements RoomClock {
    nowMs = Date.parse("2026-01-01T00:00:00Z")
    private timers: { at: number; seq: number; callback: () => void }[] = []
    private seq = 0

    now(): number {
        return this.nowMs
    }

    setTimeout(callback: () => void, ms: number): unknown {
        const timer = { at: this.nowMs + Math.max(0, ms), seq: this.seq++, callback }
        this.timers.push(timer)
        return timer
    }

    clearTimeout(handle: unknown): void {
        this.timers = this.timers.filter((timer) => timer !== handle)
    }

    async advance(ms: number): Promise<void> {
        const until = this.nowMs + ms
        for (;;) {
            this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq)
            const next = this.timers[0]
            if (next === undefined || next.at > until) break
            this.timers.shift()
            this.nowMs = next.at
            next.callback()
            for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve))
        }
        this.nowMs = until
        for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve))
    }
}
