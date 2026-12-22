import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The worker_lease table (migration 20261213T140000): which instance runs
 * the background worker's tasks, until when (docs/worker.md). Defined here
 * in the Worker service surface rather than in Data/, like
 * AuthSessionTable.ts: a project refreshed onto this kernel keeps its own
 * Data/, and the services must compile against it.
 * Data/Worker/WorkerLease.ts re-exports it for the drift check.
 */
export const workerLeaseTable = pgTable("worker_lease", {
    /** The lease name ("worker"). */
    name: text("name").primaryKey(),
    /** The instance holding it (revision, host, process, random suffix). */
    holder: text("holder").notNull(),
    /** When this holder took it. */
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
    /** Its last renewal. */
    renewedAt: timestamp("renewed_at", { withTimezone: true }).notNull(),
    /** After this, any instance may take it. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
})

export type WorkerLeaseRow = typeof workerLeaseTable.$inferSelect

/**
 * The worker's database handle: the jobs kernel's (the worker sits next to
 * it; the lease is only ever read and written with plain SQL).
 */
export { jobsDb as workerDb } from "../../Data/JobsDatabase.js"
