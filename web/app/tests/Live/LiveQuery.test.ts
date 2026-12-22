import {
    createLiveQueries,
    type LiveEventSourceLike,
    type LiveFollowRequest,
    type LiveStreamEvent,
    type LiveTicketAnswer,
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
    fail(): void {
        if (!this.closed) this.onerror?.({})
    }
}

class HttpError extends Error {
    constructor(readonly status: number) {
        super(`HTTP ${status}`)
    }
}

function setup(
    answer: (follows: LiveFollowRequest[]) => LiveTicketAnswer = () => ({
        ticket: { url: "https://relay.test/subscribe?ticket=t" },
        refused: [],
    }),
) {
    const gets: string[] = []
    const bodies = new Map<string, unknown>()
    const failures = new Map<string, number>()
    const pending: (() => void)[] = []
    let holdGets = false
    const tickets: LiveFollowRequest[][] = []
    const logs: string[] = []
    const live = createLiveQueries({
        get: (path) => {
            gets.push(path)
            const status = failures.get(path)
            const result = (): Promise<unknown> =>
                status !== undefined
                    ? Promise.reject(new HttpError(status))
                    : Promise.resolve(bodies.get(path) ?? { path })
            if (!holdGets) return result()
            return new Promise((resolve, reject) => pending.push(() => void result().then(resolve, reject)))
        },
        ticket: async (follows) => {
            tickets.push(follows)
            return answer(follows)
        },
        createEventSource: (url) => new FakeEventSource(url),
        random: () => 0.5,
        log: (message) => logs.push(message),
    })
    return {
        live,
        gets,
        bodies,
        failures,
        tickets,
        logs,
        hold(value: boolean) {
            holdGets = value
        },
        release() {
            for (const run of pending.splice(0)) run()
        },
    }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const stream = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!

beforeEach(() => {
    vi.useFakeTimers()
    FakeEventSource.instances = []
})

afterEach(() => {
    vi.useRealTimers()
})

describe("live.query", () => {
    it("loads the GET, asks one ticket for every follow, and refetches only the row that changed", async () => {
        const t = setup()
        const seen: unknown[] = []
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe((value) => seen.push(value))
        t.live.query("/api/rides/r2", { on: "rides", ids: ["r2"] }).subscribe(() => {})
        t.live.query("/api/rides?status=requested", { on: "rides" }).subscribe(() => {})
        await flush()
        expect(t.tickets).toHaveLength(1)
        expect(t.tickets[0]).toEqual([
            { path: "/api/rides/r1", on: "rides", ids: ["r1"] },
            { path: "/api/rides/r2", on: "rides", ids: ["r2"] },
            { path: "/api/rides?status=requested", on: "rides" },
        ])
        expect(t.gets.sort()).toEqual(["/api/rides/r1", "/api/rides/r2", "/api/rides?status=requested"])
        stream().emit("ready")
        await flush()
        expect(t.live.stats().mode).toBe("live")
        t.gets.length = 0
        stream().emit("changed", { topic: "rides:r:r1" })
        await flush()
        expect(t.gets).toEqual(["/api/rides/r1"])
        expect(seen.length).toBeGreaterThanOrEqual(2)
        expect(t.live.stats()).toMatchObject({ mode: "live", polls: 0, signals: 1 })
    })

    it("never polls while live, and polls every 5 s +-1 s while the ticket is null", async () => {
        const on = setup()
        on.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(on.live.stats().polls).toBe(0)

        const off = setup(() => ({ ticket: null, refused: [] }))
        off.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        expect(off.live.stats().mode).toBe("polling")
        await vi.advanceTimersByTimeAsync(4_000)
        expect(off.live.stats().polls).toBe(0)
        await vi.advanceTimersByTimeAsync(2_000)
        expect(off.live.stats().polls).toBe(1)
        expect(off.logs).toContain("Live: polling (polls 0, refetches 0, signals 0)")
    })

    it("keeps one GET in flight per follow: signals meanwhile collapse into exactly one more", async () => {
        const t = setup()
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        t.hold(true)
        t.gets.length = 0
        for (let n = 0; n < 5; n++) stream().emit("changed", { topic: "rides:r:r1" })
        await flush()
        expect(t.gets).toHaveLength(1)
        t.release()
        await flush()
        expect(t.gets).toHaveLength(2)
        t.release()
        await flush()
        expect(t.gets).toHaveLength(2)
    })

    it("refetches a list at most once a second, with jitter", async () => {
        const t = setup()
        t.live.query("/api/rides", { on: "rides" }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        await vi.advanceTimersByTimeAsync(2_000)
        t.gets.length = 0
        for (let n = 0; n < 10; n++) stream().emit("changed", { topic: "rides:t" })
        await vi.advanceTimersByTimeAsync(300)
        expect(t.gets).toHaveLength(1) // 0.5 x 500 ms of jitter
        for (let n = 0; n < 10; n++) stream().emit("changed", { topic: "rides:t" })
        await vi.advanceTimersByTimeAsync(900)
        expect(t.gets).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(500)
        expect(t.gets).toHaveLength(2)
    })

    it("follows the table instead past 20 row topics", async () => {
        const t = setup()
        for (let n = 0; n < 21; n++) {
            t.live.query(`/api/rides/r${n}`, { on: "rides", ids: [`r${n}`] }).subscribe(() => {})
        }
        await flush()
        expect(t.tickets[0]!.every((follow) => follow.ids === undefined)).toBe(true)
        stream().emit("ready")
        await flush()
        t.gets.length = 0
        stream().emit("changed", { topic: "rides:t" })
        await vi.advanceTimersByTimeAsync(1_500)
        expect(t.gets).toHaveLength(21)
    })

    it("bounds refetches when rows are followed by table: a burst of table writes costs at most one GET per follow a second", async () => {
        const t = setup()
        for (let n = 0; n < 25; n++) {
            t.live.query(`/api/rides/r${n}`, { on: "rides", ids: [`r${n}`] }).subscribe(() => {})
        }
        await flush()
        stream().emit("ready")
        await vi.advanceTimersByTimeAsync(2_000)
        t.gets.length = 0
        // 100 table writes a second for 3 seconds.
        for (let tick = 0; tick < 30; tick++) {
            for (let n = 0; n < 10; n++) stream().emit("changed", { topic: "rides:t" })
            await vi.advanceTimersByTimeAsync(100)
        }
        await vi.advanceTimersByTimeAsync(1_000)
        expect(t.gets.length).toBeLessThanOrEqual(25 * 4)
        expect(t.gets.length).toBeGreaterThanOrEqual(25)
    })

    it("counts every topic: 19 rows and a list follow the table, never asking for 21 topics", async () => {
        const t = setup()
        for (let n = 0; n < 19; n++) {
            t.live.query(`/api/rides/r${n}`, { on: "rides", ids: [`r${n}`] }).subscribe(() => {})
        }
        t.live.query("/api/rides", { on: "rides" }).subscribe(() => {})
        await flush()
        expect(t.tickets[0]!.every((follow) => follow.ids === undefined)).toBe(true)
    })

    it("asks again with backoff after a null ticket, and goes live when the server comes back", async () => {
        let off = true
        const t = setup(() =>
            off
                ? { ticket: null, refused: [] }
                : { ticket: { url: "https://relay.test/s?ticket=t" }, refused: [] },
        )
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        expect(t.tickets).toHaveLength(1)
        off = false
        await vi.advanceTimersByTimeAsync(2_000)
        expect(t.tickets.length).toBeGreaterThanOrEqual(2)
        stream().emit("ready")
        await flush()
        expect(t.live.stats().mode).toBe("live")
    })

    it("re-asks for a follow the ticket refused (a 503), so it does not poll until reload", async () => {
        let refuse = true
        const t = setup((follows) => ({
            ticket: { url: "https://relay.test/subscribe?ticket=t" },
            refused: refuse && follows.length > 1 ? [{ index: 1, status: 503 }] : [],
        }))
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        t.live.query("/api/slow", { on: "rides" }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        refuse = false
        await vi.advanceTimersByTimeAsync(2_000)
        expect(t.tickets.length).toBeGreaterThanOrEqual(2)
    })

    it("refetches each follow once on a relay resync and on a reconnect", async () => {
        const t = setup()
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        t.gets.length = 0
        stream().emit("resync", { topic: "rides:r:r1" })
        await flush()
        expect(t.gets).toEqual(["/api/rides/r1"])
        stream().emit("reconnect", { retryMs: 1000 })
        await vi.advanceTimersByTimeAsync(2_000)
        expect(t.tickets).toHaveLength(2)
        stream().emit("ready")
        await flush()
        expect(t.gets.filter((path) => path === "/api/rides/r1").length).toBeGreaterThanOrEqual(2)
    })

    it("drops a follow at once when its GET answers 403 or 404, telling its subscribers", async () => {
        const t = setup()
        const errors: unknown[] = []
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(
            () => {},
            (error) => errors.push(error),
        )
        await flush()
        stream().emit("ready")
        await flush()
        t.failures.set("/api/rides/r1", 403)
        stream().emit("changed", { topic: "rides:r:r1" })
        await flush()
        expect(errors).toHaveLength(1)
        expect((errors[0] as HttpError).status).toBe(403)
        expect(t.live.stats().mode).toBe("idle")
        t.gets.length = 0
        stream().emit("changed", { topic: "rides:r:r1" })
        await vi.advanceTimersByTimeAsync(10_000)
        expect(t.gets).toEqual([])
    })

    it("polls a follow the ticket refused while the others stay live, and backs off to polling on a drop", async () => {
        const t = setup((follows) => ({
            ticket: { url: "https://relay.test/subscribe?ticket=t" },
            refused: follows.length > 1 ? [{ index: 1, status: 503 }] : [],
        }))
        t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        t.live.query("/api/slow", { on: "rides" }).subscribe(() => {})
        await flush()
        stream().emit("ready")
        await flush()
        t.gets.length = 0
        await vi.advanceTimersByTimeAsync(6_000)
        expect(t.gets).toContain("/api/slow")
        stream().fail()
        await flush()
        expect(t.live.stats().mode).toBe("polling")
    })

    it("shares one follow between subscribers of the same GET and closes the stream with the last one", async () => {
        const t = setup()
        const first = t.live.query("/api/rides/r1", { on: "rides", ids: ["r1"] }).subscribe(() => {})
        await flush()
        const values: unknown[] = []
        const second = t.live
            .query("/api/rides/r1", { on: "rides", ids: ["r1"] })
            .subscribe((value) => values.push(value))
        expect(values).toHaveLength(1) // the value already loaded
        expect(t.gets).toHaveLength(1)
        first()
        second()
        expect(stream().closed).toBe(true)
        expect(t.live.stats().mode).toBe("idle")
    })
})
