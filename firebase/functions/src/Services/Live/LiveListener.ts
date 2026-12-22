import { randomUUID } from "node:crypto"
import type pg from "pg"
import { liveConfig } from "./LiveConfig.js"

/**
 * Table topics' publishing, off the request path (docs/live.md "Tables").
 *
 * A table with `kernel_live_enable('<table>')` has a statement-level
 * trigger that sends one `pg_notify('live', {"t": table, "ids": [...]})` per
 * statement (up to 20 ids; none above that). Postgres delivers it at commit
 * to every connection that LISTENs, with the processId of the connection
 * that wrote. Every connection of the kernel pool LISTENs (its `connect`
 * hook; no dedicated listener connection, which the database role's 30
 * connections cannot spare), and a connection publishes only notifications
 * whose processId is its own (the claim), so each write is published once,
 * by the instance that made it. No outbox, re-read or extra write. Writes
 * through other connections (psql, the console) are not published.
 *
 * Publishing is never awaited by a handler: the instance collects signals
 * for LIVE_COALESCE_MS (duplicates removed) and sends one batched relay
 * call. A response that ends with signals pending flushes them first and
 * waits at most LIVE_FLUSH_WAIT_MS (holdResponseForLivePublishes), because
 * Cloud Run may throttle the CPU once the response is sent; anything later
 * lands when the CPU returns, and the clients' fallback covers it.
 *
 * The start-up check (liveDeliveryOk): one self-notify on a pool connection.
 * When LISTEN fails, or the notification does not come back with the
 * connection's own processId (a transaction pooler in front of the
 * database), live updates are reported OFF (the ticket answers null and
 * clients poll) and the reason is logged at error level: data never goes
 * silently stale.
 */

export const LIVE_CHANNEL = "live"
/** How long an instance collects table signals before one batched relay call. */
export const LIVE_COALESCE_MS = 100
/** The longest a response waits for pending signals to reach the relay. */
export const LIVE_FLUSH_WAIT_MS = 50
/** Live found off is checked again (self-notify, unlistened connections) at most this often. */
export const LIVE_RECHECK_MS = 60_000
/** The start-up self-notify must come back within this. */
export const LIVE_PROBE_TIMEOUT_MS = 3000
/** Ids one statement names (the trigger's cap): above it, followers of single rows get `<key>:b`. */
export const LIVE_IDS_PER_STATEMENT = 20

interface TableNotice {
    t: string
    ids?: string[]
}

type SelfCheck = (pool: pg.Pool) => Promise<{ ok: true } | { ok: false; reason: string }>
/** The pool, the start-up check (its failure sets offReason) and the check rechecks run. */
type Listening = { pool: pg.Pool; check: Promise<boolean>; selfCheck: SelfCheck }

let listening: Listening | undefined
let offReason: string | undefined
/** When live was last found off (the recheck waits LIVE_RECHECK_MS after it). */
let offCheckedMs = 0
let rechecking: Promise<boolean> | undefined
/** Pool connections whose LISTEN failed: live stays off while any is in the pool. */
const unlistened = new WeakSet<pg.PoolClient>()
let unlistenedCount = 0
const probes = new Map<string, () => void>()
const notices: TableNotice[] = []
let timer: ReturnType<typeof setTimeout> | undefined
const inFlight = new Set<Promise<void>>()

/** Whether this process should LISTEN: live is configured (and, under test, only where a spec asks). */
function shouldListen(): boolean {
    if (liveConfig() === undefined) {
        return false
    }
    return process.env.NODE_ENV !== "test" || process.env.LIVE_LISTEN_IN_TESTS === "1"
}

/**
 * The pool's `onConnect` hook (commonPool passes it in the pool's options):
 * pg-pool awaits it before handing a new connection to anyone, so LISTEN is
 * in place before the connection's first write. Never throws (a failure
 * reports live off; the connection still serves queries). Undefined when
 * live is off: the pool then has no hook.
 */
export function liveConnectHook(): ((client: pg.PoolClient) => Promise<void>) | undefined {
    if (!shouldListen()) {
        return undefined
    }
    return async (client) => {
        client.on("notification", (message) => onNotification(client, message))
        try {
            await client.query(`LISTEN ${LIVE_CHANNEL}`)
        } catch (error) {
            // This connection would miss its own writes: live is off until it leaves the pool.
            if (!unlistened.has(client)) {
                unlistened.add(client)
                unlistenedCount += 1
            }
            reportOff(`LISTEN failed on a pool connection: ${errorText(error)}`)
        }
    }
}

/**
 * Called by commonPool() once, after it creates the pool with
 * liveConnectHook: runs the start-up self-notify check in the background.
 */
export function attachLiveListener(pool: pg.Pool, selfCheck: SelfCheck = liveSelfNotifyCheck): void {
    if (!shouldListen() || listening?.pool === pool) {
        return
    }
    pool.on("remove", (client) => {
        if (unlistened.has(client)) {
            // eslint-disable-next-line drizzle/enforce-delete-with-where -- an in-memory set, not a table
            unlistened.delete(client)
            unlistenedCount -= 1
        }
    })
    listening = { pool, check: selfNotifyCheck(pool, selfCheck), selfCheck }
}

function onNotification(client: pg.PoolClient, message: pg.Notification): void {
    if (message.channel !== LIVE_CHANNEL || message.processId !== processIdOf(client)) {
        // Another connection's write: its own connection publishes it.
        return
    }
    let notice: { t?: unknown; ids?: unknown; probe?: unknown }
    try {
        notice = JSON.parse(message.payload ?? "") as typeof notice
    } catch {
        return
    }
    if (typeof notice.probe === "string") {
        probes.get(notice.probe)?.()
        return
    }
    if (typeof notice.t !== "string") {
        return
    }
    const ids = Array.isArray(notice.ids)
        ? notice.ids.filter((id): id is string => typeof id === "string")
        : undefined
    notices.push(ids === undefined ? { t: notice.t } : { t: notice.t, ids })
    timer ??= setTimeout(() => void flush(), LIVE_COALESCE_MS)
}

/** Sends every pending signal in one batched relay call (chunked by the wrapper). Never throws. */
function flush(): Promise<void> {
    if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
    }
    const taken = notices.splice(0, notices.length)
    if (taken.length === 0) {
        return Promise.resolve()
    }
    const sending = publishNotices(taken)
        .catch((error: unknown) => console.warn(`[Live] table signals not sent: ${errorText(error)}`))
        // eslint-disable-next-line drizzle/enforce-delete-with-where -- an in-memory collection, not a table
        .finally(() => inFlight.delete(sending))
    inFlight.add(sending)
    return sending
}

async function publishNotices(taken: readonly TableNotice[]): Promise<void> {
    const config = liveConfig()
    if (config === undefined) {
        return
    }
    // Loaded here, not at module load: this module is imported by the pool itself.
    const [{ liveTableKeys }, { LIVE_TOPIC_ID_PATTERN }, { getLiveRelayWrapper }] = await Promise.all([
        import("./LiveService.js"),
        import("./LiveTopicRules.js"),
        import("../../DependencyWrappers/LiveRelayWrapper/index.js"),
    ])
    const keysByTable = liveTableKeys()
    const topics = new Set<string>()
    for (const notice of taken) {
        for (const key of keysByTable.get(notice.t) ?? []) {
            topics.add(liveTableTopic(key))
            const ids = notice.ids ?? []
            const named = ids.length > 0 && ids.length <= LIVE_IDS_PER_STATEMENT
            if (named && ids.every((id) => LIVE_TOPIC_ID_PATTERN.test(id))) {
                for (const id of ids) {
                    topics.add(liveRowTopic(key, id))
                }
            } else {
                // Too many rows to name (or an id a topic cannot carry): row followers refetch.
                topics.add(liveBulkTopic(key))
            }
        }
    }
    if (topics.size > 0) {
        await getLiveRelayWrapper().publishBatch({ url: config.url, publishKey: config.publishKey }, [
            ...topics,
        ])
    }
}

/** A table topic's list topic: every write to the table. */
export function liveTableTopic(key: string): string {
    return `${key}:t`
}

/** A table topic's row topic. */
export function liveRowTopic(key: string, id: string): string {
    return `${key}:r:${id}`
}

/** Statements too large to name their rows: every row follower of the table refetches. */
export function liveBulkTopic(key: string): string {
    return `${key}:b`
}

/**
 * Express hook (CloudFunctions/Lazy.ts, every HTTP function): a response
 * that ends while table signals are pending sends them first, waiting at
 * most LIVE_FLUSH_WAIT_MS. Without pending signals it ends at once.
 */
export function holdResponseForLivePublishes(response: { end: (...args: never[]) => unknown }): void {
    if (listening === undefined) {
        return
    }
    const end = response.end.bind(response) as (...args: unknown[]) => unknown
    ;(response as { end: (...args: unknown[]) => unknown }).end = (...args: unknown[]) => {
        if (notices.length === 0 && inFlight.size === 0) {
            return end(...args)
        }
        void flushWithin(LIVE_FLUSH_WAIT_MS).finally(() => end(...args))
        return response
    }
}

/** Flushes now and waits for the pending relay calls, at most `waitMs`. */
export async function flushWithin(waitMs: number): Promise<void> {
    void flush()
    let wait: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>((resolve) => {
            wait = setTimeout(resolve, waitMs)
        }),
    ])
    clearTimeout(wait)
}

/**
 * Whether table signals reach the relay: false when live is off, LISTEN is
 * not attached, or the start-up self-notify check failed (the ticket then
 * answers null and clients poll).
 */
export async function liveDeliveryOk(nowMs: number = Date.now()): Promise<boolean> {
    if (listening === undefined) {
        return false
    }
    // The start-up check must have finished; from then on offReason is the
    // single source (a failed check sets it, a passing recheck clears it).
    const current = listening
    await current.check
    if (offReason !== undefined) {
        // Never off for good: a transient failure (a database restart, a
        // connection that could not LISTEN and has since left the pool) is
        // checked again at most once a minute.
        if (nowMs - offCheckedMs < LIVE_RECHECK_MS) {
            return false
        }
        offCheckedMs = nowMs
        rechecking ??= recheck(current).finally(() => {
            rechecking = undefined
        })
        return rechecking
    }
    return true
}

async function recheck(current: Listening): Promise<boolean> {
    const result = await current.selfCheck(current.pool)
    if (!result.ok) {
        console.error(`[Live] live updates are still off: ${result.reason}`)
        return false
    }
    if (unlistenedCount > 0) {
        console.error(
            `[Live] live updates are still off: ${unlistenedCount} pool connection(s) could not LISTEN`,
        )
        return false
    }
    console.warn("[Live] live updates are back on for this instance (the self-notify check passed again)")
    offReason = undefined
    return true
}

/** The reason live is off for this process, when the check or LISTEN failed. */
export function liveOffReason(): string | undefined {
    return offReason
}

async function selfNotifyCheck(pool: pg.Pool, selfCheck: SelfCheck): Promise<boolean> {
    const result = await selfCheck(pool)
    if (!result.ok) {
        reportOff(result.reason)
    }
    return result.ok
}

/**
 * One self-notify on a connection of `pool`: the pid the server reports must
 * be the connection's own (the claim), and a pg_notify it sends must come
 * back to it within LIVE_PROBE_TIMEOUT_MS (LISTEN works). Either fails
 * behind a transaction pooler. Changes nothing; the caller reports.
 */
export async function liveSelfNotifyCheck(
    pool: pg.Pool,
): Promise<{ ok: true } | { ok: false; reason: string }> {
    let client: pg.PoolClient | undefined
    try {
        client = await pool.connect()
        const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
        if (rows[0]?.pid !== processIdOf(client)) {
            return {
                ok: false,
                reason:
                    `the database answers as backend ${rows[0]?.pid ?? "?"} but the connection is ${processIdOf(client) ?? "?"} ` +
                    "(a connection pooler in front of the database?), so writes cannot be claimed",
            }
        }
        const nonce = randomUUID()
        const received = new Promise<boolean>((resolve) => {
            const timeout = setTimeout(() => resolve(false), LIVE_PROBE_TIMEOUT_MS)
            probes.set(nonce, () => {
                clearTimeout(timeout)
                resolve(true)
            })
        })
        await client.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, JSON.stringify({ probe: nonce })])
        const ok = await received
        // eslint-disable-next-line drizzle/enforce-delete-with-where -- an in-memory collection, not a table
        probes.delete(nonce)
        return ok
            ? { ok: true }
            : {
                  ok: false,
                  reason:
                      `a test notification did not come back within ${LIVE_PROBE_TIMEOUT_MS} ms ` +
                      "(LISTEN/NOTIFY does not reach this connection: a transaction pooler in front of the database?)",
              }
    } catch (error) {
        return { ok: false, reason: `the start-up check failed: ${errorText(error)}` }
    } finally {
        client?.release()
    }
}

function reportOff(reason: string): void {
    if (offReason !== undefined) {
        return
    }
    offReason = reason
    offCheckedMs = Date.now()
    console.error(
        `[Live] LIVE UPDATES ARE OFF for this instance: ${reason}. Tickets answer null and pages poll every 5 s ` +
            "instead of following changes (`spaceboy api live tables`).",
    )
}

/** The backend pid pg read from the server's BackendKeyData at connect (not in pg's types). */
function processIdOf(client: pg.PoolClient): number | undefined {
    return (client as unknown as { processID?: number }).processID
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/** Test-only: forgets the pool, the check and anything pending. */
export function resetLiveListenerForTests(): void {
    listening = undefined
    offReason = undefined
    offCheckedMs = 0
    rechecking = undefined
    probes.clear()
    notices.length = 0
    if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
    }
}
