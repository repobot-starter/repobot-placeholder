import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import express, { type Request, type Response } from "express"
import { commonPool } from "../../Data/CommonPool.js"
import { httpStatusFromRpcStatus, RpcError } from "../../Utils/RpcError.js"
import type { Principal } from "../../Utils/Principal.js"
import { principalService } from "../Identity/PrincipalService.js"
import { trustedClientIp } from "../Identity/RequestClient.js"
import { liveConfig } from "./LiveConfig.js"
import { LIVE_MAP_PATH, mapTiles } from "./LiveMapTiles.js"
import { liveBulkTopic, liveDeliveryOk, liveRowTopic, liveTableTopic } from "./LiveListener.js"
import { assertSessionNotEnded, liveTableRule, takeLiveTicket } from "./LiveService.js"
import {
    LIVE_TICKET_LIFETIME_SECONDS,
    LIVE_TICKET_MAX_TOPICS,
    isPageOrigin,
    newLiveTicketId,
    signLiveTicket,
} from "./LiveTicketSigner.js"
import { LIVE_TOPIC_ID_PATTERN } from "./LiveTopicRules.js"
import { ROOM_ID_PATTERN } from "./LiveRoom.js"
import { roomTopic } from "./LiveRoomFrame.js"
import { liveRoomDefinition, liveRoomForwarding } from "./LiveRoomRoutes.js"
import { sqlLiveRoomStore } from "./LiveRoomStore.js"
import { admitRoomUser, RoomRefusal } from "./LiveRoomRuntime.js"

/**
 * POST /api/_live/ticket: the ticket for `live.query` (docs/live.md
 * "Tables"). Mounted in the app's /api endpoint (`add endpoint` writes
 * `routes.use(liveQueryRoutes(app))`), so the follows it admits are that
 * app's own GET routes.
 *
 *     { "follows": [{ "path": "/api/rides/r1", "on": "rides", "ids": ["r1"] },
 *                   { "path": "/api/rides?status=requested", "on": "rides" }] }
 *
 * Admission runs each `path` in-process, as the caller (the request's
 * Authorization and Cookie headers), through the same Express app, on every
 * (re)connect: a follow with `ids` needs a 2xx whose body contains each id
 * and gets `<on>:r:<id>` (and `<on>:b`, statements too large to name rows);
 * one without needs a 2xx and gets `<on>:t`. `on` must be a declared
 * `liveTopic.table(...)`. Events carry no data: the client refetches the
 * same GET, which is the only read and the only authorisation.
 *
 * A room follow, `{ "room": "arena", "id": "m1" }` (`live.room`), shares
 * the ticket and the stream: it is admitted by the room's `admit` hook
 * (and refused once the user was kicked) and gets `room:<name>:<id>`,
 * whose events carry the room's packed frames.
 *
 * Answers `{ ticket: { url, expiresTime } | null, refused: [{ index, status }] }`.
 * `ticket` is null when live is off (no LIVE capability, the sandbox, or
 * the start-up self-notify check failed) or nothing was admitted: clients
 * then poll the same GETs.
 */
export const LIVE_TICKET_PATH = "/_live/ticket"

/** The slowest an admission GET may be. */
const ADMISSION_TIMEOUT_MS = 5000
/** The most of a GET's body read to find its ids. */
const ADMISSION_MAX_BODY_BYTES = 1024 * 1024

export interface LiveTableFollow {
    path: string
    on: string
    ids?: string[]
}

/** A live room's frames (`live.room(name, id)`). */
export interface LiveRoomFollow {
    room: string
    id: string
}

export type LiveFollow = LiveTableFollow | LiveRoomFollow

function isRoomFollow(follow: LiveFollow): follow is LiveRoomFollow {
    return "room" in follow
}

export interface LiveFollowRefusal {
    index: number
    status: number
}

export interface LiveQueryTicketAnswer {
    ticket: { url: string; expiresTime: string } | null
    refused: LiveFollowRefusal[]
    /** Why `ticket` is null ("off" or "refused"); absent with a ticket. */
    reason?: "off" | "refused"
}

/** The relay topics one admitted follow gets. */
export function followTopics(follow: LiveFollow): string[] {
    if (isRoomFollow(follow)) {
        return [roomTopic(follow.room, follow.id)]
    }
    if (follow.ids === undefined || follow.ids.length === 0) {
        return [liveTableTopic(follow.on)]
    }
    return [...follow.ids.map((id) => liveRowTopic(follow.on, id)), liveBulkTopic(follow.on)]
}

/** The ticket route, to mount on the app's /api routes. `app` serves the admission GETs. */
export function liveQueryRoutes(app: express.Express): express.Router {
    const router = express.Router()
    // Room routes and room paths that reached this export: on to the rooms export (LiveRoomRoutes.ts).
    router.use(liveRoomForwarding())
    // LiveMap's tile source (LiveMapTiles.ts): public, the same for every caller.
    router.get(LIVE_MAP_PATH, (_request: Request, response: Response) => {
        response.set("Cache-Control", "public, max-age=300").json(mapTiles())
    })
    router.post(
        LIVE_TICKET_PATH,
        express.json({ limit: "32kb" }),
        async (request: Request, response: Response) => {
            try {
                response.json(await answerTicket(app, request))
            } catch (error) {
                if (error instanceof RpcError) {
                    // A spent ticket budget is a plain 429, so clients back off.
                    response
                        .status(
                            error.status === "RESOURCE_EXHAUSTED"
                                ? 429
                                : httpStatusFromRpcStatus(error.status),
                        )
                        .json({ error: { code: error.status, message: error.message } })
                    return
                }
                console.error("[Live] the table ticket failed", error)
                response.status(500).json({ error: { code: "INTERNAL", message: "The live ticket failed." } })
            }
        },
    )
    return router
}

async function answerTicket(app: express.Express, request: Request): Promise<LiveQueryTicketAnswer> {
    const follows = parseFollows(request.body)
    const config = liveConfig()
    if (config === undefined) {
        return { ticket: null, refused: [], reason: "off" }
    }
    let principal: Principal | undefined
    try {
        principal = await principalService.principalFromAuthorizationHeader(request.headers.authorization)
    } catch {
        throw new RpcError("UNAUTHENTICATED", "Sign in again to get live updates.")
    }
    // Every ticket costs up to 20 admission GETs: signed-in callers share
    // their user's budget, anonymous ones their network's.
    takeLiveTicket(
        principal?.userId ?? principal?.authSubject ?? `ip:${trustedClientIp(request) ?? "unknown"}`,
    )
    commonPool()
    // Table signals need the listener; room frames do not.
    const tablesOk = await liveDeliveryOk()
    if (!tablesOk && follows.every((follow) => !isRoomFollow(follow))) {
        // Logged loudly once by the listener (liveOffReason); the client polls.
        return { ticket: null, refused: [], reason: "off" }
    }
    const origin = request.headers.origin
    if (origin !== undefined && !isPageOrigin(origin)) {
        throw new RpcError(
            "INVALID_ARGUMENT",
            "Live tickets are issued only to a page origin (https://host).",
        )
    }
    // One GET per distinct path, however many follows name it.
    const bodies = new Map<string, Promise<Admission>>()
    const statuses = await Promise.all(
        follows.map(async (follow) => {
            if (isRoomFollow(follow)) {
                return admitRoom(follow, principal)
            }
            if (!tablesOk) {
                return 503
            }
            let admission = bodies.get(follow.path)
            if (admission === undefined) {
                admission = admissionGet(app, request, follow.path)
                bodies.set(follow.path, admission)
            }
            const { status, text } = await admission
            if (status < 200 || status >= 300 || follow.ids === undefined || follow.ids.length === 0) {
                return status
            }
            return follow.ids.every((id) => text.includes(JSON.stringify(id))) ? status : 422
        }),
    )
    const refused: LiveFollowRefusal[] = []
    const topics = new Set<string>()
    statuses.forEach((status, index) => {
        if (status >= 200 && status < 300) {
            for (const topic of followTopics(follows[index]!)) topics.add(topic)
        } else {
            refused.push({ index, status })
        }
    })
    if (topics.size === 0) {
        return { ticket: null, refused, reason: "refused" }
    }
    if (topics.size > LIVE_TICKET_MAX_TOPICS) {
        throw new RpcError(
            "INVALID_ARGUMENT",
            `At most ${LIVE_TICKET_MAX_TOPICS} live topics per stream; follow the table (no ids) instead of many rows.`,
        )
    }
    if (principal !== undefined) {
        await assertSessionNotEnded(principal)
    }
    const userId = principal?.userId ?? ""
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + LIVE_TICKET_LIFETIME_SECONDS
    const ticket = signLiveTicket(config.ticketKey, {
        deploySlug: config.deploySlug,
        userId,
        topics: [...topics],
        origin: origin ?? null,
        expiresAtSeconds,
        ticketId: newLiveTicketId(),
        // Anonymous callers count against the relay's guest caps, like guest sessions.
        guest: principal?.isGuest === true || userId === "",
        keyEpoch: config.keyEpoch,
    })
    return {
        ticket: {
            url: `${config.url}/subscribe?ticket=${encodeURIComponent(ticket)}`,
            expiresTime: new Date(expiresAtSeconds * 1000).toISOString(),
        },
        refused,
    }
}

/** A room follow's admission: 2xx when the room's `admit` says yes and the user was not kicked. */
async function admitRoom(follow: LiveRoomFollow, principal: Principal | undefined): Promise<number> {
    if (principal?.userId === undefined) {
        return 401
    }
    try {
        // The same admission as hello, the fallback poll and a first input (kicked users refused).
        await admitRoomUser(
            liveRoomDefinition(follow.room)!,
            follow.id,
            { userId: principal.userId, isGuest: principal.isGuest === true },
            (name, id, userId) => sqlLiveRoomStore.isKicked(name, id, userId),
        )
        return 200
    } catch (error) {
        if (!(error instanceof RoomRefusal)) {
            console.warn(
                `[Live] room ${follow.room} admission failed: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        return 403
    }
}

/** Validates the body: 1 to 20 follows of a site path, a declared table topic and up to 20 ids, or a declared room and its id. */
export function parseFollows(body: unknown): LiveFollow[] {
    const follows = (body as { follows?: unknown } | undefined)?.follows
    if (!Array.isArray(follows) || follows.length === 0 || follows.length > LIVE_TICKET_MAX_TOPICS) {
        throw new RpcError(
            "INVALID_ARGUMENT",
            `Send { follows: [{ path, on, ids? }] } with 1 to ${LIVE_TICKET_MAX_TOPICS} follows.`,
        )
    }
    return follows.map((raw: unknown) => {
        const follow = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>
        if (follow.room !== undefined) {
            const { room, id } = follow
            if (typeof room !== "string" || liveRoomDefinition(room) === undefined) {
                throw new RpcError(
                    "INVALID_ARGUMENT",
                    `"${String(room)}" is not a live room. Declare it in Services/Live/LiveRooms.ts (spaceboy add room; spaceboy api live-game).`,
                )
            }
            if (typeof id !== "string" || !ROOM_ID_PATTERN.test(id)) {
                throw new RpcError("INVALID_ARGUMENT", 'A room id is 1 to 40 letters, digits, "_" or "-".')
            }
            return { room, id }
        }
        const { path, on, ids } = follow
        if (typeof path !== "string" || !isSitePath(path)) {
            throw new RpcError(
                "INVALID_ARGUMENT",
                "A follow's path is the app's own GET route, for example \"/api/rides/r1\".",
            )
        }
        const rule = typeof on === "string" ? liveTableRule(on) : undefined
        if (typeof on !== "string" || rule === undefined) {
            throw new RpcError(
                "INVALID_ARGUMENT",
                `"${String(on)}" is not a live table. Declare it in Services/Live/LiveTopics.ts: ` +
                    `${String(on)}: liveTopic.table(<table>) (spaceboy add table --live; spaceboy api live tables).`,
            )
        }
        const pathname = path.split("?")[0]!
        const prefixes = rule.paths ?? []
        if (!prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
            throw new RpcError(
                "INVALID_ARGUMENT",
                `"${pathname}" is not one of "${on}"'s routes (${prefixes.join(", ")}). Declare them: ` +
                    `${on}: liveTopic.table(<table>, { paths: ["/api/..."] }) in Services/Live/LiveTopics.ts.`,
            )
        }
        if (ids === undefined) {
            return { path, on }
        }
        if (
            !Array.isArray(ids) ||
            ids.length > LIVE_TICKET_MAX_TOPICS ||
            !ids.every((id) => typeof id === "string" && LIVE_TOPIC_ID_PATTERN.test(id))
        ) {
            throw new RpcError(
                "INVALID_ARGUMENT",
                `ids are up to ${LIVE_TICKET_MAX_TOPICS} row ids of letters, digits, "_" or "-".`,
            )
        }
        return { path, on, ids: [...new Set(ids as string[])] }
    })
}

function isSitePath(path: string): boolean {
    return (
        path.length <= 2048 &&
        /^\/[^/\\]/.test(path) &&
        !/[\s#]/.test(path) &&
        !path.includes("..") &&
        !path.startsWith("/_live") &&
        !path.includes(`${LIVE_TICKET_PATH}`)
    )
}

interface Admission {
    status: number
    /** The 2xx body (up to ADMISSION_MAX_BODY_BYTES), to find row ids in. */
    text: string
}

/** The GET as the caller: its status and, for a 2xx, its body. 503 when it failed or timed out. */
async function admissionGet(app: express.Express, request: Request, path: string): Promise<Admission> {
    const base = await loopbackBase(app)
    const headers: Record<string, string> = { accept: "application/json", "x-live-admission": "1" }
    for (const name of ["authorization", "cookie"] as const) {
        const value = request.headers[name]
        if (typeof value === "string") headers[name] = value
    }
    try {
        const answer = await fetch(`${base}${path}`, {
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(ADMISSION_TIMEOUT_MS),
        })
        if (answer.status < 200 || answer.status >= 300) {
            await answer.body?.cancel()
            return { status: answer.status, text: "" }
        }
        return { status: answer.status, text: await readText(answer, ADMISSION_MAX_BODY_BYTES) }
    } catch (error) {
        console.warn(
            `[Live] admission GET ${path.split("?")[0]} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { status: 503, text: "" }
    }
}

async function readText(answer: globalThis.Response, maxBytes: number): Promise<string> {
    const reader = answer.body?.getReader()
    if (reader === undefined) return ""
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        size += value.byteLength
        if (size >= maxBytes) {
            await reader.cancel()
            break
        }
    }
    return Buffer.concat(chunks).toString("utf8")
}

const loopbacks = new WeakMap<express.Express, Promise<string>>()

/**
 * The app on a loopback port of this process: admission GETs go through
 * the same Express app, middleware and all, as the caller's own request
 * would. Created once per app; never keeps the process alive.
 */
function loopbackBase(app: express.Express): Promise<string> {
    let base = loopbacks.get(app)
    if (base === undefined) {
        base = new Promise<string>((resolve, reject) => {
            const server: Server = createServer(app)
            server.once("error", reject)
            server.listen(0, "127.0.0.1", () => {
                server.unref()
                resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
            })
        })
        // eslint-disable-next-line drizzle/enforce-delete-with-where -- an in-memory collection, not a table
        base.catch(() => loopbacks.delete(app))
        loopbacks.set(app, base)
    }
    return base
}
