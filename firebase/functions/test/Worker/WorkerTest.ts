import { expect } from "chai"
import { createServer } from "node:http"
import { AddressInfo } from "node:net"
import { eq, sql } from "drizzle-orm"
import {
    buildWorkerExpressApp,
    startWorkerIfEnabled,
    workerMode,
} from "../../src/Services/Worker/WorkerHttpApi.js"
import { workerDb, workerLeaseTable } from "../../src/Services/Worker/WorkerLeaseTable.js"
import { validateWorkerTasks, type WorkerTaskRegistry } from "../../src/Services/Worker/WorkerRegistry.js"
import {
    WORKER_LEASE_RENEW_MS,
    WORKER_LEASE_STATEMENT_TIMEOUT_MS,
    WORKER_LEASE_TTL_MS,
    WORKER_STALL_MS,
    WorkerRunner,
} from "../../src/Services/Worker/WorkerRunner.js"
import { workerTasks } from "../../src/Services/Worker/WorkerTasks.js"

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }

/** A clock the test moves by hand. */
function clock(start = Date.parse("2026-12-13T12:00:00Z")): {
    now: () => number
    advance: (ms: number) => void
} {
    let current = start
    return { now: () => current, advance: (ms) => (current += ms) }
}

function counting(): { registry: WorkerTaskRegistry; runs: () => number } {
    let runs = 0
    return {
        registry: {
            tickers: [{ name: "tick", everySeconds: 1, run: async () => void (runs += 1) }],
            consumers: [],
        },
        runs: () => runs,
    }
}

/** Ends the lease by the database's clock, as if its holder had stopped renewing it 20 s ago. */
async function expireLease(): Promise<void> {
    await workerDb.execute(
        sql`UPDATE worker_lease SET expires_at = now() - interval '1 millisecond' WHERE name = 'worker'`,
    )
}

async function leaseHolder(): Promise<string | undefined> {
    const [row] = await workerDb.select().from(workerLeaseTable).where(eq(workerLeaseTable.name, "worker"))
    return row?.holder
}

describe("Background worker (docs/worker.md)", function () {
    it("one runner from two instances: only the lease holder runs the tasks", async function () {
        const time = clock()
        const a = counting()
        const b = counting()
        const first = new WorkerRunner({ tasks: a.registry, holder: "rev-1/a", now: time.now, log: quiet })
        const second = new WorkerRunner({ tasks: b.registry, holder: "rev-2/b", now: time.now, log: quiet })

        await first.beat()
        await second.beat()
        await first.settled()
        await second.settled()

        expect(first.isLeader()).to.equal(true)
        expect(second.isLeader()).to.equal(false)
        expect(await leaseHolder()).to.equal("rev-1/a")
        expect(a.runs()).to.equal(1)
        expect(b.runs()).to.equal(0)

        // Renewals keep it with the holder; the standby keeps waiting.
        for (let step = 0; step < 4; step += 1) {
            time.advance(WORKER_LEASE_RENEW_MS)
            await first.beat()
            await second.beat()
            await first.settled()
        }
        expect(second.isLeader()).to.equal(false)
        expect(b.runs()).to.equal(0)
        expect(a.runs()).to.equal(5)
    })

    it("a lease not renewed expires: the standby takes over and the old holder stops starting tasks", async function () {
        const time = clock()
        const a = counting()
        const b = counting()
        const crashed = new WorkerRunner({ tasks: a.registry, holder: "rev-1/a", now: time.now, log: quiet })
        const standby = new WorkerRunner({ tasks: b.registry, holder: "rev-1/b", now: time.now, log: quiet })
        await crashed.beat()
        await crashed.settled()

        // Before the lease expires (by the database's clock) the standby cannot take it.
        time.advance(WORKER_LEASE_TTL_MS - 1)
        await standby.beat()
        expect(standby.isLeader()).to.equal(false)

        await expireLease()
        time.advance(1)
        time.advance(WORKER_LEASE_RENEW_MS)
        await standby.beat()
        await standby.settled()
        expect(standby.isLeader()).to.equal(true)
        expect(await leaseHolder()).to.equal("rev-1/b")
        expect(b.runs()).to.equal(1)

        // The old holder comes back: it finds the lease taken and runs nothing.
        const before = a.runs()
        await crashed.beat()
        await crashed.settled()
        expect(crashed.isLeader()).to.equal(false)
        expect(a.runs()).to.equal(before)
    })

    it("restart on deploy: stop() releases the lease, so the new revision takes over on its next beat", async function () {
        const time = clock()
        const old = new WorkerRunner({
            tasks: counting().registry,
            holder: "rev-1/a",
            now: time.now,
            log: quiet,
        })
        const next = counting()
        const fresh = new WorkerRunner({ tasks: next.registry, holder: "rev-2/a", now: time.now, log: quiet })
        await old.beat()
        await fresh.beat()
        expect(fresh.isLeader()).to.equal(false)

        await old.stop(0)
        expect(await leaseHolder()).to.equal(undefined)
        time.advance(WORKER_LEASE_RENEW_MS)
        await fresh.beat()
        await fresh.settled()
        expect(fresh.isLeader()).to.equal(true)
        expect(next.runs()).to.equal(1)
        // A stopped runner never beats again.
        await old.beat()
        expect(old.isLeader()).to.equal(false)
    })

    it("lease expiry is judged by the database's clock, never an instance's own", async function () {
        // An instance whose clock runs a day ahead cannot take a live lease.
        const holder = new WorkerRunner({
            tasks: counting().registry,
            holder: "rev-1/a",
            now: clock().now,
            log: quiet,
        })
        await holder.beat()
        await holder.settled()
        const ahead = counting()
        const fast = new WorkerRunner({
            tasks: ahead.registry,
            holder: "rev-1/fast",
            now: clock(Date.parse("2026-12-14T12:00:00Z")).now,
            log: quiet,
        })
        await fast.beat()
        await fast.settled()
        expect(fast.isLeader()).to.equal(false)
        expect(ahead.runs()).to.equal(0)
        expect(await leaseHolder()).to.equal("rev-1/a")

        // One whose clock runs a day behind takes an expired lease, and the
        // expiry it writes is the database's now() + 20 s, not its own time.
        await expireLease()
        const behind = counting()
        const slow = new WorkerRunner({
            tasks: behind.registry,
            holder: "rev-1/slow",
            now: clock(Date.parse("2026-12-12T12:00:00Z")).now,
            log: quiet,
        })
        await slow.beat()
        await slow.settled()
        expect(slow.isLeader()).to.equal(true)
        expect(behind.runs()).to.equal(1)
        const result = await workerDb.execute(
            sql`SELECT round(extract(epoch FROM (expires_at - now())) * 1000) AS ms FROM worker_lease WHERE name = 'worker'`,
        )
        expect(Number((result.rows[0] as { ms: string | number }).ms)).to.equal(WORKER_LEASE_TTL_MS)
    })

    it("bounds the lease statement with a statement timeout", async function () {
        const runner = new WorkerRunner({
            tasks: counting().registry,
            holder: "rev-1/a",
            now: clock().now,
            log: quiet,
        })
        await runner.beat()
        await runner.settled()
        expect(runner.isLeader()).to.equal(true)
        // The test runs inside one transaction, so the SET LOCAL made for the
        // lease statement is still in effect here.
        const result = await workerDb.execute(sql`SELECT current_setting('statement_timeout') AS timeout`)
        expect((result.rows[0] as { timeout: string }).timeout).to.equal(
            `${WORKER_LEASE_STATEMENT_TIMEOUT_MS / 1000}s`,
        )
    })

    it("re-reads the clock after the lease statement: a renewal that outlasts the lease starts no task", async function () {
        // A clock that jumps while the renewal is awaited (a slow database).
        let current = Date.parse("2026-12-13T12:00:00Z")
        let jumpAfterNextRead = 0
        const now = (): number => {
            const value = current
            current += jumpAfterNextRead
            jumpAfterNextRead = 0
            return value
        }
        const work = counting()
        const runner = new WorkerRunner({ tasks: work.registry, holder: "rev-1/a", now, log: quiet })
        await runner.beat()
        await runner.settled()
        expect(runner.isLeader()).to.equal(true)
        expect(work.runs()).to.equal(1)

        // The next renewal takes as long as the lease lives: judged after it,
        // the lease this instance knew of may have run out, so no task starts.
        current += WORKER_LEASE_RENEW_MS
        jumpAfterNextRead = WORKER_LEASE_TTL_MS
        await runner.beat()
        await runner.settled()
        expect(runner.isLeader()).to.equal(false)
        expect(work.runs()).to.equal(1)
    })

    it("tickers keep their cadence and never overlap; a failing task is recorded and runs again", async function () {
        const time = clock()
        let release: () => void = () => undefined
        let slowRuns = 0
        let failing = 0
        const runner = new WorkerRunner({
            tasks: {
                tickers: [
                    {
                        name: "slow",
                        everySeconds: 1,
                        run: () => {
                            slowRuns += 1
                            return new Promise<void>((resolve) => (release = resolve))
                        },
                    },
                    {
                        name: "flaky",
                        everySeconds: 2,
                        run: async () => {
                            failing += 1
                            throw new Error("upstream down")
                        },
                    },
                ],
                consumers: [],
            },
            holder: "rev-1/a",
            now: time.now,
            log: quiet,
        })
        await runner.beat()
        time.advance(3_000)
        await runner.beat()
        // Still running: not started twice.
        expect(slowRuns).to.equal(1)
        release()
        await runner.settled()
        await runner.beat()
        expect(slowRuns).to.equal(2)
        release()
        await runner.settled()

        const flaky = runner.health().tasks.find((task) => task.name === "flaky")!
        expect(flaky.failures).to.equal(2)
        expect(flaky.lastError).to.equal("upstream down")
        expect(failing).to.equal(2)
    })

    it("a consumer drains again at once while it handles items, then waits idleSeconds", async function () {
        const time = clock()
        const batches = [3, 2, 0]
        let calls = 0
        const runner = new WorkerRunner({
            tasks: {
                tickers: [],
                consumers: [
                    {
                        name: "receipts",
                        idleSeconds: 10,
                        drain: async () => {
                            calls += 1
                            return batches.shift() ?? 0
                        },
                    },
                ],
            },
            holder: "rev-1/a",
            now: time.now,
            log: quiet,
        })
        for (let beat = 0; beat < 5; beat += 1) {
            await runner.beat()
            await runner.settled()
        }
        expect(calls).to.equal(3)
        time.advance(10_000)
        await runner.beat()
        await runner.settled()
        expect(calls).to.equal(4)
    })

    it("health turns unhealthy when the loop stalls (the liveness probe then restarts the instance)", async function () {
        const time = clock()
        const runner = new WorkerRunner({
            tasks: counting().registry,
            holder: "rev-1/a",
            now: time.now,
            log: quiet,
        })
        await runner.beat()
        await runner.settled()
        expect(runner.health()).to.include({ leader: true, healthy: true })
        time.advance(WORKER_STALL_MS)
        expect(runner.health().healthy).to.equal(false)
    })

    it("refuses a registry it cannot run, naming the task", function () {
        const run = async (): Promise<void> => undefined
        expect(() =>
            validateWorkerTasks({ tickers: [{ name: "Bad Name", everySeconds: 1, run }], consumers: [] }),
        ).to.throw(/lowercase/)
        expect(() =>
            validateWorkerTasks({ tickers: [{ name: "fast", everySeconds: 0.5, run }], consumers: [] }),
        ).to.throw(/everySeconds must be a whole number/)
        expect(() =>
            validateWorkerTasks({
                tickers: [{ name: "twice", everySeconds: 1, run }],
                consumers: [{ name: "twice", idleSeconds: 1, drain: async () => 0 }],
            }),
        ).to.throw(/registered twice/)
        // The app's own registry (the seed) is valid.
        expect(() => validateWorkerTasks(workerTasks)).not.to.throw()
    })

    it("is inert without the platform's always-on shape: no loop, and /health says off", async function () {
        expect(workerMode({ WORKER_MODE: "always-on" })).to.equal("off") // tests never run the loop
        expect(startWorkerIfEnabled()).to.equal(undefined)
        const server = createServer(buildWorkerExpressApp())
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        try {
            const { port } = server.address() as AddressInfo
            const health = await fetch(`http://127.0.0.1:${port}/health`)
            expect(health.status).to.equal(200)
            expect(await health.json()).to.deep.equal({ mode: "off", running: false })
            expect((await fetch(`http://127.0.0.1:${port}/run`, { method: "POST" })).status).to.equal(404)
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
        }
    })
})
