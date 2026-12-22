import {
    coalesceLatest,
    createLiveClient,
    isLiveStreamUrl,
    liveIdentityOf,
    reconnectOnUserChange,
    type LiveChangedEvent,
    type LiveEventSourceLike,
    type LiveStreamEvent,
    type LiveTicket,
} from "@base/core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
    fail(detail: { status?: number; retryAfterSeconds?: number } = {}): void {
        if (!this.closed) this.onerror?.(detail)
    }
}

const ticketFor = (n: number, ...keys: string[]): LiveTicket => ({
    url: `https://relay.test/subscribe?ticket=t${n}`,
    topics: keys.map((key) => ({ key, topic: `${key}:app` })),
})

function setup(overrides: Partial<Parameters<typeof createLiveClient>[0]> = {}) {
    let ticketNumber = 0
    const fetchTicket = vi.fn(async (topics: { key: string }[]): Promise<LiveTicket | null> =>
        ticketFor(++ticketNumber, ...topics.map((t) => t.key)),
    )
    let hidden = false
    let notify = () => {}
    const client = createLiveClient({
        fetchTicket,
        createEventSource: (url) => new FakeEventSource(url),
        visibility: {
            hidden: () => hidden,
            subscribe: (listener) => {
                notify = listener
                return () => {}
            },
        },
        random: () => 0.5,
        hiddenPauseMs: 10_000,
        ...overrides,
    })
    return {
        client,
        fetchTicket,
        setHidden(value: boolean) {
            hidden = value
            notify()
        },
    }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const last = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!

beforeEach(() => {
    vi.useFakeTimers()
    FakeEventSource.instances = []
})
afterEach(() => vi.useRealTimers())

describe("createLiveClient", () => {
    it("multiplexes topics from several subscribers onto one stream", async () => {
        const { client, fetchTicket } = setup()
        const a: LiveChangedEvent[] = []
        const b: LiveChangedEvent[] = []
        client.subscribe([{ key: "orders" }], { onChanged: (e) => a.push(e) })
        client.subscribe([{ key: "board" }], { onChanged: (e) => b.push(e) })
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        expect(fetchTicket.mock.calls[0]![0].map((t) => t.key).sort()).toEqual(["board", "orders"])
        expect(FakeEventSource.instances).toHaveLength(1)
        last().emit("ready")
        a.length = 0
        b.length = 0
        last().emit("changed", { topic: "orders:app" })
        expect(a).toEqual([{ key: "orders", resourceId: undefined, reason: "changed" }])
        expect(b).toEqual([])
    })

    it("tells every follower to refetch when the stream opens, then on reconnect", async () => {
        const { client } = setup()
        const seen: string[] = []
        client.subscribe([{ key: "orders" }], { onChanged: (e) => seen.push(e.reason) })
        await flush()
        last().emit("ready")
        expect(seen).toEqual(["connected"])
        last().emit("reconnect")
        await vi.advanceTimersByTimeAsync(2_000)
        last().emit("ready")
        expect(seen).toEqual(["connected", "reconnected"])
        expect(FakeEventSource.instances).toHaveLength(2)
        expect(FakeEventSource.instances[0]!.closed).toBe(true)
    })

    it("waits the relay's retry hint (1-10 s) plus jitter after reconnect / revoked", async () => {
        const { client, fetchTicket } = setup()
        client.subscribe([{ key: "orders" }], { onChanged: () => {} })
        await flush()
        last().emit("ready")
        // 7 s hint + 0.5 x 1 s jitter: nothing before 7.5 s.
        last().emit("revoked", { reason: "access_changed", retryMs: 7_000 })
        await vi.advanceTimersByTimeAsync(7_499)
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        // A hint outside 1-10 s is clamped.
        last().emit("ready")
        last().emit("reconnect", { reason: "rotate", retryMs: 60_000 })
        await vi.advanceTimersByTimeAsync(10_500)
        expect(fetchTicket).toHaveBeenCalledTimes(3)
        last().emit("ready")
        last().emit("reconnect", { reason: "rotate", retryMs: 0 })
        await vi.advanceTimersByTimeAsync(1_499)
        expect(fetchTicket).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchTicket).toHaveBeenCalledTimes(4)
    })

    it("refuses a ticket URL that is not https (except a local relay) and stays inert", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => {})
        const fetchTicket = vi.fn(async () => ({
            url: "http://relay.example/subscribe?ticket=t1",
            topics: [{ key: "orders", topic: "orders:app" }],
        }))
        const { client } = setup({ fetchTicket })
        client.subscribe([{ key: "orders" }], { onChanged: () => {} })
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        expect(FakeEventSource.instances).toHaveLength(0)
        expect(client.state()).toBe("off")
        expect(errors).toHaveBeenCalledTimes(1)
        errors.mockRestore()
        expect(isLiveStreamUrl("https://relay.example/subscribe")).toBe(true)
        expect(isLiveStreamUrl("http://localhost:8080/subscribe")).toBe(true)
        expect(isLiveStreamUrl("http://127.0.0.1:8080/subscribe")).toBe(true)
        expect(isLiveStreamUrl("http://localhost.evil.example/subscribe")).toBe(false)
        expect(isLiveStreamUrl("ws://relay.example/subscribe")).toBe(false)
        expect(isLiveStreamUrl("not a url")).toBe(false)
    })

    it("hands rows to onRows and falls back to onChanged without it", async () => {
        const { client } = setup()
        const rows: unknown[] = []
        const changes: string[] = []
        client.subscribe([{ key: "orders" }], { onRows: (e) => rows.push(e.data) })
        client.subscribe([{ key: "orders" }], { onChanged: (e) => changes.push(e.reason) })
        await flush()
        last().emit("ready")
        changes.length = 0
        last().emit("message", { topic: "orders:app", data: { orders: [1, 2] } })
        expect(rows).toEqual([{ orders: [1, 2] }])
        expect(changes).toEqual(["changed"])
    })

    it("stays inert when the server says live is off", async () => {
        const { client, fetchTicket } = setup()
        fetchTicket.mockResolvedValue(null)
        client.subscribe([{ key: "orders" }], {})
        await flush()
        expect(client.state()).toBe("off")
        client.subscribe([{ key: "board" }], {})
        await vi.advanceTimersByTimeAsync(120_000)
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        expect(FakeEventSource.instances).toHaveLength(0)
    })

    it("fetches a new ticket at once after ticket_expired / ticket_revoked", async () => {
        const { client, fetchTicket } = setup()
        client.subscribe([{ key: "orders" }], {})
        await flush()
        last().fail({ status: 401 })
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        expect(FakeEventSource.instances).toHaveLength(2)
    })

    it("waits for Retry-After on 429", async () => {
        const { client, fetchTicket } = setup()
        client.subscribe([{ key: "orders" }], {})
        await flush()
        last().fail({ status: 429, retryAfterSeconds: 30 })
        await vi.advanceTimersByTimeAsync(29_000)
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(2_000)
        expect(fetchTicket).toHaveBeenCalledTimes(2)
    })

    it("backs off with jitter when a refusal carries no detail, and resets once open for 30 s", async () => {
        const { client, fetchTicket } = setup()
        client.subscribe([{ key: "orders" }], {})
        await flush()
        last().fail()
        await vi.advanceTimersByTimeAsync(700) // attempt 1: 0.75 s at random 0.5
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(100)
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        last().fail()
        await vi.advanceTimersByTimeAsync(1_400) // attempt 2: 1.5 s
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(200)
        expect(fetchTicket).toHaveBeenCalledTimes(3)
        last().emit("ready")
        await vi.advanceTimersByTimeAsync(30_000) // stable: the backoff resets
        last().fail()
        // An established stream's drop waits the reconnect window (1-3 s; 2 s at 0.5), not 0.75 s.
        await vi.advanceTimersByTimeAsync(1_999)
        expect(fetchTicket).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchTicket).toHaveBeenCalledTimes(4)
    })

    it("keeps backing off when a stream opens and drops at once (review S6)", async () => {
        const { client, fetchTicket } = setup()
        client.subscribe([{ key: "orders" }], {})
        await flush()
        const waits: number[] = []
        for (let cycle = 0; cycle < 7; cycle++) {
            last().emit("ready")
            last().fail()
            const calls = fetchTicket.mock.calls.length
            let waited = 0
            while (fetchTicket.mock.calls.length === calls) {
                await vi.advanceTimersByTimeAsync(250)
                waited += 250
            }
            waits.push(waited)
        }
        // Never faster than the 1-3 s reconnect window, and growing to the 60 s cap.
        expect(Math.min(...waits)).toBeGreaterThanOrEqual(2_000)
        expect(waits[waits.length - 1]).toBeGreaterThanOrEqual(45_000)
    })

    it("grants the admitted topics and logs a refused one once, keeping the rest live (review S1)", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        const { client, fetchTicket } = setup()
        fetchTicket.mockImplementation(async () => ticketFor(1, "orders"))
        const orders: string[] = []
        const live: Record<string, boolean[]> = { orders: [], room: [] }
        client.subscribe([{ key: "orders" }], {
            onChanged: (e) => orders.push(e.reason),
            onLive: (value) => live.orders!.push(value),
        })
        client.subscribe([{ key: "room", resourceId: "gone" }], {
            onChanged: () => {
                throw new Error("a refused topic gets no events")
            },
            onLive: (value) => live.room!.push(value),
        })
        await flush()
        last().emit("ready")
        last().emit("changed", { topic: "orders:app" })
        expect(orders).toEqual(["connected", "changed"])
        expect(live).toEqual({ orders: [true], room: [] })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0]![0])).toContain('"room" (resourceId gone)')
        // Rotations do not repeat the log line.
        last().emit("reconnect", { retryMs: 1_000 })
        await vi.advanceTimersByTimeAsync(2_000)
        last().emit("ready")
        expect(warn).toHaveBeenCalledTimes(1)
        warn.mockRestore()
    })

    it("logs a refused ticket request once and backs off with a cap (review S1)", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        const { client, fetchTicket } = setup()
        fetchTicket.mockRejectedValue(new Error('"secrets" is not a declared live topic.'))
        client.subscribe([{ key: "secrets" }], {})
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        const calls = fetchTicket.mock.calls.length
        // 1, 2, 4, ... capped at 60 s (30-60 s with jitter): about 14 calls in 10 minutes, not hundreds.
        expect(calls).toBeGreaterThan(5)
        expect(calls).toBeLessThan(25)
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        const perMinute = (fetchTicket.mock.calls.length - calls) / 10
        expect(perMinute).toBeLessThanOrEqual(2)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0]![0])).toContain("is not a declared live topic")
        warn.mockRestore()
    })

    it("reports live only while the stream is open, and goes back to connecting on a drop (review S3)", async () => {
        const { client } = setup()
        const live: boolean[] = []
        client.subscribe([{ key: "orders" }], { onLive: (value) => live.push(value) })
        await flush()
        expect(client.state()).toBe("connecting")
        last().emit("ready")
        expect(client.state()).toBe("open")
        last().fail()
        expect(client.state()).toBe("connecting")
        await vi.advanceTimersByTimeAsync(5_000)
        last().emit("ready")
        // A follower joining a stream that already carries its topics is live at once.
        const late: boolean[] = []
        client.subscribe([{ key: "orders" }], { onLive: (value) => late.push(value) })
        expect(late).toEqual([true])
        expect(live).toEqual([true, false, true])
    })

    it("reports not live when the server says live is off", async () => {
        const { client, fetchTicket } = setup()
        fetchTicket.mockResolvedValueOnce(null)
        const live: boolean[] = []
        client.subscribe([{ key: "orders" }], { onLive: (value) => live.push(value) })
        await flush()
        expect(client.state()).toBe("off")
        expect(live).toEqual([])
    })

    it("reconnect() drops the stream and opens a new one for the same followers (review S4)", async () => {
        const { client, fetchTicket } = setup()
        const seen: string[] = []
        client.subscribe([{ key: "orders" }], { onChanged: (e) => seen.push(e.reason) })
        await flush()
        last().emit("ready")
        client.reconnect()
        expect(FakeEventSource.instances[0]!.closed).toBe(true)
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        last().emit("ready")
        expect(seen).toEqual(["connected", "reconnected"])
    })

    it("retries a failed ticket request with backoff", async () => {
        const { client, fetchTicket } = setup()
        fetchTicket.mockRejectedValueOnce(new Error("offline"))
        client.subscribe([{ key: "orders" }], {})
        await flush()
        expect(FakeEventSource.instances).toHaveLength(0)
        await vi.advanceTimersByTimeAsync(1_000)
        expect(FakeEventSource.instances).toHaveLength(1)
    })

    it("pauses after the tab is hidden for long and resumes when shown", async () => {
        const { client, fetchTicket, setHidden } = setup()
        const seen: string[] = []
        client.subscribe([{ key: "orders" }], { onChanged: (e) => seen.push(e.reason) })
        await flush()
        last().emit("ready")
        setHidden(true)
        await vi.advanceTimersByTimeAsync(5_000)
        setHidden(false) // back before the pause: nothing happens
        await vi.advanceTimersByTimeAsync(20_000)
        expect(client.state()).toBe("open")
        setHidden(true)
        await vi.advanceTimersByTimeAsync(10_000)
        expect(client.state()).toBe("paused")
        expect(FakeEventSource.instances[0]!.closed).toBe(true)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        setHidden(false)
        await flush()
        last().emit("ready")
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        expect(seen).toEqual(["connected", "reconnected"])
    })

    it("reopens for a new topic and closes when the last follower leaves", async () => {
        const { client, fetchTicket } = setup()
        const stop = client.subscribe([{ key: "orders" }], {})
        await flush()
        last().emit("ready")
        client.subscribe([{ key: "orders" }], {}) // already covered
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(1)
        const stopBoard = client.subscribe([{ key: "board" }], {})
        await flush()
        expect(fetchTicket).toHaveBeenCalledTimes(2)
        expect(FakeEventSource.instances[0]!.closed).toBe(true)
        last().emit("ready")
        stopBoard()
        stop()
        expect(client.state()).toBe("open") // the second orders follower remains
        expect(FakeEventSource.instances).toHaveLength(2)
    })

    it("closes the stream when nobody follows any more", async () => {
        const { client } = setup()
        const stop = client.subscribe([{ key: "orders" }], {})
        await flush()
        last().emit("ready")
        stop()
        expect(last().closed).toBe(true)
        expect(client.state()).toBe("idle")
    })
})

describe("reconnectOnUserChange (review S4)", () => {
    const jwt = (sub: string, extra = "") =>
        `h.${btoa(JSON.stringify({ sub, extra })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.s`

    it("reads the user from a JWT and keeps opaque tokens as they are", () => {
        expect(liveIdentityOf(jwt("usr_a"))).toBe("usr_a")
        expect(liveIdentityOf("local-token")).toBe("local-token")
        expect(liveIdentityOf(null)).toBe(null)
    })

    it("reconnects when the user changes or signs out, not on a token refresh", async () => {
        let listener: (token: string | null) => void = () => {}
        const reconnect = vi.fn()
        reconnectOnUserChange({
            client: { reconnect },
            onAuthStateChange: (callback) => {
                listener = callback
                return () => {}
            },
            getToken: async () => jwt("usr_a"),
        })
        await flush()
        listener(jwt("usr_a", "refreshed"))
        expect(reconnect).not.toHaveBeenCalled()
        listener(null)
        expect(reconnect).toHaveBeenCalledTimes(1)
        listener(jwt("usr_b"))
        expect(reconnect).toHaveBeenCalledTimes(2)
    })
})

describe("coalesceLatest (review S2)", () => {
    it("runs one more refetch after the in-flight one when changes arrive meanwhile", async () => {
        const runs: { arg: number; finish: () => void }[] = []
        const run = coalesceLatest(
            (arg: number) =>
                new Promise<void>((resolve) => {
                    runs.push({ arg, finish: resolve })
                }),
        )
        run(1)
        run(2)
        run(3) // during the first refetch: only the latest is kept
        expect(runs.map((r) => r.arg)).toEqual([1])
        runs[0]!.finish()
        await flush()
        expect(runs.map((r) => r.arg)).toEqual([1, 3])
        runs[1]!.finish()
        await flush()
        expect(runs).toHaveLength(2)
        run(4) // idle again: runs at once
        expect(runs.map((r) => r.arg)).toEqual([1, 3, 4])
    })

    it("keeps going after a failed refetch", async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => {})
        let calls = 0
        const run = coalesceLatest(async () => {
            calls++
            if (calls === 1) throw new Error("offline")
        })
        run()
        run()
        await flush()
        expect(calls).toBe(2)
        errors.mockRestore()
    })
})
