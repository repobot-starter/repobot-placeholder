import { expect } from "chai"
import type { LiveFrameDelivery } from "../../src/DependencyWrappers/LiveRelayWrapper/LiveRelayWrapper.js"
import {
    chargedFrameBytes,
    field,
    FREE_ROOM_BUDGET,
    liveRoom,
    LiveRoomRuntime,
    PUBLISHED_ROOM_BUDGET,
    roomsAtOnce,
    roomSchemaJson,
    roomsTimeoutSeconds,
    roomTopic,
    unpackFrame,
    worstCaseChargedBytes,
    worstCaseFrameBytes,
    ROOM_FLAG_ENDED,
    ROOM_FLAG_ENDING,
    ROOM_FLAG_POSITIONS_ONLY,
    type AnyLiveRoom,
    type RoomClock,
    type RoomEndReason,
} from "../../src/Services/Live/index.js"

/**
 * Live rooms (docs/live.md "Rooms"), on a fake clock: the packed frame and
 * its caps, ticks, inputs and acks, REST (room.get / room.send), pausing,
 * draining, a restart ending the match, and room_full. The lease runs on
 * the real live_rooms table (inside the test's transaction).
 */

class FakeClock implements RoomClock {
    nowMs = Date.parse("2026-12-21T12:00:00Z")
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

    /** Moves time on by `ms`, firing due timers in order and letting their promises settle. */
    async advance(ms: number): Promise<void> {
        const until = this.nowMs + ms
        for (;;) {
            this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq)
            const next = this.timers[0]
            if (next === undefined || next.at > until) break
            this.timers.shift()
            this.nowMs = next.at
            next.callback()
            await settle()
        }
        this.nowMs = until
        await settle()
    }
}

async function settle(): Promise<void> {
    for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve))
}

async function eventually(check: () => boolean, ms = 3000): Promise<void> {
    const start = Date.now()
    while (!check()) {
        if (Date.now() - start > ms) throw new Error("timed out waiting")
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

class FakeRelay {
    frames: { topic: string; frame: string }[] = []
    kicked: string[] = []
    followers = 4
    tier: "FREE" | "PUBLISHED" | undefined = undefined
    /** "refuse": answer undefined (a refused or timed-out frame); "hang": never answer. */
    mode: "ok" | "refuse" | "timeout" | "hang" = "ok"
    timeouts: (number | undefined)[] = []

    async publish(topic: string, frame: string, timeoutMs?: number): Promise<LiveFrameDelivery | undefined> {
        this.timeouts.push(timeoutMs)
        if (this.mode === "hang") return new Promise(() => undefined)
        this.frames.push({ topic, frame })
        if (this.mode === "refuse") return { delivered: 0, refused: "publish_rate_limited" }
        if (this.mode === "timeout") return undefined
        return { delivered: this.followers, ...(this.tier === undefined ? {} : { tier: this.tier }) }
    }

    disconnectUser(userId: string): void {
        this.kicked.push(userId)
    }
}

type ArenaState = { hits: number }
type ArenaInput = { dx: number; dz: number; shoot?: boolean }
type ArenaPlayer = {
    x: number
    z: number
    yaw: number
    pitch: number
    flags: number
    name: string
    color: number
    score: number
}

const arenaFields = {
    player: { x: field.cm(), z: field.cm(), yaw: field.angle(), pitch: field.angle8(), flags: field.u8() },
    meta: { name: field.text(8), color: field.u8(), score: field.u16() },
    event: { kind: field.u8(), from: field.u8(), to: field.u8(), x: field.cm(), z: field.cm() },
}

function arena(
    ends: { state: ArenaState | null; reason: RoomEndReason }[],
    overrides: Partial<Parameters<typeof liveRoom>[1]> = {},
): AnyLiveRoom {
    return liveRoom<ArenaState, ArenaInput, ArenaPlayer>("arena", {
        hz: 10,
        maxPlayers: 6,
        seconds: 60,
        path: "/api/matches/**",
        fields: arenaFields,
        admit: ({ user }) => !user.userId.startsWith("stranger"),
        init: () => ({ hits: 0 }),
        join: (_state, player) => {
            player.name = player.userId.slice(0, 8)
            player.x = player.slot
        },
        input: (raw) => {
            const input = raw as ArenaInput
            return typeof input?.dx === "number"
                ? { dx: Math.max(-1, Math.min(1, input.dx)), dz: input.dz ?? 0, shoot: input.shoot === true }
                : undefined
        },
        step: (state, tick) => {
            for (const player of tick.players) {
                if (player.input !== undefined) {
                    player.x += player.input.dx * tick.dt
                    player.z += player.input.dz * tick.dt
                    if (player.input.shoot && player.inputFresh) {
                        state.hits += 1
                        player.score += 1
                        tick.emit({ kind: 1, from: player.slot, to: 0, x: player.x, z: player.z })
                    }
                }
            }
        },
        onEnd: (state, reason) => {
            ends.push({ state: state === null ? null : { ...state }, reason })
        },
        ...(overrides as object),
    }) as AnyLiveRoom
}

describe("Live rooms", function () {
    describe("the packed frame and its caps", function () {
        it("packs a 6-player frame with meta and 6 events within 273 charged bytes; free development's 20 streams run three 6-player rooms", function () {
            const raw = worstCaseFrameBytes(arenaFields, 6, 6, 1)
            const charged = worstCaseChargedBytes("arena", raw)
            expect(raw).to.be.at.most(147)
            expect(charged).to.be.at.most(273)
            // Bytes and publishes allow four rooms of 6; 20 streams allow three.
            expect(roomsAtOnce(FREE_ROOM_BUDGET, { hz: 10, chargedBytes: charged, followers: 6 })).to.equal(3)
            expect(roomsAtOnce(FREE_ROOM_BUDGET, { hz: 10, chargedBytes: charged, followers: 4 })).to.equal(4)
            expect(
                roomsAtOnce(
                    { ...FREE_ROOM_BUDGET, streams: 1000 },
                    { hz: 10, chargedBytes: charged, followers: 6 },
                ),
            ).to.equal(4)
            // Above about 273 B, 6-player rooms drop to 3 by bytes too.
            expect(
                roomsAtOnce(
                    { ...FREE_ROOM_BUDGET, streams: 1000 },
                    { hz: 10, chargedBytes: 280, followers: 6 },
                ),
            ).to.equal(3)
            // JSON at ~1.5 KB a frame freezes: not one room.
            expect(roomsAtOnce(FREE_ROOM_BUDGET, { hz: 10, chargedBytes: 1536, followers: 6 })).to.equal(0)
            expect(
                roomsAtOnce(PUBLISHED_ROOM_BUDGET, { hz: 10, chargedBytes: charged, followers: 6 }),
            ).to.equal(6)
        })

        it("charges the whole SSE frame, envelope included, and never less than 256 B", function () {
            expect(chargedFrameBytes("room:arena:m1", 10)).to.equal(256)
            const topic = roomTopic("arena", "x".repeat(40))
            const envelope = `event: message\ndata: {"topic":"${topic}","data":""}\n\n`.length
            expect(chargedFrameBytes(topic, 200)).to.equal(envelope + 200)
        })

        it("refuses at declaration what cannot run on free development", function () {
            expect(() => arena([], { hz: 20 })).to.throw(/over the relay's 10 publishes a second per topic/)
            expect(() =>
                arena([], {
                    maxPlayers: 64,
                    fields: {
                        player: { a: field.u32(), b: field.u32(), c: field.u32(), d: field.u32() },
                        meta: { name: field.text(64) },
                    },
                }),
            ).to.throw(/not even one room fits free development/)
            expect(() => arena([], { fields: { player: { name: field.text(8) } } })).to.throw(
                /text goes in meta/,
            )
            expect(() => liveRoom("r", { maxPlayers: 2, admit: () => true })).to.throw(/name "r"/)
            expect(roomsTimeoutSeconds([arena([])])).to.equal(120)
        })
    })

    describe("running", function () {
        let clock: FakeClock
        let relay: FakeRelay
        let ends: { state: ArenaState | null; reason: RoomEndReason }[]
        let runtime: LiveRoomRuntime
        let def: AnyLiveRoom
        const logs: string[] = []

        function newRuntime(owner: string, definition = def): LiveRoomRuntime {
            return new LiveRoomRuntime({
                rooms: () => [definition],
                clock,
                relay,
                owner,
                log: (_level, line) => logs.push(line),
            })
        }

        const decode = (frame: string) =>
            unpackFrame(roomSchemaJson(arenaFields), Buffer.from(frame, "base64"))

        beforeEach(function () {
            clock = new FakeClock()
            relay = new FakeRelay()
            ends = []
            logs.length = 0
            def = arena(ends)
            runtime = newRuntime("owner-a")
        })

        afterEach(function () {
            runtime.resetForTests()
        })

        it("ticks at hz on a drift-free clock and acks each player's last input seq", async function () {
            await runtime.input("arena", "m1", { userId: "user-1", isGuest: false }, 1, { dx: 1, dz: 0 })
            await runtime.input("arena", "m1", { userId: "user-2", isGuest: true }, 7, { dx: -1, dz: 0 })
            // Not newer: dropped.
            await runtime.input("arena", "m1", { userId: "user-2", isGuest: true }, 3, { dx: 1, dz: 0 })
            await clock.advance(1000)
            expect(relay.frames.length).to.be.within(10, 11)
            const last = decode(relay.frames.at(-1)!.frame)
            expect(last.players.map((player) => [player.slot, player.ackSeq])).to.deep.equal([
                [0, 1],
                [1, 7],
            ])
            expect(last.players[0]!.x).to.be.closeTo(0 + 1, 0.15)
            expect(last.players[1]!.x).to.be.closeTo(1 - 1, 0.15)
            expect(last.secondsLeft).to.be.closeTo(59, 0.2)
            // Meta rides round-robin, names included, so a late joiner learns every name.
            const names = new Set(
                relay.frames.flatMap((frame) => decode(frame.frame).meta.map((meta) => meta.name)),
            )
            expect([...names].sort()).to.deep.equal(["user-1", "user-2"])
            // Every frame fits the room's cap.
            for (const frame of relay.frames) {
                expect(chargedFrameBytes(frame.topic, frame.frame.length)).to.be.at.most(def.snapshotBytes)
            }
        })

        it("serves REST through room.get and room.send, driving the same room the streams see", async function () {
            await runtime.send("arena", "m2", "checker", { dx: 1, dz: 1, shoot: true })
            await clock.advance(200)
            const view = await runtime.get("arena", "m2")
            expect(view.players).to.have.length(1)
            expect(view.players[0]).to.include({ userId: "checker", slot: 0, ackSeq: 1, score: 1 })
            expect((view.state as ArenaState).hits).to.equal(1)
            const withEvent = relay.frames
                .map((frame) => decode(frame.frame))
                .find((frame) => frame.events.length > 0)
            expect(withEvent?.events[0]).to.include({ kind: 1, from: 0 })
            // A second send without a seq is the next one.
            await runtime.send("arena", "m2", "checker", { dx: 0, dz: 0 })
            await clock.advance(100)
            expect((await runtime.get("arena", "m2")).players[0]).to.include({ ackSeq: 2 })
        })

        it("runs a checker-only REST match (no streams) to its deadline and ends it once", async function () {
            relay.followers = 0
            await runtime.send("arena", "m3", "checker", { dx: 1, dz: 0 })
            for (let second = 0; second < 64; second += 2) {
                await clock.advance(2000)
                if (ends.length > 0) break
                await runtime.get("arena", "m3").catch(() => undefined)
            }
            await eventually(() => ends.length === 1)
            expect(ends[0]!.reason).to.equal("deadline")
            expect(ends[0]!.state).to.deep.equal({ hits: 0 })
            const last = decode(relay.frames.at(-1)!.frame)
            expect(last.flags & ROOM_FLAG_ENDED).to.equal(ROOM_FLAG_ENDED)
            await expectRefusal(runtime.get("arena", "m3"), 410, "room_ended")
        })

        it("pauses with no followers and no activity for 10 s, and resumes on the next activity", async function () {
            relay.followers = 0
            await runtime.hello("arena", "m4", { userId: "user-1", isGuest: false })
            await clock.advance(10_500)
            expect(runtime.running()[0]).to.include({ paused: true })
            const published = relay.frames.length
            await clock.advance(5000)
            expect(relay.frames.length).to.equal(published)
            // Followers alone keep it running.
            relay.followers = 2
            await runtime.hello("arena", "m4", { userId: "user-1", isGuest: false })
            expect(runtime.running()[0]).to.include({ paused: false })
            await clock.advance(30_000)
            expect(runtime.running()[0]).to.include({ paused: false })
            expect(relay.frames.length).to.be.greaterThan(published + 290)
        })

        it("a restart ends the match: the new instance asks the owner to drain, which ends after 15 s without input", async function () {
            const user = { userId: "user-1", isGuest: false }
            await runtime.input("arena", "m5", user, 1, { dx: 1, dz: 0 })
            const replacement = newRuntime("owner-b")
            try {
                expect((await replacement.hello("arena", "m5", user)).status).to.equal("ending")
                await expectRefusal(
                    replacement.input("arena", "m5", user, 2, { dx: 1, dz: 0 }),
                    409,
                    "room_ending",
                )
                // The owner's next beat sees `wanted` and drains.
                await clock.advance(5000)
                await eventually(() => runtime.running()[0]?.status === "ending")
                await clock.advance(100)
                const frame = decode(relay.frames.at(-1)!.frame)
                expect(frame.flags & ROOM_FLAG_ENDING).to.equal(ROOM_FLAG_ENDING)
                // Input keeps a draining room alive; 15 s without it ends the room.
                await runtime.input("arena", "m5", user, 2, { dx: 0, dz: 0 })
                await clock.advance(14_000)
                expect(ends).to.have.length(0)
                await clock.advance(2000)
                await eventually(() => ends.length === 1)
                expect(ends[0]!.reason).to.equal("drained")
                expect(ends[0]!.state).to.deep.equal({ hits: 0 })
                expect((await replacement.hello("arena", "m5", user)).status).to.equal("ended")
            } finally {
                replacement.resetForTests()
            }
        })

        it("a room whose owner died is finalised once as lost, on hello or on boot", async function () {
            const user = { userId: "user-1", isGuest: false }
            await runtime.input("arena", "m6", user, 1, { dx: 1, dz: 0 })
            await runtime.input("arena", "m7", user, 1, { dx: 1, dz: 0 })
            runtime.resetForTests() // the owner is gone: no beats, no onEnd
            await clock.advance(16_000)
            const replacement = newRuntime("owner-b")
            try {
                expect((await replacement.hello("arena", "m6", user)).status).to.equal("lost")
                expect(ends).to.deep.equal([
                    { state: null, reason: "lost" },
                    { state: null, reason: "lost" },
                ])
                expect((await replacement.hello("arena", "m7", user)).status).to.equal("lost")
                expect(ends).to.have.length(2)
            } finally {
                replacement.resetForTests()
            }
        })

        it("fits three 6-player rooms on free development and refuses a fourth with room_full, even when they start at once", async function () {
            const results = await Promise.allSettled(
                ["r1", "r2", "r3", "r4", "r6"].map((id) =>
                    runtime.hello("arena", id, { userId: "user-1", isGuest: false }),
                ),
            )
            expect(results.filter((result) => result.status === "fulfilled")).to.have.length(3)
            expect(runtime.running()).to.have.length(3)
            const refusal = await expectRefusal(
                runtime.hello("arena", "r5", { userId: "user-1", isGuest: false }),
                429,
                "room_full",
            )
            expect(refusal.retryAfterSeconds).to.be.within(1, 60)
            // A published environment (the relay says so) takes it.
            relay.tier = "PUBLISHED"
            await clock.advance(200)
            expect(
                (await runtime.hello("arena", "r5", { userId: "user-1", isGuest: false })).status,
            ).to.equal("live")
        })

        it("sends positions only when a frame is over the declared cap, and logs it once", async function () {
            runtime.resetForTests()
            def = arena(ends, { snapshotBytes: 257 })
            runtime = newRuntime("owner-a", def)
            for (let index = 0; index < 6; index++) {
                await runtime.send("arena", "m8-".padEnd(40, "x"), `player-${index}`, {
                    dx: 1,
                    dz: 0,
                    shoot: true,
                })
            }
            await clock.advance(1000)
            const frames = relay.frames.map((frame) => decode(frame.frame))
            expect(
                frames.every(
                    (frame) => (frame.flags & ROOM_FLAG_POSITIONS_ONLY) !== 0 || frame.events.length === 0,
                ),
            ).to.equal(true)
            expect(frames.at(-1)!.players).to.have.length(6)
            expect(logs.filter((line) => line.includes("room_snapshot_too_large"))).to.have.length(1)
        })

        it("admits only who `admit` says, keeps membership per user, and kicks with revoked", async function () {
            await expectRefusal(
                runtime.input("arena", "m9", { userId: "stranger-1", isGuest: false }, 1, { dx: 1, dz: 0 }),
                403,
                "room_not_admitted",
            )
            const user = { userId: "user-1", isGuest: false }
            for (let attempt = 0; attempt < 5; attempt++) {
                await runtime.hello("arena", "m9", user)
                await runtime.input("arena", "m9", user, attempt + 1, { dx: 0, dz: 0 })
            }
            expect((await runtime.get("arena", "m9")).players).to.have.length(1)
            await runtime.kick("arena", "m9", "user-1")
            expect(relay.kicked).to.deep.equal(["user-1"])
            await expectRefusal(runtime.input("arena", "m9", user, 9, { dx: 0, dz: 0 }), 403, "room_kicked")
            // Neither hello nor the fallback poll hands a kicked user the frames.
            await expectRefusal(runtime.hello("arena", "m9", user), 403, "room_kicked")
            await expectRefusal(runtime.snapshot("arena", "m9", user), 403, "room_kicked")
            // Another process (a restart) knows the kick from the lease row.
            const other = newRuntime("owner-b")
            try {
                await expectRefusal(other.hello("arena", "m9", user), 403, "room_kicked")
            } finally {
                other.resetForTests()
            }
        })

        it("counts seq per client session: a reload starts again from 1 and is never dropped", async function () {
            const user = { userId: "user-1", isGuest: false }
            await runtime.input("arena", "m10", user, 7, { dx: 1, dz: 0 }, "tab-a")
            await runtime.input("arena", "m10", user, 3, { dx: 1, dz: 0 }, "tab-a") // older: dropped
            await clock.advance(100)
            expect(decode(relay.frames.at(-1)!.frame).players[0]).to.include({ ackSeq: 7 })
            await runtime.input("arena", "m10", user, 1, { dx: -1, dz: 0 }, "tab-b") // the reloaded page
            await clock.advance(100)
            const frame = decode(relay.frames.at(-1)!.frame)
            expect(frame.players[0]).to.include({ ackSeq: 1 })
            expect((await runtime.get("arena", "m10")).players[0]).to.include({ ackSeq: 1 })
            await expectRefusal(
                runtime.input("arena", "m10", user, 2, { dx: 0, dz: 0 }, "bad session!"),
                400,
                "room_input_invalid",
            )
        })

        it("with live off (no relay) sends each event once, never piling them up", async function () {
            runtime.resetForTests()
            const { LiveRoomRuntime: Runtime } = await import("../../src/Services/Live/LiveRoomRuntime.js")
            const saved = process.env.LIVE_URL
            delete process.env.LIVE_URL
            const views: number[] = []
            runtime = new Runtime({ rooms: () => [def], clock, owner: "owner-off", log: () => undefined })
            try {
                const user = { userId: "user-1", isGuest: false }
                await runtime.input("arena", "m12", user, 1, { dx: 1, dz: 0, shoot: true })
                for (let tick = 0; tick < 5; tick++) {
                    await clock.advance(tick === 0 ? 0 : 100) // the first tick runs at once
                    const hello = await runtime.hello("arena", "m12", user)
                    views.push(decode(hello.frame!).events.length)
                }
                expect(views).to.deep.equal([1, 0, 0, 0, 0])
            } finally {
                if (saved !== undefined) process.env.LIVE_URL = saved
            }
        })

        it("never loses a refused frame's events, and never queues frames behind a slow publish", async function () {
            const user = { userId: "user-1", isGuest: false }
            relay.mode = "refuse"
            await runtime.input("arena", "m11", user, 1, { dx: 1, dz: 0, shoot: true })
            await clock.advance(100) // this frame (with the shot) is refused
            expect(decode(relay.frames.at(-1)!.frame).events).to.have.length(1)
            relay.mode = "ok"
            await clock.advance(100)
            expect(decode(relay.frames.at(-1)!.frame).events).to.deep.include({
                kind: 1,
                from: 0,
                to: 0,
                x: 0.1,
                z: 0,
            })
            await clock.advance(100)
            expect(decode(relay.frames.at(-1)!.frame).events).to.have.length(0)
            // A timed-out frame may have been delivered: its events are not sent again.
            await runtime.input("arena", "m11", user, 2, { dx: 1, dz: 0, shoot: true })
            relay.mode = "timeout"
            await clock.advance(100)
            expect(decode(relay.frames.at(-1)!.frame).events).to.have.length(1)
            relay.mode = "ok"
            await clock.advance(100)
            expect(decode(relay.frames.at(-1)!.frame).events).to.have.length(0)
            // Each frame has its own short timeout; two may be in flight; past that a tick sends nothing.
            expect(relay.timeouts.at(-1)).to.equal(300)
            relay.mode = "hang"
            const before = relay.timeouts.length
            await clock.advance(1000)
            expect(relay.timeouts.length - before).to.equal(2)
        })
    })
})

async function expectRefusal(
    work: Promise<unknown>,
    status: number,
    code: string,
): Promise<{ retryAfterSeconds?: number }> {
    try {
        await work
    } catch (error) {
        expect(error).to.include({ status, code })
        return error as { retryAfterSeconds?: number }
    }
    throw new Error(`expected a ${status} ${code} refusal`)
}
