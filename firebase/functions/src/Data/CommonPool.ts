import pg from "pg"
import { attachLiveListener, liveConnectHook } from "../Services/Live/LiveListener.js"

let pool: pg.Pool | undefined

/**
 * The shared Postgres connection pool, lazily initialized from DATABASE_URL.
 *
 * Lazy initialization matters: the test harness (test/MochaHooks.ts) sets
 * environment defaults and patches pg for transactional tests before the
 * first query, and deployed functions read DATABASE_URL at first use rather
 * than at module load.
 */
export function commonPool(): pg.Pool {
    if (pool === undefined) {
        const databaseUrl = process.env.DATABASE_URL
        if (databaseUrl === undefined || databaseUrl === "") {
            throw new Error(
                "DATABASE_URL is not set. Run `npm run bootstrap:env` at the repo root to generate " +
                    "firebase/functions/.env.local, or set it in the deployment environment.",
            )
        }
        // pg closes a client idle for 10 s by default. The test harness runs the
        // whole suite on one pooled client, so a long run of database-free
        // suites would otherwise kill it ("Client was closed and is not
        // queryable"). Tests never time out idle; deployed functions keep pg's
        // default.
        // Live tables (docs/live.md "Tables"): when live is configured, every
        // connection LISTENs in its connect hook and publishes the table
        // signals its own writes commit; no extra connection (the role has
        // 30). attachLiveListener runs the start-up self-notify check.
        const onConnect = liveConnectHook()
        pool = new pg.Pool({
            connectionString: databaseUrl,
            ...(process.env.NODE_ENV === "test" ? { idleTimeoutMillis: 0 } : {}),
            ...(onConnect !== undefined ? { onConnect } : {}),
        } as pg.PoolConfig)
        attachLiveListener(pool)
    }
    return pool
}
