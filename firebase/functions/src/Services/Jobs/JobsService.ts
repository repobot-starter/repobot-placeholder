import { and, asc, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm"
import { jobsDb } from "../../Data/JobsDatabase.js"
import { mostRecentDueTime, parseCronExpression } from "../../Jobs/CronSchedule.js"
import { ScheduledJob, scheduledJobs } from "../../Jobs/JobsRegistry.js"
import { RpcError } from "../../Utils/RpcError.js"
import {
    assertValidContinuableJob,
    ContinuableJob,
    ContinuableStepResult,
    JOBS_FUNCTION_TIMEOUT_SECONDS,
} from "./ContinuableJob.js"
import { continuableJobs } from "./ContinuableJobs.js"
import { cronJobRunsTable, JobRun, jobRunsTable } from "./JobRunsTable.js"
import { kickJobsTick } from "./JobsKick.js"

/** What one tick decided for one registered job. */
export interface JobTickOutcome {
    jobName: string
    /** Continuable runs: the run's key. */
    runKey?: string
    /** The due time this tick computed (UTC, minute precision). */
    scheduledFor: Date
    /**
     * SUCCEEDED/FAILED: this tick won the claim and ran the handler.
     * ALREADY_CLAIMED: another tick (or an earlier one) owns this due time.
     * CONTINUED: a continuable step saved its checkpoint; the run is QUEUED.
     * LEASE_LOST: the step's lease was taken over; its result was discarded.
     */
    outcome: "SUCCEEDED" | "FAILED" | "ALREADY_CLAIMED" | "CONTINUED" | "LEASE_LOST"
    error?: string
}

const DEFAULT_RUNS_LIMIT = 50
const MAX_RUNS_LIMIT = 200
const DEFAULT_MAX_STEPS = 100
const MAX_RUN_KEY_LENGTH = 200

/** What a keyed start says in a project that refreshed onto v18 without upgrading. */
export const CONTINUATION_SCHEMA_MISSING =
    "Continuable jobs need `spaceboy kernel upgrade` (kernel v18): this project's job_runs table " +
    "has no continuation columns yet (migration 20261217T130000__job_run_continuations.sql " +
    "arrives with the upgrade). Ordinary scheduled jobs are unaffected."

/** Thrown by a step's checkpoint() when another worker has taken the run over. */
export class JobLeaseLostError extends Error {
    constructor(jobName: string, runKey: string) {
        super(`The lease on ${jobName} run "${runKey}" was taken over by another worker; stop this step.`)
        this.name = "JobLeaseLostError"
    }
}

/**
 * The jobs kernel's engine (docs/jobs.md). A tick computes each registered
 * job's most recent due time from its cron expression and claims it with an
 * INSERT ... ON CONFLICT DO NOTHING on the unique (job_name, scheduled_for)
 * — the claim is the lock, so any number of concurrent ticks (overlapping
 * Cloud Scheduler hits, the local interval ticker, a manual POST /tick)
 * collapse to at most one run per due time. A handler that throws is
 * recorded FAILED with its error and never breaks the rest of the tick.
 */
class JobsService {
    /** Whether job_runs has the v18 continuation columns; detected once per process. */
    private continuationSchema: Promise<boolean> | undefined

    hasContinuationSchema(): Promise<boolean> {
        this.continuationSchema ??= jobsDb
            .execute<{ present: boolean }>(
                sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = current_schema() AND table_name = 'job_runs'
                    AND column_name = 'run_key') AS present`,
            )
            .then((result) => result.rows[0]?.present === true)
            .catch((error: unknown) => {
                this.continuationSchema = undefined
                throw error
            })
        return this.continuationSchema
    }

    /** Test-only: detect the schema again (a test that alters job_runs). */
    resetContinuationSchemaForTests(): void {
        this.continuationSchema = undefined
    }

    /**
     * Evaluates every registered job once. Cheap when nothing is due: the
     * claim insert conflicts and nothing runs, so tick cadence (60s locally,
     * 5 minutes from Cloud Scheduler) is independent of job schedules.
     */
    async tick(now = new Date()): Promise<JobTickOutcome[]> {
        const outcomes: JobTickOutcome[] = []
        for (const job of scheduledJobs) {
            outcomes.push(await this.tickJob(job, now))
        }
        if (continuableJobs.length > 0 && (await this.hasContinuationSchema())) {
            outcomes.push(...(await this.runDueSteps(now)))
        }
        return outcomes
    }

    /**
     * Starts a continuable job run (docs/jobs.md, "Continuable jobs").
     * Idempotent on (name, key): starting an existing key returns that run
     * unchanged (`created: false`), whatever its status. The first step runs
     * on a tick, which is asked for at once.
     */
    async start(
        name: string,
        request: { key: string; state?: unknown },
    ): Promise<{ run: JobRun; created: boolean }> {
        const job = continuableJobs.find((candidate) => candidate.name === name)
        if (job === undefined) {
            throw new RpcError(
                "NOT_FOUND",
                `No continuable job "${name}" in continuableJobs (src/Services/Jobs/ContinuableJobs.ts).`,
            )
        }
        const key = request.key.trim()
        if (key === "" || key.length > MAX_RUN_KEY_LENGTH) {
            throw new RpcError("INVALID_ARGUMENT", `key must be 1 to ${MAX_RUN_KEY_LENGTH} characters.`)
        }
        if (!(await this.hasContinuationSchema())) {
            throw new RpcError("FAILED_PRECONDITION", CONTINUATION_SCHEMA_MISSING)
        }
        const now = new Date()
        const [created] = await jobsDb
            .insert(jobRunsTable)
            .values({
                jobName: name,
                runKey: key,
                state: request.state ?? null,
                scheduledFor: now,
                startedAt: now,
                status: "QUEUED",
            })
            .onConflictDoNothing({ target: [jobRunsTable.jobName, jobRunsTable.runKey] })
            .returning()
        if (created !== undefined) {
            console.info(`Job ${name} run "${key}" started (QUEUED).`)
            kickJobsTick(() => this.tick())
            return { run: created, created: true }
        }
        const [existing] = await jobsDb
            .select()
            .from(jobRunsTable)
            .where(and(eq(jobRunsTable.jobName, name), eq(jobRunsTable.runKey, key)))
        if (existing === undefined) {
            throw new RpcError("INTERNAL", `Job ${name} run "${key}" conflicted but could not be read.`)
        }
        return { run: existing, created: false }
    }

    /** Run history for the jobRuns query, newest first. */
    async listRuns(request: { jobName?: string; runKey?: string; limit?: number }): Promise<JobRun[]> {
        const limit = request.limit ?? DEFAULT_RUNS_LIMIT
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUNS_LIMIT) {
            throw new RpcError(
                "INVALID_ARGUMENT",
                `limit must be an integer between 1 and ${MAX_RUNS_LIMIT}.`,
            )
        }
        if (!(await this.hasContinuationSchema())) {
            // Before the v18 upgrade: no continuable runs exist to filter by key.
            if (request.runKey) {
                return []
            }
            const rows = await jobsDb
                .select()
                .from(cronJobRunsTable)
                .where(request.jobName ? eq(cronJobRunsTable.jobName, request.jobName) : undefined)
                .orderBy(desc(cronJobRunsTable.scheduledFor))
                .limit(limit)
            return rows.map((row) => ({ ...row, runKey: null, state: null, leaseUntil: null, attempt: 0 }))
        }
        return await jobsDb
            .select()
            .from(jobRunsTable)
            .where(
                and(
                    request.jobName ? eq(jobRunsTable.jobName, request.jobName) : undefined,
                    request.runKey ? eq(jobRunsTable.runKey, request.runKey) : undefined,
                ),
            )
            .orderBy(desc(jobRunsTable.scheduledFor))
            .limit(limit)
    }

    /**
     * Claims and runs the due steps of every continuable job: QUEUED rows
     * whose time has come, and RUNNING rows whose lease expired (the worker
     * crashed or timed out; the step reruns from the last checkpoint). The
     * claim is one UPDATE over a FOR UPDATE SKIP LOCKED pick, so concurrent
     * ticks never claim the same row; it bumps attempt, which fences every
     * later write of the step to this claim.
     */
    private async runDueSteps(now: Date): Promise<JobTickOutcome[]> {
        const wallStart = Date.now()
        const clock = (): Date => new Date(now.getTime() + (Date.now() - wallStart))
        // Claim for every job first, then run all claimed steps together, so
        // each step gets the whole lease from (about) the tick's start.
        const steps: Array<Promise<JobTickOutcome>> = []
        for (const job of continuableJobs) {
            assertValidContinuableJob(job)
            if (scheduledJobs.some((scheduled) => scheduled.name === job.name)) {
                throw new Error(`Continuable job "${job.name}" has the name of a scheduled job.`)
            }
            const leaseMs = (job.leaseSeconds ?? JOBS_FUNCTION_TIMEOUT_SECONDS) * 1000
            const claimedAt = clock()
            const due = or(
                and(eq(jobRunsTable.status, "QUEUED"), lte(jobRunsTable.scheduledFor, claimedAt)),
                and(eq(jobRunsTable.status, "RUNNING"), lte(jobRunsTable.leaseUntil, claimedAt)),
            )
            const [{ running }] = await jobsDb
                .select({ running: sql<number>`count(*)::int` })
                .from(jobRunsTable)
                .where(
                    and(
                        eq(jobRunsTable.jobName, job.name),
                        eq(jobRunsTable.status, "RUNNING"),
                        sql`${jobRunsTable.leaseUntil} > ${claimedAt}`,
                    ),
                )
            const slots = (job.concurrency ?? 1) - running
            if (slots <= 0) {
                continue
            }
            const pick = jobsDb
                .select({ id: jobRunsTable.id })
                .from(jobRunsTable)
                .where(and(eq(jobRunsTable.jobName, job.name), isNotNull(jobRunsTable.runKey), due))
                .orderBy(asc(jobRunsTable.scheduledFor), asc(jobRunsTable.id))
                .limit(slots)
                .for("update", { skipLocked: true })
            const claimed = await jobsDb
                .update(jobRunsTable)
                .set({
                    status: "RUNNING",
                    attempt: sql`${jobRunsTable.attempt} + 1`,
                    leaseUntil: new Date(claimedAt.getTime() + leaseMs),
                })
                .where(inArray(jobRunsTable.id, pick))
                .returning()
            steps.push(...claimed.map((run) => this.runStep(job, run, claimedAt, leaseMs, clock)))
        }
        const outcomes = await Promise.all(steps)
        // Chain the next tick only after progress, so a tick that claimed
        // nothing (all slots busy) never re-kicks itself in a loop.
        if (outcomes.length > 0 && (await this.hasDueStep(clock()))) {
            kickJobsTick(() => this.tick())
        }
        return outcomes
    }

    private async hasDueStep(now: Date): Promise<boolean> {
        const [row] = await jobsDb
            .select({ id: jobRunsTable.id })
            .from(jobRunsTable)
            .where(
                and(
                    isNotNull(jobRunsTable.runKey),
                    inArray(
                        jobRunsTable.jobName,
                        continuableJobs.map((job) => job.name),
                    ),
                    eq(jobRunsTable.status, "QUEUED"),
                    lte(jobRunsTable.scheduledFor, now),
                ),
            )
            .limit(1)
        return row !== undefined
    }

    private async runStep(
        job: ContinuableJob,
        run: JobRun,
        claimedAt: Date,
        leaseMs: number,
        clock: () => Date,
    ): Promise<JobTickOutcome> {
        const runKey = run.runKey ?? ""
        const label = `Job ${job.name} run "${runKey}" step ${run.attempt}`
        const report = (outcome: JobTickOutcome["outcome"], error?: string): JobTickOutcome => ({
            jobName: job.name,
            runKey,
            scheduledFor: run.scheduledFor,
            outcome,
            ...(error ? { error } : {}),
        })
        // Every write of this step is fenced to this claim: once a lease
        // expires and another tick claims the row, attempt moves on and these
        // updates match nothing.
        const write = async (values: Partial<typeof jobRunsTable.$inferInsert>): Promise<boolean> => {
            const updated = await jobsDb
                .update(jobRunsTable)
                .set(values)
                .where(
                    and(
                        eq(jobRunsTable.id, run.id),
                        eq(jobRunsTable.attempt, run.attempt),
                        eq(jobRunsTable.status, "RUNNING"),
                    ),
                )
                .returning({ id: jobRunsTable.id })
            return updated.length === 1
        }
        const fail = async (message: string) => {
            console.error(`${label} FAILED: ${message}`)
            const written = await write({
                status: "FAILED",
                finishedAt: clock(),
                leaseUntil: null,
                error: message,
            })
            return report(written ? "FAILED" : "LEASE_LOST", message)
        }

        const maxSteps = job.maxSteps ?? DEFAULT_MAX_STEPS
        if (run.attempt > maxSteps) {
            return await fail(
                `Stopped after ${maxSteps} steps (maxSteps); the last checkpoint is kept in state.`,
            )
        }
        console.info(`${label} claimed.`)
        let result: ContinuableStepResult
        try {
            result = await job.run({
                key: runKey,
                state: run.state,
                attempt: run.attempt,
                deadline: new Date(claimedAt.getTime() + leaseMs - Math.min(30_000, leaseMs / 10)),
                checkpoint: async (state) => {
                    if (!(await write({ state: state ?? null }))) {
                        throw new JobLeaseLostError(job.name, runKey)
                    }
                },
            })
        } catch (error) {
            if (error instanceof JobLeaseLostError) {
                console.warn(`${label}: lease lost; another worker owns the run.`)
                return report("LEASE_LOST", error.message)
            }
            return await fail(error instanceof Error ? error.message : String(error))
        }

        if ("done" in result) {
            const written = await write({ status: "SUCCEEDED", finishedAt: clock(), leaseUntil: null })
            console.info(
                `${label} ${written ? "SUCCEEDED" : "finished after its lease was taken over; discarded"}.`,
            )
            return report(written ? "SUCCEEDED" : "LEASE_LOST")
        }
        const afterSeconds = Math.max(0, result.continue.afterSeconds ?? 0)
        const written = await write({
            status: "QUEUED",
            state: result.continue.checkpoint ?? null,
            scheduledFor: new Date(clock().getTime() + afterSeconds * 1000),
            leaseUntil: null,
        })
        console.info(
            `${label} ${written ? `continued (next step in ${afterSeconds}s)` : "lost its lease; discarded"}.`,
        )
        return report(written ? "CONTINUED" : "LEASE_LOST")
    }

    private async tickJob(job: ScheduledJob, now: Date): Promise<JobTickOutcome> {
        // Registration already validated the expression; parsing here is cheap.
        const schedule = parseCronExpression(job.schedule)
        const scheduledFor = mostRecentDueTime(schedule, now)

        // The claim: exactly one insert can win a (job_name, scheduled_for)
        // pair. Losing the conflict means the due time is already owned —
        // running, succeeded, or failed — and this tick must not touch it.
        // Inserted through the pre-v18 shape so it works with or without the
        // continuation columns; the arbiter is the partial unique index after
        // the upgrade, the original constraint before it.
        const [claimed] = await jobsDb
            .insert(cronJobRunsTable)
            .values({
                jobName: job.name,
                scheduledFor,
                startedAt: new Date(),
                status: "RUNNING",
            })
            .onConflictDoNothing({
                target: [cronJobRunsTable.jobName, cronJobRunsTable.scheduledFor],
                ...((await this.hasContinuationSchema()) ? { where: sql`run_key IS NULL` } : {}),
            })
            .returning({ id: cronJobRunsTable.id })
        if (claimed === undefined) {
            return { jobName: job.name, scheduledFor, outcome: "ALREADY_CLAIMED" }
        }

        try {
            await job.handler()
            await jobsDb
                .update(cronJobRunsTable)
                .set({ status: "SUCCEEDED", finishedAt: new Date() })
                .where(eq(cronJobRunsTable.id, claimed.id))
            return { jobName: job.name, scheduledFor, outcome: "SUCCEEDED" }
        } catch (error) {
            // A failing job never breaks the tick: record the error on the
            // run row and move on to the next job.
            const message = error instanceof Error ? error.message : String(error)
            console.error(`Scheduled job "${job.name}" failed.`, error)
            await jobsDb
                .update(cronJobRunsTable)
                .set({ status: "FAILED", finishedAt: new Date(), error: message })
                .where(eq(cronJobRunsTable.id, claimed.id))
            return { jobName: job.name, scheduledFor, outcome: "FAILED", error: message }
        }
    }
}

export const jobsService = new JobsService()
