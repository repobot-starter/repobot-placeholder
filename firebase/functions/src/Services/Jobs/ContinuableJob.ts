/**
 * Continuable jobs (docs/jobs.md, "Continuable jobs"): long work that
 * outlives one function timeout, run as a series of steps under a lease.
 * Apps register theirs in ContinuableJobs.ts (their file); this module is
 * the kernel's contract for them.
 */

/**
 * The jobs function's timeout (src/index.ts, jobs__request__api): the
 * longest a tick, and so one step, can run. A step's lease defaults to it,
 * so a lease only expires once the step's instance can no longer be running.
 */
export const JOBS_FUNCTION_TIMEOUT_SECONDS = 540

/** What one step of a continuable job sees. */
export interface ContinuableStepContext {
    /** The run's continuation key (jobsService.start's `key`). */
    key: string
    /** The latest checkpoint: the start state on the first step. */
    state: unknown
    /** This step's number, 1 on the first step (lease takeovers count too). */
    attempt: number
    /** Return (done or continue) before this; the lease ends shortly after. */
    deadline: Date
    /**
     * Saves progress mid-step, so a crash resumes from here. Throws
     * JobLeaseLostError when another worker has taken the run over: stop.
     */
    checkpoint: (state: unknown) => Promise<void>
}

/** Finish the run, or save a checkpoint and run the next step in a fresh invocation. */
export type ContinuableStepResult =
    { done: true } | { continue: { checkpoint: unknown; afterSeconds?: number } }

/**
 * Started on demand with jobsService.start(name, { key, state }) and run by
 * the tick as a series of steps, each under a lease, until a step returns
 * `{ done: true }`.
 */
export interface ContinuableJob {
    /** Unique among jobs; also the job_runs ledger key. */
    name: string
    description: string
    run: (context: ContinuableStepContext) => Promise<ContinuableStepResult>
    /** Steps after which the run is stopped FAILED (runaway guard). Default 100. */
    maxSteps?: number
    /** A step's lease; at most (and by default) the jobs function timeout. */
    leaseSeconds?: number
    /** Steps of this job running at once. Default 1. */
    concurrency?: number
}

/** Throws with the exact problem when a continuable job's name or limits are invalid. */
export function assertValidContinuableJob(job: ContinuableJob): void {
    if (job.name.trim() === "") {
        throw new Error("A continuable job has an empty name.")
    }
    const limits: Array<[string, number | undefined, number]> = [
        ["maxSteps", job.maxSteps, 100_000],
        ["leaseSeconds", job.leaseSeconds, JOBS_FUNCTION_TIMEOUT_SECONDS],
        ["concurrency", job.concurrency, 100],
    ]
    for (const [field, value, max] of limits) {
        if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= max)) {
            throw new Error(`Continuable job "${job.name}": ${field} must be an integer from 1 to ${max}.`)
        }
    }
}
