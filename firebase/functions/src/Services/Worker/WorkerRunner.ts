import { hostname } from "node:os"
import { randomBytes } from "node:crypto"
import { sql } from "drizzle-orm"
import { validateWorkerTasks, type WorkerTaskRegistry } from "./WorkerRegistry.js"
import { workerDb } from "./WorkerLeaseTable.js"

/** The lease every instance of an environment's worker competes for. */
export const WORKER_LEASE_NAME = "worker"
/** A holder renews this often. */
export const WORKER_LEASE_RENEW_MS = 5_000
/** A lease not renewed for this long may be taken by another instance. */
export const WORKER_LEASE_TTL_MS = 20_000
/**
 * The most one lease statement may take (statement_timeout): well under a
 * renewal period, so a stuck query never holds a beat past the point where
 * the lease could have expired unnoticed.
 */
export const WORKER_LEASE_STATEMENT_TIMEOUT_MS = 3_000
/** The runner looks for due tasks this often. */
export const WORKER_BEAT_MS = 250
/** /health answers 503 when the loop has not beaten for this long (the platform's liveness probe then restarts the instance). */
export const WORKER_STALL_MS = 15_000

interface TaskState {
    name: string
    kind: "ticker" | "consumer"
    intervalMs: number
    run: () => Promise<number | void>
    nextRunAt: number
    running: Promise<void> | undefined
    runs: number
    failures: number
    lastStartedAt: number | undefined
    lastFinishedAt: number | undefined
    lastError: string | undefined
}

export interface WorkerTaskHealth {
    name: string
    kind: "ticker" | "consumer"
    running: boolean
    runs: number
    failures: number
    lastStartedAt: string | null
    lastFinishedAt: string | null
    lastError: string | null
}

export interface WorkerHealth {
    /** This instance holds the lease and runs the tasks (false: standing by). */
    leader: boolean
    holder: string
    /** The loop beat recently (false: stalled; /health answers 503). */
    healthy: boolean
    lastBeatAt: string | null
    lastLeaseError: string | null
    tasks: WorkerTaskHealth[]
}

export interface WorkerRunnerOptions {
    tasks: WorkerTaskRegistry
    /** Who this instance is in the lease (default: revision, host, pid and a random suffix). */
    holder?: string
    /** The clock (tests pass their own). */
    now?: () => number
    leaseName?: string
    leaseTtlMs?: number
    renewMs?: number
    log?: Pick<Console, "info" | "warn" | "error">
}

/**
 * The background worker's loop (docs/worker.md): holds the worker lease
 * (a worker_lease row renewed every 5 s, expiring 20 s after the last
 * renewal) and, while it holds it, runs the registered tickers and
 * consumers when they are due. Never throws out of a beat: a failing task
 * is recorded and retried at its next due time; a database error keeps the
 * lease only until it would have expired.
 *
 * Two instances (a rollout, a restart) compete for the same lease, so one
 * runs the tasks and the other waits; the new one takes over when the old
 * one releases the lease on SIGTERM (stop) or when it expires. `beat()` is
 * the whole step, so tests drive it without timers.
 */
export class WorkerRunner {
    readonly holder: string
    private readonly now: () => number
    private readonly leaseName: string
    private readonly leaseTtlMs: number
    private readonly renewMs: number
    private readonly log: Pick<Console, "info" | "warn" | "error">
    private readonly tasks: TaskState[]
    private leader = false
    private leaseValidUntil = 0
    private lastLeaseAttemptAt: number | undefined
    private lastLeaseError: string | undefined
    private lastBeatAt: number | undefined
    private stopped = false
    private beating: Promise<void> | undefined
    private timer: NodeJS.Timeout | undefined

    constructor(options: WorkerRunnerOptions) {
        validateWorkerTasks(options.tasks)
        this.holder =
            options.holder ??
            `${process.env.K_REVISION ?? "local"}/${hostname()}/${process.pid}/${randomBytes(4).toString("hex")}`
        this.now = options.now ?? Date.now
        this.leaseName = options.leaseName ?? WORKER_LEASE_NAME
        this.leaseTtlMs = options.leaseTtlMs ?? WORKER_LEASE_TTL_MS
        this.renewMs = options.renewMs ?? WORKER_LEASE_RENEW_MS
        this.log = options.log ?? console
        this.tasks = [
            ...options.tasks.tickers.map((ticker): TaskState => ({
                name: ticker.name,
                kind: "ticker",
                intervalMs: ticker.everySeconds * 1000,
                run: ticker.run,
                ...freshState(),
            })),
            ...options.tasks.consumers.map((consumer): TaskState => ({
                name: consumer.name,
                kind: "consumer",
                intervalMs: consumer.idleSeconds * 1000,
                run: consumer.drain,
                ...freshState(),
            })),
        ]
    }

    /** Starts beating every WORKER_BEAT_MS (deployed boot and the emulator). */
    start(): void {
        if (this.timer !== undefined || this.stopped) {
            return
        }
        this.log.info(`Worker: started as ${this.holder} with ${this.tasks.length} task(s).`)
        this.timer = setInterval(() => {
            // One beat at a time: a slow lease query never piles up beats.
            if (this.beating === undefined) {
                this.beating = this.beat().finally(() => {
                    this.beating = undefined
                })
            }
        }, WORKER_BEAT_MS)
    }

    /** One step: keep (or try to take) the lease when due, then start every due task while holding it. */
    async beat(): Promise<void> {
        if (this.stopped) {
            return
        }
        const now = this.now()
        this.lastBeatAt = now
        const leaseDue =
            this.lastLeaseAttemptAt === undefined || now - this.lastLeaseAttemptAt >= this.renewMs
        if (leaseDue) {
            this.lastLeaseAttemptAt = now
            await this.renewLease(now)
        }
        // The renewal awaited the database: judge the lease and due tasks by
        // the clock now, not by when the beat started (a slow statement must
        // not let a lease that ran out meanwhile start tasks).
        const after = this.now()
        if (this.leader && after >= this.leaseValidUntil) {
            // Not renewed in time (the database is unreachable): another
            // instance may hold it by now, so stop starting tasks.
            this.leader = false
            this.log.warn(
                "Worker: the lease could not be renewed in time; tasks paused until it is held again.",
            )
        }
        if (!this.leader || this.stopped) {
            return
        }
        for (const task of this.tasks) {
            if (task.running === undefined && after >= task.nextRunAt) {
                this.startTask(task, after)
            }
        }
    }

    /**
     * Stops starting tasks, waits up to `graceMs` for running ones, then
     * releases the lease so the next instance takes over at once (Cloud Run
     * sends SIGTERM 10 s before it stops an instance).
     */
    async stop(graceMs = 8_000): Promise<void> {
        if (this.stopped) {
            return
        }
        this.stopped = true
        if (this.timer !== undefined) {
            clearInterval(this.timer)
            this.timer = undefined
        }
        const running = this.tasks.flatMap((task) => (task.running ? [task.running] : []))
        await Promise.race([
            Promise.allSettled(running),
            new Promise((resolve) => setTimeout(resolve, graceMs).unref()),
        ])
        if (this.leader) {
            this.leader = false
            try {
                await workerDb.execute(
                    sql`DELETE FROM worker_lease WHERE name = ${this.leaseName} AND holder = ${this.holder}`,
                )
                this.log.info(`Worker: released the lease (${this.holder}).`)
            } catch (error) {
                this.log.warn(
                    `Worker: the lease could not be released; it expires by itself. ${errorText(error)}`,
                )
            }
        }
    }

    /** Whether this instance runs the tasks now. */
    isLeader(): boolean {
        return this.leader
    }

    health(): WorkerHealth {
        const iso = (value: number | undefined): string | null =>
            value === undefined ? null : new Date(value).toISOString()
        return {
            leader: this.leader,
            holder: this.holder,
            healthy:
                this.stopped ||
                (this.lastBeatAt !== undefined && this.now() - this.lastBeatAt < WORKER_STALL_MS),
            lastBeatAt: iso(this.lastBeatAt),
            lastLeaseError: this.lastLeaseError ?? null,
            tasks: this.tasks.map((task) => ({
                name: task.name,
                kind: task.kind,
                running: task.running !== undefined,
                runs: task.runs,
                failures: task.failures,
                lastStartedAt: iso(task.lastStartedAt),
                lastFinishedAt: iso(task.lastFinishedAt),
                lastError: task.lastError ?? null,
            })),
        }
    }

    /** The running tasks' promises (tests await them). */
    async settled(): Promise<void> {
        await Promise.allSettled(this.tasks.flatMap((task) => (task.running ? [task.running] : [])))
    }

    /**
     * Takes or renews the lease. Its times are the database's (now()), never
     * this instance's clock, so instances whose clocks disagree still agree
     * on when a lease expires; the statement is bounded by
     * WORKER_LEASE_STATEMENT_TIMEOUT_MS. `now` (this instance's clock when
     * the attempt started) only bounds how long this instance trusts the
     * lease it holds: from before the statement, so never longer than the
     * database's own expiry.
     */
    private async renewLease(now: number): Promise<void> {
        const ttl = `${Math.max(1, Math.round(this.leaseTtlMs))} milliseconds`
        try {
            // Taken when free, expired, or already ours; never from a live holder.
            const rows = await workerDb.transaction(async (tx) => {
                await tx.execute(
                    sql.raw(`SET LOCAL statement_timeout = ${WORKER_LEASE_STATEMENT_TIMEOUT_MS}`),
                )
                const result = await tx.execute(sql`
                    INSERT INTO worker_lease (name, holder, acquired_at, renewed_at, expires_at)
                    VALUES (${this.leaseName}, ${this.holder}, now(), now(), now() + ${ttl}::interval)
                    ON CONFLICT (name) DO UPDATE SET
                        holder = EXCLUDED.holder,
                        acquired_at = CASE WHEN worker_lease.holder = EXCLUDED.holder THEN worker_lease.acquired_at ELSE EXCLUDED.acquired_at END,
                        renewed_at = EXCLUDED.renewed_at,
                        expires_at = EXCLUDED.expires_at
                    WHERE worker_lease.holder = EXCLUDED.holder OR worker_lease.expires_at <= now()
                    RETURNING holder`)
                return result.rows
            })
            const held = rows.length > 0
            if (held && !this.leader) {
                this.log.info(`Worker: took the lease (${this.holder}).`)
            } else if (!held && this.leader) {
                this.log.warn(`Worker: another instance holds the lease now; tasks paused on ${this.holder}.`)
            }
            this.leader = held
            this.leaseValidUntil = held ? now + this.leaseTtlMs - this.renewMs : 0
            this.lastLeaseError = undefined
        } catch (error) {
            this.lastLeaseError = errorText(error)
            this.log.warn(`Worker: the lease could not be renewed. ${this.lastLeaseError}`)
        }
    }

    private startTask(task: TaskState, now: number): void {
        task.lastStartedAt = now
        task.running = (async () => {
            let handled = 0
            try {
                const result = await task.run()
                handled = typeof result === "number" ? result : 0
                task.runs += 1
                task.lastError = undefined
            } catch (error) {
                task.failures += 1
                task.lastError = errorText(error)
                this.log.error(`Worker: task ${task.name} failed. ${task.lastError}`)
            } finally {
                const finished = this.now()
                task.lastFinishedAt = finished
                // A ticker keeps its cadence from the start of the run; a
                // consumer that handled something drains again at once.
                task.nextRunAt =
                    task.kind === "ticker"
                        ? now + task.intervalMs
                        : handled > 0
                          ? finished
                          : finished + task.intervalMs
                task.running = undefined
            }
        })()
    }
}

function freshState(): Pick<
    TaskState,
    "nextRunAt" | "running" | "runs" | "failures" | "lastStartedAt" | "lastFinishedAt" | "lastError"
> {
    return {
        nextRunAt: 0,
        running: undefined,
        runs: 0,
        failures: 0,
        lastStartedAt: undefined,
        lastFinishedAt: undefined,
        lastError: undefined,
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
