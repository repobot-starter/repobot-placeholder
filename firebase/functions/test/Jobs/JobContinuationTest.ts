import { readFileSync } from "node:fs"
import { expect } from "chai"
import { and, eq } from "drizzle-orm"
import { jobRunsTable } from "../../src/Data/Jobs/JobRun.js"
import { jobsDb } from "../../src/Data/JobsDatabase.js"
import {
    ContinuableJob,
    ContinuableStepContext,
    JOBS_FUNCTION_TIMEOUT_SECONDS,
} from "../../src/Services/Jobs/ContinuableJob.js"
import { continuableJobs } from "../../src/Services/Jobs/ContinuableJobs.js"
import { setJobsKickerForTests } from "../../src/Services/Jobs/JobsKick.js"
import { sql } from "drizzle-orm"
import {
    CONTINUATION_SCHEMA_MISSING,
    JobLeaseLostError,
    jobsService,
} from "../../src/Services/Jobs/JobsService.js"
import { executeGqlAt } from "../Utils/Gql/GqlUtils.js"

const JOB = "continuation-test-job"
const LEASE_SECONDS = 60
const secondsFromNow = (seconds: number): Date => new Date(Date.now() + seconds * 1000)

/** Registers a continuable job for one block, restoring the registry after. */
async function withContinuableJob(
    run: ContinuableJob["run"],
    block: () => Promise<void>,
    limits: Partial<ContinuableJob> = {},
): Promise<void> {
    continuableJobs.unshift({
        name: JOB,
        description: "Test-only.",
        run,
        leaseSeconds: LEASE_SECONDS,
        ...limits,
    })
    try {
        await block()
    } finally {
        continuableJobs.shift()
    }
}

async function runRow(key: string) {
    const [row] = await jobsDb
        .select()
        .from(jobRunsTable)
        .where(and(eq(jobRunsTable.jobName, JOB), eq(jobRunsTable.runKey, key)))
    return row
}

/** Ticks and returns only this test job's outcomes. */
async function tickJob(now: Date) {
    return (await jobsService.tick(now)).filter((outcome) => outcome.jobName === JOB)
}

describe("Job continuations", function () {
    let kicks = 0
    beforeEach(function () {
        kicks = 0
        setJobsKickerForTests(() => kicks++)
    })
    afterEach(function () {
        setJobsKickerForTests(undefined)
    })

    it("runs steps from checkpoint to checkpoint until done, and start is idempotent on the key", async function () {
        const seen: unknown[] = []
        await withContinuableJob(
            async ({ state }) => {
                seen.push(state)
                const { page } = state as { page: number }
                return page < 3 ? { continue: { checkpoint: { page: page + 1 } } } : { done: true }
            },
            async () => {
                const first = await jobsService.start(JOB, { key: "reel-1", state: { page: 1 } })
                expect(first.created).to.equal(true)
                expect(first.run.status).to.equal("QUEUED")
                expect(kicks).to.equal(1)
                const again = await jobsService.start(JOB, { key: "reel-1", state: { page: 99 } })
                expect(again.created).to.equal(false)
                expect(again.run.id).to.equal(first.run.id)
                expect(kicks).to.equal(1)

                expect((await tickJob(secondsFromNow(1)))[0].outcome).to.equal("CONTINUED")
                expect((await tickJob(secondsFromNow(2)))[0].outcome).to.equal("CONTINUED")
                expect((await tickJob(secondsFromNow(3)))[0]).to.include({
                    outcome: "SUCCEEDED",
                    runKey: "reel-1",
                })
                expect(await tickJob(secondsFromNow(4))).to.have.length(0)

                expect(seen).to.deep.equal([{ page: 1 }, { page: 2 }, { page: 3 }])
                const row = await runRow("reel-1")
                expect(row).to.include({ status: "SUCCEEDED", attempt: 3, leaseUntil: null })
                expect(row.finishedAt).to.not.equal(null)
                // A continuation due now asks for the next tick at once.
                expect(kicks).to.equal(3)
            },
        )
    })

    it("waits afterSeconds before the next step", async function () {
        await withContinuableJob(
            async ({ attempt }) =>
                attempt === 1 ? { continue: { checkpoint: 1, afterSeconds: 120 } } : { done: true },
            async () => {
                await jobsService.start(JOB, { key: "later" })
                expect((await tickJob(secondsFromNow(1)))[0].outcome).to.equal("CONTINUED")
                expect(await tickJob(secondsFromNow(60))).to.have.length(0)
                expect((await tickJob(secondsFromNow(125)))[0].outcome).to.equal("SUCCEEDED")
            },
        )
    })

    it("resumes from the last checkpoint after a crash; the expired lease lets another worker take over; no double run", async function () {
        const calls: Array<{ attempt: number; state: unknown }> = []
        let release: () => void = () => {}
        const hung = new Promise<void>((resolve) => (release = resolve))
        let reachedHang: () => void = () => {}
        const atHang = new Promise<void>((resolve) => (reachedHang = resolve))

        await withContinuableJob(
            async ({ attempt, state, checkpoint }: ContinuableStepContext) => {
                calls.push({ attempt, state })
                if (attempt === 1) {
                    await checkpoint({ frames: 40 })
                    // The worker "crashes": it never returns within its lease.
                    reachedHang()
                    await hung
                    return { done: true }
                }
                return { done: true }
            },
            async () => {
                await jobsService.start(JOB, { key: "render-7", state: { frames: 0 } })
                const t0 = secondsFromNow(1)
                const firstWorker = tickJob(t0)
                await atHang

                // While the lease is live, another tick claims nothing.
                expect(await tickJob(new Date(t0.getTime() + 10_000))).to.have.length(0)
                expect(calls).to.have.length(1)

                // After the lease expires, the next tick takes over from the checkpoint.
                const takeover = await tickJob(new Date(t0.getTime() + (LEASE_SECONDS + 1) * 1000))
                expect(takeover[0].outcome).to.equal("SUCCEEDED")
                expect(calls[1]).to.deep.equal({ attempt: 2, state: { frames: 40 } })

                // The first worker wakes up: its result is fenced out.
                release()
                expect((await firstWorker)[0].outcome).to.equal("LEASE_LOST")
                const row = await runRow("render-7")
                expect(row).to.include({ status: "SUCCEEDED", attempt: 2 })
                expect(calls).to.have.length(2)
            },
        )
    })

    it("refuses a checkpoint from a worker whose lease was taken over", async function () {
        let staleCheckpoint: ((state: unknown) => Promise<void>) | undefined
        await withContinuableJob(
            async ({ attempt, checkpoint }) => {
                if (attempt === 1) {
                    staleCheckpoint = checkpoint
                    throw new JobLeaseLostError(JOB, "stale")
                }
                return { done: true }
            },
            async () => {
                await jobsService.start(JOB, { key: "stale" })
                const t0 = secondsFromNow(1)
                expect((await tickJob(t0))[0].outcome).to.equal("LEASE_LOST")
                // The row stays RUNNING until its lease expires, then step 2 runs.
                expect((await runRow("stale")).status).to.equal("RUNNING")
                expect(
                    (await tickJob(new Date(t0.getTime() + (LEASE_SECONDS + 1) * 1000)))[0].outcome,
                ).to.equal("SUCCEEDED")
                await expect(staleCheckpoint!({ late: true })).to.be.rejectedWith(JobLeaseLostError)
                expect((await runRow("stale")).state).to.equal(null)
            },
        )
    })

    it("stops a runaway run at maxSteps, keeping its last checkpoint", async function () {
        let calls = 0
        await withContinuableJob(
            async ({ attempt }) => {
                calls++
                return { continue: { checkpoint: { step: attempt } } }
            },
            async () => {
                await jobsService.start(JOB, { key: "loop" })
                const outcomes: string[] = []
                for (let tick = 1; tick <= 5; tick++) {
                    outcomes.push(...(await tickJob(secondsFromNow(tick))).map((outcome) => outcome.outcome))
                }
                expect(outcomes).to.deep.equal(["CONTINUED", "CONTINUED", "CONTINUED", "FAILED"])
                expect(calls).to.equal(3)
                const row = await runRow("loop")
                expect(row.status).to.equal("FAILED")
                expect(row.error).to.contain("maxSteps")
                expect(row.state).to.deep.equal({ step: 3 })
            },
            { maxSteps: 3 },
        )
    })

    it("records a thrown step FAILED", async function () {
        await withContinuableJob(
            async () => {
                throw new Error("ffmpeg exited 1")
            },
            async () => {
                await jobsService.start(JOB, { key: "bad" })
                expect((await tickJob(secondsFromNow(1)))[0]).to.include({
                    outcome: "FAILED",
                    error: "ffmpeg exited 1",
                })
                expect((await runRow("bad")).status).to.equal("FAILED")
            },
        )
    })

    it("runs at most `concurrency` steps of a job at once", async function () {
        await withContinuableJob(
            async () => ({ done: true }),
            async () => {
                for (const key of ["a", "b", "c"]) {
                    await jobsService.start(JOB, { key })
                }
                expect(await tickJob(secondsFromNow(1))).to.have.length(2)
                expect(await tickJob(secondsFromNow(2))).to.have.length(1)
            },
            { concurrency: 2 },
        )
    })

    it("refuses unknown jobs and bad keys", async function () {
        await expect(jobsService.start("no-such-job", { key: "x" })).to.be.rejectedWith("No continuable job")
        await withContinuableJob(
            async () => ({ done: true }),
            async () => {
                await expect(jobsService.start(JOB, { key: " " })).to.be.rejectedWith("key must be")
            },
        )
    })

    it("shows continuable runs in jobRuns, and listRuns filters by key", async function () {
        await withContinuableJob(
            async () => ({ continue: { checkpoint: 1 } }),
            async () => {
                await jobsService.start(JOB, { key: "photos-2026" })
                await jobsService.start(JOB, { key: "photos-2027" })
                const runs = await executeGqlAt<Array<Record<string, unknown>>>(
                    this.apolloServer,
                    `query R { jobRuns(jobName: "${JOB}") { status runKey attempt leaseUntil } }`,
                    {},
                    "jobRuns",
                )
                expect(runs.map((run) => run.runKey).sort()).to.deep.equal(["photos-2026", "photos-2027"])
                expect(runs[0]).to.include({ status: "QUEUED", attempt: 0, leaseUntil: null })
                const one = await jobsService.listRuns({ jobName: JOB, runKey: "photos-2026" })
                expect(one.map((run) => run.runKey)).to.deep.equal(["photos-2026"])
            },
        )
    })

    it("leases default to the jobs function timeout declared in src/index.ts", function () {
        const entry = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8")
        expect(entry).to.contain(`{ cors: true, timeoutSeconds: ${JOBS_FUNCTION_TIMEOUT_SECONDS} }`)
    })

    // A project that took this kernel by refresh only: the v18 migration is
    // not in the migrations manifest, so its job_runs keeps the pre-v18 shape.
    describe("before the v18 upgrade (refresh only)", function () {
        beforeEach(async function () {
            // Rolled back with the test's transaction.
            await jobsDb.execute(sql`
                DROP INDEX job_runs_cron_claim_unique;
                DROP INDEX job_runs_continuation_due_idx;
                ALTER TABLE job_runs DROP CONSTRAINT job_runs_job_name_run_key_unique;
                ALTER TABLE job_runs DROP COLUMN run_key, DROP COLUMN state,
                    DROP COLUMN lease_until, DROP COLUMN attempt;
                ALTER TABLE job_runs ADD CONSTRAINT job_runs_job_name_scheduled_for_unique
                    UNIQUE (job_name, scheduled_for);
                ALTER TABLE job_runs DROP CONSTRAINT job_runs_status_check;
                ALTER TABLE job_runs ADD CONSTRAINT job_runs_status_check
                    CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED'));
            `)
            jobsService.resetContinuationSchemaForTests()
        })
        afterEach(function () {
            jobsService.resetContinuationSchemaForTests()
        })

        it("runs scheduled jobs and lists runs as before, and refuses a keyed start with the upgrade command", async function () {
            await withContinuableJob(
                async () => ({ done: true }),
                async () => {
                    expect(await jobsService.hasContinuationSchema()).to.equal(false)
                    const now = new Date("2026-07-31T12:27:00Z")
                    const purge = (await jobsService.tick(now)).find(
                        (outcome) => outcome.jobName === "purge-expired-auth-email-codes",
                    )
                    expect(purge?.outcome).to.equal("SUCCEEDED")
                    expect(
                        (await jobsService.tick(now)).find(
                            (outcome) => outcome.jobName === "purge-expired-auth-email-codes",
                        )?.outcome,
                    ).to.equal("ALREADY_CLAIMED")

                    const runs = await executeGqlAt<Array<Record<string, unknown>>>(
                        this.apolloServer,
                        `query R { jobRuns(jobName: "purge-expired-auth-email-codes") { status runKey attempt } }`,
                        {},
                        "jobRuns",
                    )
                    expect(runs).to.deep.equal([{ status: "SUCCEEDED", runKey: null, attempt: 0 }])

                    await expect(jobsService.start(JOB, { key: "reel-1" })).to.be.rejectedWith(
                        CONTINUATION_SCHEMA_MISSING,
                    )
                    expect(CONTINUATION_SCHEMA_MISSING).to.contain("spaceboy kernel upgrade")
                    expect(await jobsService.listRuns({ runKey: "reel-1" })).to.deep.equal([])
                },
            )
        })
    })
})
