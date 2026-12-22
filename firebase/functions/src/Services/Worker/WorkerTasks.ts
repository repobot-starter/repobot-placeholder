import type { WorkerTaskRegistry } from "./WorkerRegistry.js"

/**
 * The app's background worker tasks (docs/worker.md): tickers that run every
 * few seconds and consumers that drain queue tables. This file is yours: a
 * kernel update never changes it.
 *
 * Deployed, they run in one always-on instance, only while the project
 * declares WORKER in repobot.deploy.json and the worker add-on is on
 * (`spaceboy environments worker production --on`). In the emulator they
 * run in the functions process. Handlers must be idempotent.
 */
export const workerTasks: WorkerTaskRegistry = {
    tickers: [],
    consumers: [],
}
