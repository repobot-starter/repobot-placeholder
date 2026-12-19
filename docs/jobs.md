# Scheduled jobs

The jobs kernel: recurring work as **config in a registry**, executed by a
tick with an exactly-once-per-due-time claim. Domains that need something to
happen on a schedule — purging stale rows, sending digests, recomputing
rollups — register a job and never touch timers or schedulers themselves.

| Piece             | Where                                                      | What it is                                                                 |
| ----------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------- |
| Registry          | `firebase/functions/src/Jobs/JobsRegistry.ts`              | `scheduledJobs`: name + cron expression + description + handler            |
| Cron matcher      | `firebase/functions/src/Jobs/CronSchedule.ts`              | Dependency-free 5-field cron subset (UTC); unsupported syntax fails loudly |
| Continuable jobs  | `firebase/functions/src/Services/Jobs/ContinuableJobs.ts`  | `continuableJobs` (yours): long work that checkpoints and continues        |
| Run ledger        | `firebase/functions/src/Services/Jobs/JobRunsTable.ts`     | `job_runs`: cron runs and continuable runs (re-exported by `Data/Jobs/`)   |
| Engine            | `firebase/functions/src/Services/Jobs/JobsService.ts`      | `tick()`: compute due times, claim, run, record; `start()` for continuable |
| HTTP              | `firebase/functions/src/CloudFunctions/Jobs.ts`            | `jobs__request__api`: `POST /tick`, guarded by `JOBS_TOKEN`                |
| Local ticker      | `firebase/functions/src/Services/Jobs/LocalJobsTicker.ts`  | Emulator-only 60s interval so the sandbox needs no scheduler               |
| Consumer exemplar | `Services/Identity/BuiltinAuth` (`purgeExpiredEmailCodes`) | Hourly purge of long-expired auth email-code rows and stale sessions       |

## Two modes, one tick

Like payments and storage, jobs run in two modes chosen by `JOBS_MODE`
(see `docs/environments-and-secrets.md`):

- `JOBS_MODE=local` — the sandbox default and the dev-posture fallback.
  An in-process ticker calls `jobsService.tick()` every 60 seconds, started
  with the functions emulator (never in tests, never when deployed).
  Production boot refuses this mode.
- `JOBS_MODE=scheduler` — deployed environments with the `JOBS` capability.
  The platform provisions **one Cloud Scheduler job per environment** that
  `POST`s `/tick` on `jobs__request__api` every 5 minutes with the
  platform-minted `JOBS_TOKEN` as a bearer token. One scheduler job total,
  regardless of how many jobs the registry declares — the registry decides
  what is due.

The tick is identical in both modes:

1. For each registered job, compute the **most recent due time** at or
   before now from its cron expression (UTC, minute precision).
2. Claim it: `INSERT ... ON CONFLICT DO NOTHING` on the unique
   `(job_name, scheduled_for)` of `job_runs`. **The claim is the lock** —
   of any number of concurrent ticks, exactly one wins each due time.
3. Run the winner's handler; record `SUCCEEDED`, or `FAILED` with the
   thrown error. Either way, continue to the next job.

Tick cadence is independent of job schedules: a tick where nothing new is
due only loses claim conflicts and runs nothing, so the 5-minute scheduler
cadence and the 60-second local ticker both work for any registry. A due
time is claimed at most once ever — a job scheduled hourly runs on the
first tick after each top of the hour and no tick in between re-runs it.

## Adding a job

`spaceboy add job <name> --every <interval>` (or `npm run add -- job ...`)
does all of it: a handler in `src/Services/<Domain>/<Name>Job.ts`, its
registry entry, and `JOBS` in `repobot.deploy.json`. Intervals: `5m` to
`30m` (minutes dividing an hour), `1h` to `12h` (hours dividing a day, `--at
:MM` for the minute), `1d` and `7d` (`--at HH:MM`, UTC); or
`--cron "<5 fields>"`. `--domain` picks the domain (default: the job name).
After a push, `spaceboy jobs run <name> --environment development` runs it
at once and waits for the result.

By hand: add an entry to `scheduledJobs` in `src/Jobs/JobsRegistry.ts`: a unique
name, a 5-field cron expression, a one-line description, and a handler that
calls the owning domain's service (the registry orchestrates; domain logic
stays in the domain — the exemplar calls
`builtinAuthService.purgeExpiredEmailCodes()`). Registration validates the
expression at module load, so a typo fails the boot with the exact problem.

The cron subset: `*`, numbers, ranges (`1-5`), steps over `*` or a range
(`10-40/10`), and comma lists — evaluated in UTC. Names (`MON`, `JAN`),
macros (`@hourly`), seconds fields, `?`, `L`, `W`, `#`, and single-value
step anchors are refused at registration (`CronSchedule.ts` documents why).

## Continuable jobs

For work longer than one function timeout (a video render, processing a
batch of photos): the run checkpoints its progress and continues in a fresh
invocation. No app queue, no Pub/Sub re-publishing: a continuable run is a
`job_runs` row with a `run_key`.

```ts
// src/Services/Jobs/ContinuableJobs.ts (yours; a kernel update never changes it)
export const continuableJobs: ContinuableJob[] = [
    {
        name: "render-reel",
        description: "Renders a reel, a batch of frames per step.",
        run: async ({ key, state, deadline, checkpoint }) => {
            let { frame } = state as { frame: number }
            while (frame < TOTAL_FRAMES && Date.now() < deadline.getTime()) {
                frame = await reelService.renderBatch(key, frame)
                await checkpoint({ frame }) // a crash resumes from here
            }
            return frame < TOTAL_FRAMES ? { continue: { checkpoint: { frame } } } : { done: true }
        },
    },
]

// Anywhere on the server (a resolver's service, a webhook):
await jobsService.start("render-reel", { key: `reel:${reelId}`, state: { frame: 0 } })
```

- **Start** inserts a `QUEUED` row, idempotent on `(job_name, run_key)`:
  starting a key again returns the existing run (`created: false`), so a
  retried request never renders twice. It asks for a tick at once (one
  `POST /tick` to the jobs function; in the emulator, in-process), so the
  first step does not wait for the 5-minute scheduler tick. The kick is
  best effort; the scheduler tick guarantees progress.
- **Each tick** claims due steps with `FOR UPDATE SKIP LOCKED` and sets a
  lease (`leaseSeconds`, default and maximum: the jobs function's 540 s
  timeout, `src/Services/Jobs/ContinuableJob.ts`). The step gets `state` (the last
  checkpoint), `attempt` and a `deadline` a little before the lease ends.
- **A step returns** `{ done: true }` (`SUCCEEDED`) or
  `{ continue: { checkpoint, afterSeconds? } }`: the checkpoint is saved,
  the row goes back to `QUEUED`, and the next step runs in a new tick (at
  once, or after `afterSeconds`). A thrown error records `FAILED`.
  `checkpoint(state)` saves progress mid-step without ending it.
- **Crashes:** a step that dies (instance killed, timeout) leaves the row
  `RUNNING`; once its lease expires the next tick takes it over and reruns
  the step from the last checkpoint. Make each step safe to redo from its
  checkpoint.
- **No double run:** a claim increments `attempt`, and every write a step
  makes (checkpoint, continue, done, failed) is fenced to its own attempt.
  A worker whose lease was taken over gets `JobLeaseLostError` from
  `checkpoint()` and its result is discarded (`LEASE_LOST`). Two live
  workers never hold the same run.
- **Runaway guard:** `maxSteps` (default 100) counts every claim, takeovers
  included; past it the run is stopped `FAILED` with its last checkpoint
  kept in `state`.
- **Concurrency:** `concurrency` (default 1) caps the steps of one job
  running at once, so one instance never renders ten reels side by side.

Visibility: `spaceboy jobs runs <name>` lists runs with their key, status
and step count (`--key <key>` for one run); `jobRuns` in GraphQL returns
`runKey`, `attempt` and `leaseUntil`; `jobsService.listRuns({ runKey })`; every claim, continue, finish and failure is a log line naming the
job, key and step (`spaceboy logs --search <key>`).

## Invariants

- **Recurring work is never hand-rolled.** No domain uses
  `setInterval`/`setTimeout` (or a bespoke scheduler) for recurring work —
  it registers a job in the jobs registry. The kernel's own local ticker is
  the machinery underneath, not a precedent.
- **Handlers must be idempotent.** The claim guarantees **at most one run
  per due time**, not exactly-once execution semantics across crashes: a
  process that dies after claiming leaves that due time consumed (the row
  stays `RUNNING`), and the work happens again at the next due time.
  Handlers therefore must be safe to run twice and safe to skip once —
  deletes with cutoffs, upserts, convergent recomputation.
- **A failing job never breaks the tick.** A thrown handler records
  `FAILED` with its error on the run row and the loop moves on; `/tick`
  itself still returns 200.
- `POST /tick` is never open on a deployed environment: a configured
  `JOBS_TOKEN` is enforced (constant-time) everywhere, and a deployed
  environment without one refuses to tick rather than ticking for anyone.

## Warm-up (optional, off by default)

Hosted functions scale to zero, so the first request after idle pays a cold
start. When `JOBS_WARMUP_HOURS` is set to a UTC window (`"13-23"`; `"22-6"`
wraps midnight; `"0-24"` is always), each scheduler tick also sends
`GET /__warmup` to every other HTTP function of the app
(`Services/Jobs/WarmUp.ts`). That path loads the function's handler and
answers 204 without running app code or touching the database
(`CloudFunctions/Lazy.ts`), so instances stay started through the window.
The pings start with the tick, every failure is swallowed, and they hold the
tick's response for at most 10 seconds: the warm-up can never fail the tick.

Cost: the tick runs every 5 minutes, so a 24-hour window is 288 ticks/day x
8 functions = about 69,000 requests/month, each billed as 100 ms of a 1 vCPU,
512 MiB instance: about 6,900 vCPU-seconds and 3,500 GiB-seconds a month.
That is within the Cloud Run free tier (180,000 vCPU-seconds, 360,000
GiB-seconds, 2 million requests a month), but the free tier is shared by
every app on the billing account, so it stays opt-in. Past the free tier it
is about $0.20 per app per month for 24 hours (us-central1 request-based
rates: $0.000024 per vCPU-second, $0.0000025 per GiB-second, $0.40 per
million requests). By comparison, `minInstances: 1` on one 512 MiB function
costs about $9.70 a month in idle time alone.

## Observability

`jobRuns(jobName, limit)` (GraphQL, authenticated) returns the run ledger
newest-first: what ran, when it was due, when it started and finished, and
the error when it failed. That is the whole read surface — ticking never
goes through GraphQL.

## Testing

`firebase/functions/test/Jobs/` pins the kernel (continuable runs:
`JobContinuationTest.ts`, covering crash resume, lease takeover, fencing,
the `maxSteps` guard and concurrency): cron due-time math
(steps, ranges, lists, the day-of-month/day-of-week OR rule), the claim
running exactly once under a simulated concurrent tick, failure recording
that never breaks the tick, the `/tick` token guard, the auth-code purge
deleting expired rows while leaving live ones, and the production boot
refusal of `JOBS_MODE=local`.
