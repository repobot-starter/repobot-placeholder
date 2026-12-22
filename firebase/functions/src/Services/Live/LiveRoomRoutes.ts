import { AsyncLocalStorage } from "node:async_hooks"
import { createServer, type Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import { auth } from "../Identity/Auth.js"
import { RpcError, httpStatusFromRpcStatus } from "../../Utils/RpcError.js"
import { liveConfig } from "./LiveConfig.js"
import { roomTopic } from "./LiveRoomFrame.js"
import { getLiveRelayWrapper } from "../../DependencyWrappers/LiveRelayWrapper/index.js"
import { liveRoomRegistryProblems, type AnyLiveRoom } from "./LiveRoom.js"
import { LiveRoomRuntime, RoomRefusal, type RoomHold, type RoomView } from "./LiveRoomRuntime.js"
import { liveRooms } from "./LiveRooms.js"

/**
 * The HTTP side of live rooms (docs/live.md "Rooms").
 *
 * The `rooms` export (src/index.ts, maxInstances 1) serves:
 *
 *     POST /api/_rooms/<name>/<id>/input   { session, seq, input } -> 204 (never a snapshot: inputs cannot poll;
 *                                          a new session, a reload, counts seq from 1 again)
 *     POST /api/_rooms/<name>/<id>/hello   -> { status, hz, schema, you, secondsLeft, frame }
 *     GET  /api/_rooms/<name>/<id>         -> the same (the fallback poll, only while the stream is refused)
 *     POST /_rooms/<name>/<id>/hold        the CPU hold: the runtime's own request, open while the room runs
 *
 * and the app's own routes under each room's `path`, where `room.get` and
 * `room.send` work. How requests reach it: the site routes `/api/_rooms/**`
 * and every room `path` to the `rooms` export (repobot.deploy.json
 * `apiRoutes`, which `spaceboy add room` writes ahead of `/api/**`; the
 * first match wins). A request that reaches another export anyway (its
 * function URL, the emulator) is forwarded by `liveRoomForwarding`, which
 * `liveQueryRoutes` mounts in every /api endpoint.
 */

export const ROOMS_EXPORT = "rooms__request__api"

/** Set for every request the rooms export's app serves (liveRoomRoutes is mounted first in it). */
const servedByRooms = new AsyncLocalStorage<boolean>()

let rooms: () => readonly AnyLiveRoom[] = () => liveRooms
let runtime: LiveRoomRuntime | undefined

/** The process's room engine (created on first use). */
export function liveRoomRuntime(): LiveRoomRuntime {
    if (runtime === undefined) {
        const problems = liveRoomRegistryProblems(rooms())
        if (problems.length > 0) throw new Error(`Services/Live/LiveRooms.ts: ${problems.join("; ")}`)
        runtime = new LiveRoomRuntime({ rooms, hold: selfHold() })
        if (process.env.NODE_ENV !== "test") {
            const current = runtime
            process.once("SIGTERM", () => {
                void current.stopAll()
            })
        }
    }
    return runtime
}

/** Test-only: the rooms (and a fresh engine with the given dependencies). */
export function setLiveRoomsForTests(
    registry: readonly AnyLiveRoom[] | undefined,
    engine?: LiveRoomRuntime,
): void {
    runtime?.resetForTests()
    rooms = registry === undefined ? () => liveRooms : () => registry
    runtime = engine
}

/** The declared room by name, or undefined. */
export function liveRoomDefinition(name: string): AnyLiveRoom | undefined {
    return rooms().find((room) => room.name === name)
}

/**
 * The app's handle on its rooms, from its own REST routes (under the
 * room's `path`, which run on the `rooms` export):
 *
 *     await room.send(arenaRoom, matchId, me.userId, { dx: 1, shoot: true })
 *     response.json(await room.get(arenaRoom, matchId))
 */
export const room = {
    /** The current view (players with their fields, `view(state)`); starts the room if needed. */
    async get(definition: AnyLiveRoom | string, id: string): Promise<RoomView> {
        assertRoomProcess("room.get")
        return liveRoomRuntime().get(nameOf(definition), id)
    },
    /** Acts as a player: joins the user if needed and applies `input` (seq: the client's counter, or the next one). */
    async send(
        definition: AnyLiveRoom | string,
        id: string,
        userId: string,
        input: unknown,
        seq?: number,
    ): Promise<void> {
        assertRoomProcess("room.send")
        await liveRoomRuntime().send(nameOf(definition), id, userId, input, seq)
    },
    /** Removes a player: no new ticket for this room, and their streams close with "revoked". */
    async kick(definition: AnyLiveRoom | string, id: string, userId: string): Promise<void> {
        assertRoomProcess("room.kick")
        await liveRoomRuntime().kick(nameOf(definition), id, userId)
    },
    /** Ends the match now: onEnd(state, "ended"). */
    async end(definition: AnyLiveRoom | string, id: string): Promise<void> {
        assertRoomProcess("room.end")
        await liveRoomRuntime().endRoom(nameOf(definition), id)
    },
    /**
     * A channel (a room with no hz or step): sends `data` as is to everyone
     * following it (cursors, presence). Any export may publish. Keep it
     * small and publish on change, never per frame.
     */
    async publish(definition: AnyLiveRoom | string, id: string, data: unknown): Promise<void> {
        const name = nameOf(definition)
        const def = liveRoomDefinition(name)
        if (def === undefined || def.hz !== 0) {
            throw new RpcError(
                "FAILED_PRECONDITION",
                `room.publish is for channels (a room declared without hz or step); "${name}" is not one.`,
            )
        }
        const config = liveConfig()
        if (config === undefined) return
        await getLiveRelayWrapper().publish(
            { url: config.url, publishKey: config.publishKey },
            { topic: roomTopic(name, id), data },
        )
    },
}

function nameOf(definition: AnyLiveRoom | string): string {
    return typeof definition === "string" ? definition : definition.name
}

function assertRoomProcess(verb: string): void {
    if (!ownsRooms() && servedByRooms.getStore() !== true) {
        throw new RpcError(
            "FAILED_PRECONDITION",
            `${verb} runs only on the rooms export: declare this route under the room's path (liveRoom({ path: "/api/matches/**" })) so it is served there.`,
        )
    }
}

// ---- where rooms run -----------------------------------------------------------

/**
 * Whether this process holds the rooms: the `rooms` export, or a process
 * that serves every export (the development service, the emulator's local
 * server, tests).
 */
export function ownsRooms(env: NodeJS.ProcessEnv = process.env): boolean {
    const target = env.FUNCTION_TARGET?.trim()
    return (
        target === undefined ||
        target === "" ||
        target.endsWith(ROOMS_EXPORT) ||
        (env.DEV_SERVICE_URL ?? "") !== ""
    )
}

/**
 * The `rooms` export's own URL (no trailing slash), or undefined when it
 * cannot be known (local servers, tests): LIVE_ROOMS_URL when set, the
 * development service's route, the emulator's, or the deployed function's.
 */
export function roomsExportUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const explicit = env.LIVE_ROOMS_URL?.trim()
    if (explicit) return explicit.replace(/\/+$/, "")
    const target = env.FUNCTION_TARGET?.trim() ?? ""
    const separator = target.indexOf("__")
    // Deployed names are "{prefix}__{export}"; the prefix never contains "__".
    const prefix =
        env.FUNCTION_PREFIX?.trim() ||
        (separator > 0 && /__(request|message)__/.test(target.slice(separator + 2))
            ? target.slice(0, separator)
            : "")
    const name = prefix === "" ? ROOMS_EXPORT : `${prefix}__${ROOMS_EXPORT}`
    const devService = env.DEV_SERVICE_URL?.trim()
    if (devService) return `${devService.replace(/\/+$/, "")}/${name}`
    const project = env.GCLOUD_PROJECT?.trim()
    const region = (env.GCP_REGION ?? env.FUNCTION_REGION)?.trim() || undefined
    if (env.FUNCTIONS_EMULATOR === "true" && project) {
        return `http://${env.FUNCTIONS_EMULATOR_HOST?.trim() || "127.0.0.1:5001"}/${project}/${region ?? "us-central1"}/${ROOMS_EXPORT}`
    }
    if (project && region && target !== "") return `https://${region}-${project}.cloudfunctions.net/${name}`
    return undefined
}

/**
 * The CPU hold: one request to the rooms export's own URL, open while the
 * room runs, so Cloud Run keeps the instance's CPU between inputs. With no
 * URL (local servers, tests) there is no hold, which only matters where
 * the CPU is throttled.
 */
function selfHold(): RoomHold | undefined {
    const base = roomsExportUrl()
    // The emulator never throttles the CPU, and a held request would pin one of its workers.
    if (base === undefined || process.env.NODE_ENV === "test" || process.env.FUNCTIONS_EMULATOR === "true") {
        return undefined
    }
    let warned = false
    return ({ name, id, token, untilMs }) => {
        const controller = new AbortController()
        let stopped = false
        const open = async (): Promise<void> => {
            while (!stopped && Date.now() < untilMs) {
                try {
                    const response = await fetch(`${base}/_rooms/${name}/${id}/hold`, {
                        method: "POST",
                        headers: { "x-room-hold": token },
                        signal: controller.signal,
                    })
                    await response.arrayBuffer().catch(() => undefined)
                    if (response.status === 409) return // another instance answered: this one is going away
                    if (response.status === 204) return // the room paused or ended
                } catch {
                    if (stopped) return
                }
                if (!warned) {
                    warned = true
                    console.warn(
                        `[Live] rooms: the CPU hold request to ${base} did not stay open; retrying every second`,
                    )
                }
                await new Promise((resolve) => setTimeout(resolve, 1000))
            }
        }
        void open()
        return () => {
            stopped = true
            controller.abort()
        }
    }
}

// ---- routes ----------------------------------------------------------------------

/** The rooms export's own routes (mount first in its Express app). */
export function liveRoomRoutes(): express.Router {
    const router = express.Router()
    // Everything this app serves runs here, with the rooms: room.get and room.send work in it.
    router.use((_request, _response, next) => servedByRooms.run(true, next))
    // The functions emulator runs overlapping requests in separate worker
    // processes; rooms live in one process's memory, so it pins them there.
    router.use(emulatorRoomsHost())
    const handle =
        (work: (request: Request, response: Response) => Promise<void>) =>
        (request: Request, response: Response, next: NextFunction) => {
            work(request, response).catch((error: unknown) => {
                if (error instanceof RoomRefusal) {
                    if (error.retryAfterSeconds !== undefined)
                        response.setHeader("retry-after", String(error.retryAfterSeconds))
                    response.status(error.status).json({
                        error: error.message,
                        code: error.code,
                        ...(error.retryAfterSeconds === undefined
                            ? {}
                            : { retryAfterSeconds: error.retryAfterSeconds }),
                    })
                    return
                }
                if (error instanceof RpcError) {
                    response
                        .status(httpStatusFromRpcStatus(error.status))
                        .json({ error: error.message, code: error.status })
                    return
                }
                next(error)
            })
        }
    const user = async (request: Request) => {
        const caller = await auth.requireUser(request)
        return { userId: caller.userId, isGuest: caller.isGuest }
    }
    for (const base of ["/_rooms", "/api/_rooms"]) {
        router.post(
            `${base}/:name/:id/input`,
            express.json({ limit: "8kb" }),
            handle(async (request, response) => {
                const body = (request.body ?? {}) as { seq?: unknown; input?: unknown; session?: unknown }
                await liveRoomRuntime().input(
                    request.params.name!,
                    request.params.id!,
                    await user(request),
                    body.seq,
                    body.input,
                    body.session,
                )
                response.status(204).end()
            }),
        )
        router.post(
            `${base}/:name/:id/hello`,
            handle(async (request, response) => {
                response.json(
                    await liveRoomRuntime().hello(
                        request.params.name!,
                        request.params.id!,
                        await user(request),
                    ),
                )
            }),
        )
        router.get(
            `${base}/:name/:id`,
            handle(async (request, response) => {
                response.json(
                    await liveRoomRuntime().snapshot(
                        request.params.name!,
                        request.params.id!,
                        await user(request),
                    ),
                )
            }),
        )
    }
    router.post(
        "/_rooms/:name/:id/hold",
        handle(async (request, response) => {
            const token = request.headers["x-room-hold"]
            const held =
                typeof token === "string" &&
                (await liveRoomRuntime().holdOpen(request.params.name!, request.params.id!, token))
            response.status(held ? 204 : 409).end()
        }),
    )
    return router
}

const EMULATOR_HOST_HEADER = "x-live-rooms-host"

/**
 * The functions emulator (local development) gives each overlapping request
 * its own worker process, and its only one-worker mode (--inspect-functions)
 * serializes every function of the app. So in the emulator the first rooms
 * worker to see a request binds 127.0.0.1:LIVE_ROOMS_EMULATOR_PORT (default
 * 5098) with the rooms app and serves every room request; the others forward
 * to it. When that worker goes away (the emulator recycles it), the next
 * request binds the port again: like a restart, its rooms end. Deployed
 * functions never run this.
 */
function emulatorRoomsHost(): express.RequestHandler {
    let hosting: Promise<boolean> | undefined
    let server: Server | undefined
    const port = Number(process.env.LIVE_ROOMS_EMULATOR_PORT ?? 5098)
    const becomeHost = (app: express.Application): Promise<boolean> =>
        new Promise((resolve) => {
            const candidate = createServer(app)
            candidate.once("error", () => resolve(false))
            candidate.listen(port, "127.0.0.1", () => {
                server = candidate
                candidate.unref()
                resolve(true)
            })
        })
    return (request, response, next) => {
        if (process.env.FUNCTIONS_EMULATOR !== "true" || request.headers[EMULATOR_HOST_HEADER] === "1") {
            next()
            return
        }
        hosting ??= becomeHost(request.app)
        void hosting
            .then(async (host) => {
                if (host && server !== undefined) {
                    next()
                    return
                }
                try {
                    await forward(request, response, `http://127.0.0.1:${port}${request.originalUrl}`, {
                        [EMULATOR_HOST_HEADER]: "1",
                    })
                } catch {
                    // The host worker went away: try to become it, for the next request.
                    hosting = undefined
                    if (!response.headersSent) {
                        response
                            .status(503)
                            .json({ error: "The local rooms host restarted; retry.", code: "UNAVAILABLE" })
                    }
                }
            })
            .catch(next)
    }
}

/** Whether a path is a room route or under a room's `path` (with or without the site's /api prefix). */
export function isRoomRequestPath(path: string): boolean {
    if (/^(\/api)?\/_rooms\//.test(path)) return true
    for (const def of rooms()) {
        for (const prefix of def.pathPrefixes) {
            const bare = prefix.replace(/^\/[^/]+/, "")
            for (const candidate of [prefix, bare]) {
                if (candidate !== "" && (path === candidate || path.startsWith(`${candidate}/`))) return true
            }
        }
    }
    return false
}

/**
 * In an /api endpoint that is not the rooms export: forwards room routes
 * and room `path`s to the rooms export (as received: method, body,
 * Authorization, cookies). In the rooms export, or a process serving every
 * export, it passes them on. Mounted by `liveQueryRoutes`.
 */
export function liveRoomForwarding(): express.RequestHandler {
    return (request, response, next) => {
        const path = `${request.baseUrl}${request.path}`
        if (ownsRooms() || servedByRooms.getStore() === true || !isRoomRequestPath(path)) {
            next()
            return
        }
        const base = roomsExportUrl()
        if (base === undefined) {
            response
                .status(503)
                .json({ error: "The rooms export's URL is unknown here.", code: "UNAVAILABLE" })
            return
        }
        void forward(request, response, `${base}${request.originalUrl}`).catch(next)
    }
}

const FORWARDED_HEADERS = [
    "authorization",
    "cookie",
    "content-type",
    "accept",
    "idempotency-key",
    "origin",
    "user-agent",
]

async function forward(
    request: Request,
    response: Response,
    url: string,
    extraHeaders: Record<string, string> = {},
): Promise<void> {
    const headers: Record<string, string> = { ...extraHeaders }
    for (const name of FORWARDED_HEADERS) {
        const value = request.headers[name]
        if (typeof value === "string") headers[name] = value
    }
    let body: Buffer | undefined
    if (request.method !== "GET" && request.method !== "HEAD") {
        if (request.readableEnded || request.body !== undefined) {
            // A body parser ran first: send what it parsed.
            body = request.body === undefined ? undefined : Buffer.from(JSON.stringify(request.body))
        } else {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of request) {
                size += (chunk as Buffer).length
                if (size > 1024 * 1024) {
                    response.status(413).json({ error: "The body is over 1 MB.", code: "INVALID_ARGUMENT" })
                    return
                }
                chunks.push(chunk as Buffer)
            }
            body = Buffer.concat(chunks)
        }
    }
    const answer = await fetch(url, {
        method: request.method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
    })
    response.status(answer.status)
    for (const name of ["content-type", "retry-after", "cache-control"]) {
        const value = answer.headers.get(name)
        if (value !== null) response.setHeader(name, value)
    }
    response.end(Buffer.from(await answer.arrayBuffer()))
}
