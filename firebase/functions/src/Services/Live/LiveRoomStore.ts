import { commonPool } from "../../Data/CommonPool.js"

/**
 * The lease rows of live rooms (live_rooms, LiveRoomTable.ts). Times come
 * from the runtime's clock (milliseconds), never the database's, so the
 * fake-clock tests drive the whole lease.
 */
export interface LiveRoomRow {
    name: string
    id: string
    owner: string
    state: "live" | "ending" | "ended" | "lost"
    wanted: boolean
    beatMs: number
    kicked: string[]
}

export interface LiveRoomStore {
    /** Inserts the row; the existing row when the room was started before (by anyone). */
    start(row: {
        name: string
        id: string
        owner: string
        nowMs: number
        deadlineMs: number
    }): Promise<{ started: true } | { started: false; row: LiveRoomRow }>
    /** Renews this owner's open rooms; answers them with their `wanted` flag (a room missing was finalised elsewhere). */
    beat(owner: string, nowMs: number): Promise<{ name: string; id: string; wanted: boolean }[]>
    /** Another instance got traffic for the room: ask its owner to drain it. */
    want(name: string, id: string): Promise<void>
    /** Ends this owner's room; true when this call ended it (so onEnd runs exactly once). */
    end(name: string, id: string, owner: string, reason: string, nowMs: number): Promise<boolean>
    /** Marks open rooms whose beat is older than `staleBeforeMs` lost (all, or one); answers those this call marked. */
    finaliseStale(
        staleBeforeMs: number,
        nowMs: number,
        only?: { name: string; id: string },
    ): Promise<{ name: string; id: string }[]>
    /** Records a kick, so the user gets no new ticket for the room. */
    kick(name: string, id: string, userId: string): Promise<void>
    /** Whether the user was kicked from the room. */
    isKicked(name: string, id: string, userId: string): Promise<boolean>
    /** Seconds rooms ran (ended or still open) among rooms started since `sinceMs`. */
    roomSecondsSince(sinceMs: number, nowMs: number): Promise<number>
}

const iso = (ms: number) => new Date(ms).toISOString()

/** The store over the kernel pool. */
export const sqlLiveRoomStore: LiveRoomStore = {
    async start({ name, id, owner, nowMs, deadlineMs }) {
        const inserted = await commonPool().query(
            `INSERT INTO live_rooms (name, id, owner, state, beat_at, started_at, deadline_at, kicked)
             VALUES ($1, $2, $3, 'live', $4, $4, $5, '{}') ON CONFLICT (name, id) DO NOTHING RETURNING name`,
            [name, id, owner, iso(nowMs), iso(deadlineMs)],
        )
        if (inserted.rowCount === 1) return { started: true }
        const { rows } = await commonPool().query(
            `SELECT name, id, owner, state, wanted, beat_at, kicked FROM live_rooms WHERE name = $1 AND id = $2`,
            [name, id],
        )
        const row = rows[0] as
            | {
                  name: string
                  id: string
                  owner: string
                  state: LiveRoomRow["state"]
                  wanted: boolean
                  beat_at: Date
                  kicked: string[]
              }
            | undefined
        if (row === undefined) {
            // Deleted between the two statements: try once more.
            return this.start({ name, id, owner, nowMs, deadlineMs })
        }
        return {
            started: false,
            row: {
                name: row.name,
                id: row.id,
                owner: row.owner,
                state: row.state,
                wanted: row.wanted,
                beatMs: row.beat_at.getTime(),
                kicked: row.kicked,
            },
        }
    },

    async beat(owner, nowMs) {
        const { rows } = await commonPool().query(
            `UPDATE live_rooms SET beat_at = $2 WHERE owner = $1 AND state IN ('live', 'ending') RETURNING name, id, wanted`,
            [owner, iso(nowMs)],
        )
        return rows as { name: string; id: string; wanted: boolean }[]
    },

    async want(name, id) {
        await commonPool().query(
            `UPDATE live_rooms SET wanted = true WHERE name = $1 AND id = $2 AND state IN ('live', 'ending')`,
            [name, id],
        )
    },

    async end(name, id, owner, reason, nowMs) {
        const { rowCount } = await commonPool().query(
            `UPDATE live_rooms SET state = 'ended', ended_at = $5, end_reason = $4
             WHERE name = $1 AND id = $2 AND owner = $3 AND state IN ('live', 'ending')`,
            [name, id, owner, reason, iso(nowMs)],
        )
        return rowCount === 1
    },

    async finaliseStale(staleBeforeMs, nowMs, only) {
        const { rows } = await commonPool().query(
            `UPDATE live_rooms SET state = 'lost', ended_at = $2, end_reason = 'lost'
             WHERE state IN ('live', 'ending') AND beat_at < $1
               AND ($3::text IS NULL OR (name = $3 AND id = $4))
             RETURNING name, id`,
            [iso(staleBeforeMs), iso(nowMs), only?.name ?? null, only?.id ?? null],
        )
        return rows as { name: string; id: string }[]
    },

    async kick(name, id, userId) {
        await commonPool().query(
            `UPDATE live_rooms SET kicked = array_append(kicked, $3)
             WHERE name = $1 AND id = $2 AND NOT ($3 = ANY (kicked))`,
            [name, id, userId],
        )
    },

    async isKicked(name, id, userId) {
        const { rows } = await commonPool().query(
            `SELECT 1 FROM live_rooms WHERE name = $1 AND id = $2 AND $3 = ANY (kicked)`,
            [name, id, userId],
        )
        return rows.length > 0
    },

    async roomSecondsSince(sinceMs, nowMs) {
        const { rows } = await commonPool().query(
            `SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (LEAST(COALESCE(ended_at, $2), $2) - started_at))), 0) AS seconds
             FROM live_rooms WHERE started_at >= $1`,
            [iso(sinceMs), iso(nowMs)],
        )
        return Number((rows[0] as { seconds: string | number }).seconds)
    },
}
