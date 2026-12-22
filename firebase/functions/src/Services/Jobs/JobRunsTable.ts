import { sql } from "drizzle-orm"
import { check, index, integer, jsonb, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core"
import { baseTable } from "../../Data/BaseTable.js"

export const allJobRunStatuses = ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"] as const
export type JobRunStatus = (typeof allJobRunStatuses)[number]

/**
 * Defined here in the Jobs service surface rather than in Data/, like
 * WorkerLeaseTable.ts: a project refreshed onto this kernel keeps its own
 * Data/, and the services must compile against it. Data/Jobs/JobRun.ts
 * re-exports it for the drift check.
 *
 * The scheduled-jobs run ledger (docs/jobs.md). One row per (job, due time);
 * the unique constraint IS the run-once lock: a tick claims a due time with
 * INSERT ... ON CONFLICT DO NOTHING, so of any number of concurrent ticks
 * exactly one wins the claim and runs the handler. The row then records the
 * outcome (SUCCEEDED, or FAILED with the error) for the jobRuns query.
 *
 * Continuable runs (docs/jobs.md, "Continuable jobs") are rows with a
 * runKey: idempotent on (job_name, run_key), they hold their checkpoint in
 * state and run as steps a tick claims under a lease (QUEUED -> RUNNING ->
 * QUEUED ... -> SUCCEEDED/FAILED). attempt counts the claims and is the
 * fencing token for every write a step makes.
 */
export const jobRunsTable = baseTable(
    "job_runs",
    {
        /** The registry name of the job (src/Jobs/JobsRegistry.ts). */
        jobName: text("job_name").notNull(),
        /**
         * Cron runs: the due time this run claimed (UTC, minute precision).
         * Continuable runs: when the next step is due.
         */
        scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        status: text("status", { enum: allJobRunStatuses }).notNull(),
        /** The thrown error's message when status is FAILED. */
        error: text("error"),
        /** The continuation key (continuable runs only; null for cron runs). */
        runKey: text("run_key"),
        /** The latest checkpoint of a continuable run. */
        state: jsonb("state"),
        /** While RUNNING: when the current step's lease expires and another tick may take over. */
        leaseUntil: timestamp("lease_until", { withTimezone: true }),
        /** Steps claimed so far (continuable runs); the fencing token for a step's writes. */
        attempt: integer("attempt").notNull().default(0),
    },
    (table) => [
        uniqueIndex("job_runs_cron_claim_unique")
            .on(table.jobName, table.scheduledFor)
            .where(sql`run_key IS NULL`),
        unique("job_runs_job_name_run_key_unique").on(table.jobName, table.runKey),
        index("job_runs_continuation_due_idx")
            .on(table.status, table.scheduledFor)
            .where(sql`run_key IS NOT NULL`),
        index("job_runs_job_name_idx").on(table.jobName),
        // Must match migrations/*.sql exactly for drift-check to stay green.
        check("job_runs_status_check", sql`${table.status} IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED')`),
    ],
)

export type JobRun = typeof jobRunsTable.$inferSelect
export type NewJobRun = typeof jobRunsTable.$inferInsert

/**
 * job_runs as it was before kernel v18 (continuable jobs): the columns every
 * project has. The v18 migration arrives only with `spaceboy kernel
 * upgrade` (it is left out of the migrations manifest, so a refresh never
 * delivers it), and the kernel code a refresh delivers must work without
 * it: the cron claim and the run history use this shape, and continuable
 * jobs are refused until the upgrade (JobsService.hasContinuationSchema).
 * Not re-exported from Data/: the drift check models jobRunsTable.
 */
export const cronJobRunsTable = baseTable("job_runs", {
    jobName: text("job_name").notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status", { enum: allJobRunStatuses }).notNull(),
    error: text("error"),
})
