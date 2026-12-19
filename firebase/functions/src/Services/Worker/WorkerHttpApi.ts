import express from "express"
import { isEmulator, isTest } from "../../Utils/Environment.js"
import { WorkerRunner } from "./WorkerRunner.js"
import { workerTasks } from "./WorkerTasks.js"

/**
 * The background worker's function, `worker__request__api` (docs/worker.md).
 *
 * The loop starts when this module loads, which on a deployed instance is
 * its boot (the deploy entry loads the one handler an instance serves), and
 * only when the platform has put the worker in its always-on shape:
 * WORKER_MODE=always-on in the container, one instance, CPU always on. That
 * happens only while the project declares WORKER in repobot.deploy.json and
 * the add-on is on (`spaceboy environments worker production --on`).
 * Without it the function only answers /health ("off") and runs nothing.
 * In the emulator the loop runs unless WORKER_MODE=off; in tests, never.
 *
 * GET /health: 200 with the loop's state, or 503 when the loop has stalled
 * (the platform's liveness probe then restarts the instance). It shows task
 * names and counters, never error text (errors go to the logs).
 */
export type WorkerMode = "always-on" | "local" | "off"

export function workerMode(env: NodeJS.ProcessEnv = process.env): WorkerMode {
    const raw = (env.WORKER_MODE ?? "").trim()
    if (isTest()) {
        return "off"
    }
    if (raw === "always-on") {
        return "always-on"
    }
    return isEmulator() && raw !== "off" ? "local" : "off"
}

let runner: WorkerRunner | undefined

/** Starts the loop once, when the mode allows it; the running loop, if any. */
export function startWorkerIfEnabled(): WorkerRunner | undefined {
    if (runner !== undefined || workerMode() === "off") {
        return runner
    }
    runner = new WorkerRunner({ tasks: workerTasks })
    runner.start()
    // Cloud Run sends SIGTERM before it stops an instance (a deploy, a
    // scale-in): finish running tasks briefly and release the lease, so the
    // new instance takes over at once instead of after the lease expires.
    process.once("SIGTERM", () => {
        void runner?.stop()
    })
    return runner
}

export function buildWorkerExpressApp(): express.Express {
    const app = express()
    app.get("/health", (_request, response) => {
        const mode = workerMode()
        if (runner === undefined) {
            response.json({ mode, running: false })
            return
        }
        const health = runner.health()
        response.status(health.healthy ? 200 : 503).json({
            mode,
            running: true,
            healthy: health.healthy,
            leader: health.leader,
            lastBeatAt: health.lastBeatAt,
            tasks: health.tasks.map((task) => ({
                name: task.name,
                kind: task.kind,
                running: task.running,
                runs: task.runs,
                failures: task.failures,
                lastFinishedAt: task.lastFinishedAt,
            })),
        })
    })
    app.use((_request, response) => {
        response
            .status(404)
            .json({ error: { code: "NOT_FOUND", message: "The worker answers GET /health only." } })
    })
    return app
}

// Deployed: this module loads at boot (see above). The emulator preloads it
// (src/index.ts) before its env files are loaded, so it decides a moment later.
if (isEmulator()) {
    setTimeout(() => startWorkerIfEnabled(), 5_000).unref()
} else {
    startWorkerIfEnabled()
}

/** Test-only: stops and forgets the loop. */
export async function stopWorkerForTests(): Promise<void> {
    await runner?.stop(0)
    runner = undefined
}
