import http from "node:http"
import type { AddressInfo } from "node:net"
import { expect } from "chai"
import express from "express"
import { FakeMailWrapper, setMailWrapperForTests } from "../../src/DependencyWrappers/MailWrapper/index.js"
import {
    FakeLiveRelayWrapper,
    setLiveRelayWrapperForTests,
} from "../../src/DependencyWrappers/LiveRelayWrapper/index.js"
import { auth } from "../../src/Services/Identity/Auth.js"
import {
    field,
    liveQueryRoutes,
    liveRoom,
    liveRoomRoutes,
    LiveRoomRuntime,
    resetLiveTicketRateForTests,
    room,
    setLiveRoomsForTests,
    type AnyLiveRoom,
} from "../../src/Services/Live/index.js"
import { resetValidatedEnvForTests } from "../../src/Utils/Env.js"

/**
 * Live rooms over HTTP: one ticket for a room follow (admitted by `admit`),
 * hello, input (204, never a snapshot), the app's own REST under the room's
 * `path` through room.get / room.send, and an /api export forwarding room
 * routes to the rooms export.
 */
describe("Live rooms over HTTP", function () {
    const env: Record<string, string> = {
        AUTH_MODE: "builtin",
        AUTH_JWT_SECRET: "bb".repeat(32),
        APP_BASE_URL: "https://arena.example.test",
        AUTH_METHODS: "email-code,password,anonymous",
        LIVE_URL: "https://relay.test",
        LIVE_PUBLISH_KEY: `lp1.${Buffer.from("spec-env").toString("base64url")}.secret`,
        LIVE_TICKET_KEY: "ticket-key",
    }
    const restore: Record<string, string | undefined> = {}
    const servers: http.Server[] = []
    let relay: FakeLiveRelayWrapper
    let arena: AnyLiveRoom
    let player: { userId: string; token: string }
    let stranger: { userId: string; token: string }

    async function listen(app: express.Express): Promise<string> {
        const server = http.createServer(app)
        servers.push(server)
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }

    /** The app's /api endpoint, as `add endpoint` writes it, with match routes under the room's path. */
    function apiApp(): express.Express {
        const app = express()
        const routes = express.Router()
        routes.use(liveQueryRoutes(app))
        routes.post("/matches/:id/move", express.json(), (request, response, next) => {
            void (async () => {
                const me = await auth.requireUser(request)
                await room.send(arena, request.params.id!, me.userId, request.body)
                response.json(await room.get(arena, request.params.id!))
            })().catch(next)
        })
        app.use("/api", routes)
        app.use(routes)
        return app
    }

    /** The rooms export: the kit's routes, then the same /api app. */
    function roomsApp(): express.Express {
        const app = express()
        app.use(liveRoomRoutes())
        app.use(apiApp())
        return app
    }

    beforeEach(async function () {
        for (const [name, value] of Object.entries(env)) {
            restore[name] = process.env[name]
            process.env[name] = value
        }
        resetValidatedEnvForTests()
        resetLiveTicketRateForTests()
        setMailWrapperForTests(new FakeMailWrapper())
        relay = new FakeLiveRelayWrapper()
        setLiveRelayWrapperForTests(relay)
        const made = await auth.createTestUser({ email: "player@example.com" })
        player = { userId: made.userId, token: made.token }
        const other = await auth.createTestUser({ email: "stranger@example.com" })
        stranger = { userId: other.userId, token: other.token }
        arena = liveRoom<{ moves: number }, { dx: number }, { x: number }>("arena", {
            hz: 10,
            maxPlayers: 4,
            seconds: 30,
            path: "/api/matches/**",
            fields: { player: { x: field.cm() } },
            admit: ({ user }) => user.userId === player.userId,
            init: () => ({ moves: 0 }),
            input: (raw) =>
                typeof (raw as { dx?: unknown })?.dx === "number" ? (raw as { dx: number }) : undefined,
            step: (state, tick) => {
                for (const each of tick.players) {
                    if (each.inputFresh && each.input !== undefined) {
                        each.x += each.input.dx
                        state.moves += 1
                    }
                }
            },
        }) as AnyLiveRoom
        setLiveRoomsForTests([arena], new LiveRoomRuntime({ rooms: () => [arena], log: () => undefined }))
    })

    afterEach(function () {
        setLiveRoomsForTests(undefined)
        setLiveRelayWrapperForTests(undefined)
        setMailWrapperForTests(undefined)
        for (const server of servers.splice(0)) server.close()
        for (const [name, value] of Object.entries(restore)) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
        delete process.env.FUNCTION_TARGET
        delete process.env.LIVE_ROOMS_URL
        resetValidatedEnvForTests()
    })

    const post = (base: string, path: string, token: string | undefined, body?: unknown) =>
        fetch(`${base}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        })

    it("admits a room follow through `admit` on the shared ticket, and refuses strangers and unknown rooms", async function () {
        const base = await listen(apiApp())
        const admitted = await post(base, "/api/_live/ticket", player.token, {
            follows: [{ room: "arena", id: "m1" }],
        })
        expect(admitted.status).to.equal(200)
        const answer = (await admitted.json()) as { ticket: { url: string } | null; refused: unknown[] }
        expect(answer.ticket?.url).to.match(/^https:\/\/relay\.test\/subscribe\?ticket=/)
        expect(answer.refused).to.deep.equal([])

        const refused = (await (
            await post(base, "/api/_live/ticket", stranger.token, { follows: [{ room: "arena", id: "m1" }] })
        ).json()) as {
            ticket: unknown
            refused: { index: number; status: number }[]
        }
        expect(refused.ticket).to.equal(null)
        expect(refused.refused).to.deep.equal([{ index: 0, status: 403 }])

        const unknown = await post(base, "/api/_live/ticket", player.token, {
            follows: [{ room: "nope", id: "m1" }],
        })
        expect(unknown.status).to.equal(400)
    })

    it("answers hello with the schema, takes inputs with 204 and no body, and serves the app's REST through room.get and room.send", async function () {
        const base = await listen(roomsApp())
        const hello = (await (await post(base, "/api/_rooms/arena/m2/hello", player.token)).json()) as Record<
            string,
            unknown
        >
        expect(hello).to.deep.include({ status: "live", hz: 10, you: null })
        expect(hello.schema).to.deep.equal({
            player: [{ name: "x", type: "i16", scale: 100 }],
            meta: [],
            event: [],
        })

        const input = await post(base, "/api/_rooms/arena/m2/input", player.token, {
            seq: 1,
            input: { dx: 2 },
        })
        expect(input.status).to.equal(204)
        expect(await input.text()).to.equal("")
        expect(
            (await post(base, "/api/_rooms/arena/m2/input", stranger.token, { seq: 1, input: { dx: 2 } }))
                .status,
        ).to.equal(403)

        await new Promise((resolve) => setTimeout(resolve, 250))
        const view = (await (await post(base, "/api/matches/m2/move", player.token, { dx: 1 })).json()) as {
            players: { userId: string; ackSeq: number }[]
        }
        expect(view.players).to.have.length(1)
        expect(view.players[0]).to.include({ userId: player.userId, ackSeq: 2 })
        expect(
            relay.calls.some((call) => call.kind === "publishFrame" && call.topic === "room:arena:m2"),
        ).to.equal(true)
    })

    it("refuses a kicked player the ticket as well as hello and the poll", async function () {
        const roomsBase = await listen(roomsApp())
        expect(
            (await post(roomsBase, "/api/_rooms/arena/k1/input", player.token, { seq: 1, input: { dx: 1 } }))
                .status,
        ).to.equal(204)
        await room.kick(arena, "k1", player.userId)
        const ticket = (await (
            await post(roomsBase, "/api/_live/ticket", player.token, {
                follows: [{ room: "arena", id: "k1" }],
            })
        ).json()) as { ticket: unknown; refused: { status: number }[] }
        expect(ticket.ticket).to.equal(null)
        expect(ticket.refused).to.deep.equal([{ index: 0, status: 403 }])
        expect((await post(roomsBase, "/api/_rooms/arena/k1/hello", player.token)).status).to.equal(403)
        const poll = await fetch(`${roomsBase}/api/_rooms/arena/k1`, {
            headers: { authorization: `Bearer ${player.token}` },
        })
        expect(poll.status).to.equal(403)
    })

    it("in the functions emulator, pins every room request to one worker process", async function () {
        process.env.FUNCTIONS_EMULATOR = "true"
        process.env.LIVE_ROOMS_EMULATOR_PORT = String(48000 + Math.floor(Math.random() * 1000))
        try {
            // Two workers of the rooms export: each its own Express app, as the emulator loads it per process.
            const seen: string[] = []
            const workerA = express()
            workerA.use((request, _response, next) => {
                seen.push(`a:${request.headers["x-live-rooms-host"] === "1" ? "forwarded" : "direct"}`)
                next()
            })
            workerA.use(liveRoomRoutes())
            workerA.use(apiApp())
            const baseA = await listen(workerA)
            const baseB = await listen(roomsApp())
            expect((await post(baseA, "/api/_rooms/arena/e1/hello", player.token)).status).to.equal(200) // A becomes the host
            const viaB = await post(baseB, "/api/_rooms/arena/e1/hello", player.token)
            expect(viaB.status).to.equal(200)
            expect(((await viaB.json()) as { status: string }).status).to.equal("live")
            expect(seen).to.deep.equal(["a:direct", "a:forwarded"])
        } finally {
            delete process.env.FUNCTIONS_EMULATOR
            delete process.env.LIVE_ROOMS_EMULATOR_PORT
        }
    })

    it("forwards room routes and room paths that reach another /api export to the rooms export", async function () {
        const roomsBase = await listen(roomsApp())
        process.env.LIVE_ROOMS_URL = roomsBase
        process.env.FUNCTION_TARGET = "app_dev_x1__api__request__api"
        const apiBase = await listen(apiApp())
        const hello = await post(apiBase, "/api/_rooms/arena/m3/hello", player.token)
        expect(hello.status).to.equal(200)
        expect(((await hello.json()) as { status: string }).status).to.equal("live")
        const moved = await post(apiBase, "/api/matches/m3/move", player.token, { dx: 1 })
        expect(moved.status).to.equal(200)
        expect(((await moved.json()) as { players: unknown[] }).players).to.have.length(1)
    })
})
