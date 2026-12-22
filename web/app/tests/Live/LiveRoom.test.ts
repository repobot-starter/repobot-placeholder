import {
    createLiveQueries,
    decodeRoomFrame,
    type LiveEventSourceLike,
    type LiveFollowRequest,
    type LiveRoomSnapshot,
    type LiveStreamEvent,
    type LiveTicketAnswer,
    type RoomSchema,
} from "@base/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fixture from "./room-frames.json"

/**
 * live.room (docs/live.md "Rooms") over the page's one stream: frames
 * decoded with the hello's schema, zero GETs while live, inputs coalesced
 * to the latest at most 2 x hz a second, acks, gaps, the fallback poll only
 * while the stream is refused, and the end of a match.
 */

class FakeEventSource implements LiveEventSourceLike {
    static instances: FakeEventSource[] = []
    onerror: ((event: LiveStreamEvent) => void) | null = null
    closed = false
    private listeners = new Map<string, ((event: LiveStreamEvent) => void)[]>()
    constructor(readonly url: string) {
        FakeEventSource.instances.push(this)
    }
    addEventListener(type: string, listener: (event: LiveStreamEvent) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }
    close(): void {
        this.closed = true
    }
    emit(type: string, data?: unknown): void {
        if (this.closed) return
        for (const listener of this.listeners.get(type) ?? []) {
            listener({ data: data === undefined ? undefined : JSON.stringify(data) })
        }
    }
}

class HttpError extends Error {
    constructor(readonly status: number) {
        super(`HTTP ${status}`)
    }
}

const schema = fixture.schema as RoomSchema
const frame = (index: number) => fixture.frames[index]!.base64

function setup(
    options: { ticket?: (follows: LiveFollowRequest[]) => LiveTicketAnswer; helloStatus?: number } = {},
) {
    const gets: string[] = []
    const posts: { path: string; body: unknown }[] = []
    const tickets: LiveFollowRequest[][] = []
    const hello = {
        status: "live",
        hz: 10,
        schema,
        you: null as number | null,
        secondsLeft: 60,
        frame: null as string | null,
    }
    const live = createLiveQueries({
        get: async (path) => {
            gets.push(path)
            return { ...hello }
        },
        post: async (path, body) => {
            posts.push({ path, body })
            if (path.endsWith("/hello")) {
                if (options.helloStatus !== undefined) throw new HttpError(options.helloStatus)
                return { ...hello }
            }
            return undefined
        },
        ticket: async (follows) => {
            tickets.push(follows)
            return (
                options.ticket?.(follows) ?? {
                    ticket: { url: "https://relay.test/subscribe?ticket=t" },
                    refused: [],
                }
            )
        },
        createEventSource: (url) => new FakeEventSource(url),
        random: () => 0.5,
        log: () => undefined,
    })
    return { live, gets, posts, tickets, hello }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const stream = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!
const topic = "room:arena:m1"

beforeEach(() => {
    vi.useFakeTimers()
    FakeEventSource.instances = []
})

afterEach(() => {
    vi.useRealTimers()
})

describe("room frames", () => {
    it("decode the golden fixture the server encoded", () => {
        for (const entry of fixture.frames) {
            const decoded = decodeRoomFrame(
                schema,
                Uint8Array.from(atob(entry.base64), (char) => char.charCodeAt(0)),
            )
            expect(decoded.tick).toBe(entry.decoded.tick)
            expect(decoded.flags).toBe(entry.decoded.flags)
            expect(decoded.meta).toEqual(entry.decoded.meta)
            expect(decoded.events).toEqual(entry.decoded.events)
            decoded.players.forEach((player, index) => {
                for (const [name, value] of Object.entries(entry.decoded.players[index]!)) {
                    expect(player[name]).toBeCloseTo(value as number, 9)
                }
            })
        }
    })
})

describe("live.room", () => {
    it("shares the ticket, decodes every frame with the hello's schema, and never GETs while live", async () => {
        const t = setup()
        const seen: LiveRoomSnapshot[] = []
        t.live.room("arena", "m1").subscribe((snapshot) => seen.push(snapshot))
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        expect(t.tickets).toHaveLength(1)
        expect(t.tickets[0]).toEqual([
            { room: "arena", id: "m1" },
            { path: "/api/rides/r1", on: "rides", ids: ["r1"] },
        ])
        expect(t.posts.map((post) => post.path)).toEqual(["/api/_rooms/arena/m1/hello"])
        stream().emit("ready")
        await flush()
        t.gets.length = 0
        for (let tick = 0; tick < 50; tick++) {
            stream().emit("message", { topic, data: frame(0) })
            await vi.advanceTimersByTimeAsync(100)
        }
        expect(t.gets).toEqual([])
        expect(t.live.stats()).toMatchObject({ mode: "live", polls: 0, frames: 50 })
        // The same tick twice is shown once.
        expect(seen).toHaveLength(1)
        expect(seen[0]!.players[1]).toMatchObject({ slot: 3, name: "Zoë the", score: 1200, ackSeq: 65535 })
        expect(seen[0]!.events).toEqual([{ kind: 1, from: 0, to: 3, x: 1.25, z: -3.5 }])
    })

    it("sends only the latest input, at most 2 x hz a second, and lists the unacked ones", async () => {
        const t = setup()
        t.hello.you = 0
        const seen: LiveRoomSnapshot[] = []
        const room = t.live.room<{ x: number }, unknown, { dx: number }>("arena", "m1")
        room.subscribe((snapshot) => seen.push(snapshot as LiveRoomSnapshot))
        await flush()
        stream().emit("ready")
        await flush()
        for (let index = 0; index < 100; index++) {
            room.send({ dx: index })
            await vi.advanceTimersByTimeAsync(10) // 100 inputs a second
        }
        await flush()
        const inputs = t.posts.filter((post) => post.path.endsWith("/input"))
        expect(inputs.length).toBeLessThanOrEqual(21)
        expect(inputs.length).toBeGreaterThanOrEqual(19)
        expect((inputs.at(-1)!.body as { input: { dx: number } }).input.dx).toBeGreaterThan(90)
        // Fixture frame 0 acks seq 7 for slot 0: inputs up to 7 drop out of unacked.
        stream().emit("message", { topic, data: frame(0) })
        await flush()
        expect(seen.at(-1)!.you).toMatchObject({ slot: 0, ackSeq: 7 })
        expect(seen.at(-1)!.unacked.every((entry) => entry.seq > 7)).toBe(true)
        expect(seen.at(-1)!.unacked.length).toBe(inputs.length - 7)
    })

    it("tags inputs with a session per follow, so a re-subscribe counts seq from 1 again and the server resets it", async () => {
        const t = setup()
        const first = t.live.room<unknown, unknown, { dx: number }>("arena", "m1")
        const stop = first.subscribe(() => {})
        await flush()
        first.send({ dx: 1 })
        await vi.advanceTimersByTimeAsync(100)
        first.send({ dx: 2 })
        await vi.advanceTimersByTimeAsync(100)
        stop()
        const again = t.live.room<unknown, unknown, { dx: number }>("arena", "m1")
        again.subscribe(() => {})
        await flush()
        again.send({ dx: 3 })
        await vi.advanceTimersByTimeAsync(100)
        const inputs = t.posts
            .filter((post) => post.path.endsWith("/input"))
            .map((post) => post.body as { session: string; seq: number })
        expect(inputs.map((input) => input.seq)).toEqual([1, 2, 1])
        expect(inputs[0]!.session).toMatch(/^[a-z0-9]{16}$/)
        expect(inputs[1]!.session).toBe(inputs[0]!.session)
        expect(inputs[2]!.session).not.toBe(inputs[0]!.session)
    })

    it("says hello again after 2 s without a frame", async () => {
        const t = setup()
        t.live.room("arena", "m1").subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        stream().emit("message", { topic, data: frame(0) })
        await vi.advanceTimersByTimeAsync(1_900)
        expect(t.posts.filter((post) => post.path.endsWith("/hello"))).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(200)
        expect(t.posts.filter((post) => post.path.endsWith("/hello"))).toHaveLength(2)
        expect(t.gets).toEqual([])
    })

    it("fetches frames itself only while the stream is refused, and reports polling", async () => {
        const t = setup({ ticket: () => ({ ticket: null, refused: [] }) })
        t.hello.frame = frame(1)
        t.live.room("arena", "m1").subscribe(() => {})
        await flush()
        expect(t.live.stats().mode).toBe("polling")
        // Not while a stream may still open: the first poll 2 s in, then at hz.
        await vi.advanceTimersByTimeAsync(1_900)
        expect(t.gets).toEqual([])
        await vi.advanceTimersByTimeAsync(1_100)
        expect(t.gets.length).toBeGreaterThanOrEqual(8)
        expect(t.gets.every((path) => path === "/api/_rooms/arena/m1")).toBe(true)
        expect(t.live.stats().polls).toBe(t.gets.length)
    })

    it("stops at the end of the match and hands a refusal to the subscriber", async () => {
        const t = setup()
        const seen: LiveRoomSnapshot[] = []
        t.live.room("arena", "m1").subscribe((snapshot) => seen.push(snapshot))
        await flush()
        stream().emit("ready")
        await flush()
        stream().emit("message", { topic, data: frame(1) })
        await flush()
        expect(seen.at(-1)!.status).toBe("ending")
        stream().emit("message", { topic, data: frame(2) })
        await flush()
        expect(seen.at(-1)!.status).toBe("ended")
        expect(seen.at(-1)!.positionsOnly).toBe(true)
        const hellos = t.posts.length
        await vi.advanceTimersByTimeAsync(10_000)
        expect(t.posts.length).toBe(hellos)

        const refused = setup({ helloStatus: 403 })
        const errors: unknown[] = []
        refused.live.room("arena", "m2").subscribe(
            () => {},
            (error) => errors.push(error),
        )
        await flush()
        expect(errors).toHaveLength(1)
        expect(refused.live.stats().mode).toBe("idle")
    })
})
