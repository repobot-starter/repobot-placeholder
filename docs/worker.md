# Background worker

Work that must keep running between requests goes in the background worker:
a market that ticks every second, a queue table drained as rows arrive.
Register tasks in `firebase/functions/src/Services/Worker/WorkerTasks.ts`
(yours: a kernel update never changes it) and declare `WORKER` in
`repobot.deploy.json`.

```ts
// Services/Worker/WorkerTasks.ts
import { and, eq, isNull } from "drizzle-orm"
import type { WorkerTaskRegistry } from "./WorkerRegistry.js"

export const workerTasks: WorkerTaskRegistry = {
    tickers: [
        // Every second: move the market, then tell open pages (docs/live.md).
        {
            name: "market-tick",
            everySeconds: 1,
            run: async () => {
                await marketService.tick()
                await liveService.publish({ key: "market" })
            },
        },
    ],
    consumers: [
        // Drain the receipts queue: claim a batch nobody else holds, handle it.
        {
            name: "send-receipts",
            idleSeconds: 2,
            drain: async () =>
                await shopDb.transaction(async (tx) => {
                    const batch = await tx
                        .select()
                        .from(receiptsTable)
                        .where(isNull(receiptsTable.sentAt))
                        .limit(20)
                        .for("update", { skipLocked: true })
                    for (const receipt of batch) {
                        await receiptsService.send(receipt) // idempotent
                        await tx
                            .update(receiptsTable)
                            .set({ sentAt: new Date() })
                            .where(and(eq(receiptsTable.id, receipt.id)))
                    }
                    return batch.length
                }),
        },
    ],
}
```

## Which tool

| Need                                                                  | Use                                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Every few minutes or less often (digests, cleanups)                   | a job (`docs/jobs.md`), no add-on                                |
| Every few seconds, or as soon as a row arrives                        | the worker                                                       |
| A loop of a few minutes that starts on demand (a game match at 10 Hz) | one long request (`docs/live.md`, "A real-time game"), no add-on |
| Tell open pages something changed                                     | `liveService.publish` (`docs/live.md`)                           |

## How it runs

- **Tickers** run every `everySeconds` (a whole number, at least 1). Runs
  never overlap: a run longer than its interval is followed by the next at
  once.
- **Consumers**: `drain()` claims a batch with `FOR UPDATE SKIP LOCKED`,
  handles it and returns how many items it handled. It is called again at
  once while that is more than 0, and after `idleSeconds` when it is 0.
- **One runner.** Instances compete for a lease (`worker_lease`, renewed
  every 5 seconds, expiring 20 seconds after the last renewal, timed by the
  database's clock so instances never disagree about expiry); only the
  holder runs tasks. On a deploy the new instance takes over when the old
  one releases the lease on shutdown, or at the latest when it expires. A
  task can still run twice around a takeover, and a crash can cut a run
  short: **every handler must be idempotent.**
- **Errors.** A task that throws is logged and runs again at its next due
  time; it never stops the loop or other tasks.
- **Health.** `GET /health` on `worker__request__api` answers with the
  loop's state (task names and counters, never error text). It answers 503
  when the loop has stalled, and the platform then restarts the instance.

## Deployed: the add-on

The worker runs in production of a published project, as a monthly add-on
of its own (`spaceboy environments worker production` shows the price):

```bash
spaceboy environments worker production --on --confirm-charge <amount quoted>
spaceboy environments worker production          # on, declared, running
spaceboy environments worker production --off    # scaled to zero, rest of the period credited
```

It is off unless the project declares `WORKER` **and** the add-on is on.
The platform then runs `worker__request__api` as one instance that never
scales to zero (1 vCPU, 512 MiB, CPU always on) with the environment's own
runtime settings (`LIVE_*` included when `LIVE` is declared), its runtime
identity and its logs, and sets `WORKER_MODE=always-on` on it; the loop
starts only then. Without it the function answers `/health` ("off") and runs
nothing. Development environments, free development included, never run a
worker. A deploy of a tree that no longer declares `WORKER` turns the add-on
off.

## Locally

The emulator runs the loop in the functions process (set `WORKER_MODE=off`
to stop it). Tests never start it: drive a `WorkerRunner` with your own clock
and call `beat()` (see `test/Worker/WorkerTest.ts`).
