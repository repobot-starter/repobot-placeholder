// `add room <name>`: a live room (docs/live.md "Rooms"). The room module in
// src/Services/Rooms/ with its hooks stubbed, its registration in
// src/Services/Live/LiveRooms.ts, the rooms export (maxInstances 1, a
// timeout of the longest room plus 60 s) with its Express app, the site
// routes that reach it ahead of /api/**, LIVE, and a test that checks the
// frame size and plays a match on a fake clock. `--channel`: an untimed
// channel (room.publish), with the registration only.

import { camel, pascal, requireMatch } from "./names.mjs"
import {
    ensureCapability,
    PATHS,
    readDeployManifest,
    renderTemplate,
    ScaffoldError,
    writeDeployManifest,
} from "./project.mjs"

const ROOMS_DIR = "firebase/functions/src/Services/Rooms"
const REGISTRY = "firebase/functions/src/Services/Live/LiveRooms.ts"
const ROOMS_MODULE = `${PATHS.cloudFunctions}/Rooms.ts`
const ROOMS_EXPORT = "rooms__request__api"
const ROOM_ROUTE = "/api/_rooms/**"

// The stub's fields, packed (the kernel's LiveRoomFrame.ts has the layout):
// player x, z (i16), yaw (i16), flags (u8) = 7 B plus the kit's 3; meta name
// (text 12: 13 B) and score (u16), one entry a tick; events kind, from (u8),
// x, z (i16) = 6 B, up to one per player a tick.
const STUB = { player: 7, meta: 15, event: 6 }
/** The relay's budgets on free development (limits.md) and its minimum charge per frame. */
const FREE = { topicRate: 10, publishes: 40, fanout: 64 * 1024, streams: 20 }
const MIN_FRAME = 256
const ID_MAX = 40

/** The charged bytes of the stub's largest frame: the whole SSE frame, envelope included. */
export function stubFrameBytes(name, players) {
    const raw = 8 + players * (3 + STUB.player) + 1 + (1 + STUB.meta) + 1 + players * STUB.event
    const topic = `room:${name}:${"x".repeat(ID_MAX)}`
    const envelope = `event: message\ndata: {"topic":"${topic}","data":""}\n\n`.length
    return Math.max(MIN_FRAME, envelope + 4 * Math.ceil(raw / 3))
}

/** Rooms at once on free development: floor(min(P / H, B / (max(S, 256) x F x H), streams / F)). */
export function freeRooms(hz, bytes, followers) {
    if (hz > FREE.topicRate) return 0
    return Math.floor(
        Math.min(
            FREE.publishes / hz,
            FREE.fanout / (Math.max(bytes, MIN_FRAME) * followers * hz),
            FREE.streams / followers,
        ),
    )
}

function wholeNumber(value, fallback, flag, min, max) {
    if (value === undefined) return fallback
    const number = Number(value)
    if (!Number.isInteger(number) || number < min || number > max) {
        throw new ScaffoldError(`--${flag} ${value} is not a whole number from ${min} to ${max}.`, 2)
    }
    return number
}

export function addRoom(project, name, options) {
    requireMatch(name, /^[a-z][a-z0-9-]{2,31}$/, "Room name", "3 to 32 lowercase letters, digits or -, starting with a letter, e.g. arena")
    const channel = options.channel === true
    const hz = wholeNumber(options.hz, 10, "hz", 1, FREE.topicRate)
    const players = wholeNumber(options.players, 4, "players", 1, 64)
    const seconds = wholeNumber(options.seconds, 180, "seconds", 10, 3540)
    let path
    if (options.path !== undefined) {
        path = options.path
        if (!/^\/api(\/[A-Za-z0-9._~-]+)+\/\*\*$/.test(path) || path.startsWith("/api/_")) {
            throw new ScaffoldError(`--path ${path} is a route prefix under /api ending in /**, e.g. --path "/api/matches/**".`, 2)
        }
    }
    const Name = pascal(name)
    const roomVar = `${camel(name)}Room`
    const moduleFile = `${ROOMS_DIR}/${Name}Room.ts`
    const bytes = stubFrameBytes(name, players)
    const rooms = freeRooms(hz, bytes, players)
    if (!channel && rooms < 1) {
        throw new ScaffoldError(
            `${players} players at ${hz} Hz do not fit free development's live budgets (${bytes} B frames); use fewer players or a lower --hz.`,
            2,
        )
    }

    project.create(
        moduleFile,
        channel
            ? renderTemplate("channel.ts.template", { name, camel: camel(name), players: String(players) })
            : renderTemplate("room.ts.template", {
                  name,
                  Pascal: Name,
                  camel: camel(name),
                  hz: String(hz),
                  players: String(players),
                  seconds: String(seconds),
                  rooms: String(rooms),
                  snapshotBytes: String(bytes),
                  pathLine: path === undefined ? "" : `\n    path: "${path}",`,
                  pathNote:
                      path === undefined
                          ? ""
                          : `\n * Your REST routes under ${path} (state, shoot, GET a match) run where the\n * room does: use room.get({{camel}}, id) and room.send({{camel}}, id, userId, input)\n * there (import { room } from "../Live/LiveRoomRoutes.js").\n *`.replace(
                                /\{\{camel\}\}/g,
                                roomVar,
                            ),
              }),
    )

    // Registration: the app's list in Services/Live/LiveRooms.ts.
    const registry = project.readRequired(REGISTRY, "the room cannot be registered (a kernel refresh brings it)")
    // Its own import check: the file's doc comment shows an import line too.
    const spec = `../Rooms/${Name}Room.js`
    const imported = new RegExp(`^import \\{[^}]*\\b${roomVar}\\b[^}]*\\} from "${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "m")
    let nextRegistry = imported.test(registry)
        ? registry
        : registry.replace(/^(import [^\n]*\n)(?!import )/m, `$1import { ${roomVar} } from "${spec}"\n`)
    const list = /^export const liveRooms: AnyLiveRoom\[\] = \[([^\]]*)\]/m.exec(nextRegistry)
    if (list === null) {
        throw new ScaffoldError(`Could not find \`export const liveRooms: AnyLiveRoom[] = [...]\` in ${REGISTRY}; add ${roomVar} by hand.`)
    }
    const entries = list[1].split(",").map((entry) => entry.trim()).filter(Boolean)
    if (!entries.includes(roomVar)) {
        const line = `export const liveRooms: AnyLiveRoom[] = [${[...entries, roomVar].join(", ")}]`
        nextRegistry = nextRegistry.slice(0, list.index) + line + nextRegistry.slice(list.index + list[0].length)
    }
    project.update(REGISTRY, nextRegistry)

    ensureCapability(project, "LIVE", "rooms push their snapshots through the live relay")
    if (channel) {
        return {
            summary: { room: name, channel: true, module: moduleFile },
            next: ["npm run check", "spaceboy push"],
            usage:
                `Publish on change from any endpoint: await room.publish(${roomVar}, id, data) (import { room } from "../Live/LiveRoomRoutes.js"). ` +
                `Clients: live.room("${name}", id).subscribe(...) (web), live.room("${name}", id).snapshots() (iOS), .snapshots (Android).`,
        }
    }

    // The rooms export and its Express app: once, then only the timeout grows.
    const timeout = Math.min(3600, Math.max(60, seconds + 60))
    const index = project.readRequired(PATHS.functionsIndex, "the rooms function cannot be exported")
    const declared = new RegExp(`^export const ${ROOMS_EXPORT} = lazyOnRequest\\(\\{([^}]*)\\}`, "m").exec(index)
    if (declared === null) {
        const block =
            `// Live rooms (spaceboy api live-game): ONE instance on every tier (the matches live\n` +
            `// in its memory, under a lease) and the longest room's length plus 60 s.\n` +
            `export const ${ROOMS_EXPORT} = lazyOnRequest({ cors: true, maxInstances: 1, timeoutSeconds: ${timeout} }, () =>\n` +
            `    import("./CloudFunctions/Rooms.js").then((module) => module.buildRoomsExpressApp()),\n` +
            `)\n`
        const statements = [...index.matchAll(/^export const \w+ = lazyOnRequest\(/gm)]
        if (statements.length === 0) {
            throw new ScaffoldError(`${PATHS.functionsIndex} has no lazyOnRequest exports to follow; add ${ROOMS_EXPORT} by hand.`)
        }
        const last = statements[statements.length - 1]
        const end = index.indexOf("\n)\n", last.index)
        const at = end + "\n)\n".length
        project.update(PATHS.functionsIndex, index.slice(0, at) + "\n" + block + index.slice(at))
    } else {
        const current = Number(/timeoutSeconds:\s*(\d+)/.exec(declared[1])?.[1] ?? 0)
        if (current < timeout) {
            const options = declared[1].includes("timeoutSeconds")
                ? declared[1].replace(/timeoutSeconds:\s*\d+/, `timeoutSeconds: ${timeout}`)
                : `${declared[1].trimEnd()}, timeoutSeconds: ${timeout} `
            project.update(PATHS.functionsIndex, index.replace(declared[0], declared[0].replace(declared[1], options)))
            project.note(`Raised ${ROOMS_EXPORT}'s timeout to ${timeout} s (the longest room plus 60 s).`)
        } else {
            project.unchanged(PATHS.functionsIndex)
        }
    }

    const manifest = readDeployManifest(project)
    const apiRoute = Array.isArray(manifest?.apiRoutes)
        ? manifest.apiRoutes.find((route) => route.path === "/api/**" && route.function !== ROOMS_EXPORT)
        : undefined
    const apiBase = apiRoute?.function?.replace(/__request__api$/, "")
    const apiModule = apiBase === undefined ? undefined : pascal(apiBase)
    const apiReady = apiModule !== undefined && project.exists(`${PATHS.cloudFunctions}/${apiModule}.ts`)
    project.create(
        ROOMS_MODULE,
        renderTemplate("rooms-export.ts.template", {
            apiImport: apiReady ? `\nimport { build${apiModule}ExpressApp } from "./${apiModule}.js"` : "",
            apiMount: apiReady
                ? `\n    // Your /api routes: the ones under a room's path run here, next to the rooms.\n    app.use(build${apiModule}ExpressApp())`
                : "",
        }),
    )
    if (!apiReady) {
        project.note(
            `No /api endpoint to serve the match routes next to the rooms: after \`spaceboy add endpoint api --path "/api/**"\`, ` +
                `mount it in ${ROOMS_MODULE} (app.use(buildApiExpressApp())).`,
        )
    }

    // Site routes: the kit's /api/_rooms/** and the room's path reach the rooms export, ahead of /api/**.
    if (manifest === undefined) {
        project.note(`No ${PATHS.deployManifest} here, so the site routes to ${ROOMS_EXPORT} were not declared.`)
    } else {
        const routes = Array.isArray(manifest.apiRoutes) ? manifest.apiRoutes : []
        const wanted = [ROOM_ROUTE, ...(path === undefined ? [] : [path])]
        const missing = wanted.filter((route) => !routes.some((entry) => entry.path === route))
        for (const route of wanted) {
            const taken = routes.find((entry) => entry.path === route && entry.function !== ROOMS_EXPORT)
            if (taken !== undefined) {
                throw new ScaffoldError(`Site route ${route} already goes to ${taken.function} (${PATHS.deployManifest}); pick another --path.`)
            }
        }
        if (missing.length > 0) {
            if (routes.length + missing.length > 20) {
                throw new ScaffoldError(`${PATHS.deployManifest} would pass 20 apiRoutes, the most a site takes.`)
            }
            // First match wins: the rooms' routes go first.
            manifest.apiRoutes = [...missing.map((route) => ({ path: route, function: ROOMS_EXPORT })), ...routes]
            writeDeployManifest(project, manifest)
        } else {
            project.unchanged(PATHS.deployManifest)
        }
    }

    const testFile = `firebase/functions/test/Rooms/${Name}RoomTest.ts`
    project.create(testFile, renderTemplate("room-test.ts.template", { name, Pascal: Name, camel: camel(name) }))

    return {
        summary: {
            room: name,
            module: moduleFile,
            function: ROOMS_EXPORT,
            hz,
            players,
            seconds,
            snapshotBytes: bytes,
            freeDevelopmentRooms: rooms,
            path: path ?? null,
        },
        next: [
            `npm run test:file -- test/Rooms/${Name}RoomTest.ts   (in firebase/functions)`,
            "npm run check",
            "spaceboy push",
        ],
        usage:
            `Free development: ${rooms} rooms of ${players} at ${hz} Hz at once (${bytes} B frames). ` +
            `Write the hooks in ${moduleFile}; the kit ticks, takes inputs and pushes one snapshot a tick. Never poll. Clients:\n` +
            `  web:     const arena = live.room("${name}", matchId); useEffect(() => arena.subscribe(setSnapshot), [matchId]); arena.send({ dx, dz, shoot })\n` +
            `  iPhone:  for try await snapshot in live.room("${name}", matchId).snapshots() { self.snapshot = snapshot }   // live.room(...).send(Move(...))\n` +
            `  Android: live.room("${name}", matchId).snapshots.collect { snapshot = it }   // live.room(...).send(Move(...))` +
            (path === undefined ? "" : `\nYour routes under ${path} run on the rooms export: room.get(${roomVar}, id), room.send(${roomVar}, id, userId, input).`),
    }
}
