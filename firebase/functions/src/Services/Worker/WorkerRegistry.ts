/**
 * The background worker's task registry types (docs/worker.md). The app's
 * tasks live in WorkerTasks.ts (a seed file the app owns); this file and
 * the runner are kernel-owned.
 *
 * - A **ticker** runs every `everySeconds` (at least 1): market ticks,
 *   rollups, polling an outside API. Runs never overlap: a run that takes
 *   longer than its interval is followed by the next one at once.
 * - A **consumer** drains a queue that is a domain table: `drain()` claims a
 *   batch with `FOR UPDATE SKIP LOCKED`, handles it and returns how many
 *   items it handled. While it returns more than 0 it is called again at
 *   once; at 0 it waits `idleSeconds` (at least 1).
 *
 * Only the instance holding the worker lease runs tasks, so in steady state
 * exactly one runs each task. A rollout or a crash can still run a task
 * twice around a takeover, and a crash can cut a run short: every handler
 * must be idempotent and safe to run again.
 */
export interface WorkerTicker {
    /** Unique among the tasks: lowercase letters, digits and dashes. */
    name: string
    /** Seconds between the starts of two runs (a whole number, at least 1). */
    everySeconds: number
    run: () => Promise<void>
}

export interface WorkerConsumer {
    /** Unique among the tasks: lowercase letters, digits and dashes. */
    name: string
    /** Seconds to wait after a drain that handled nothing (a whole number, at least 1). */
    idleSeconds: number
    /** Claims and handles one batch; returns how many items it handled. */
    drain: () => Promise<number>
}

export interface WorkerTaskRegistry {
    tickers: WorkerTicker[]
    consumers: WorkerConsumer[]
}

const TASK_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const MAX_INTERVAL_SECONDS = 24 * 60 * 60

/** Throws on a registry the runner cannot run, naming the task and the problem. */
export function validateWorkerTasks(registry: WorkerTaskRegistry): void {
    const seen = new Set<string>()
    const check = (name: string, seconds: number, field: string): void => {
        if (!TASK_NAME.test(name)) {
            throw new Error(
                `Worker task "${name}": names are lowercase letters, digits and dashes (at most 63).`,
            )
        }
        if (seen.has(name)) {
            throw new Error(`Worker task "${name}" is registered twice; task names are unique.`)
        }
        seen.add(name)
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_INTERVAL_SECONDS) {
            throw new Error(
                `Worker task "${name}": ${field} must be a whole number of seconds from 1 to ${MAX_INTERVAL_SECONDS}.`,
            )
        }
    }
    for (const ticker of registry.tickers) {
        check(ticker.name, ticker.everySeconds, "everySeconds")
    }
    for (const consumer of registry.consumers) {
        check(consumer.name, consumer.idleSeconds, "idleSeconds")
    }
}
