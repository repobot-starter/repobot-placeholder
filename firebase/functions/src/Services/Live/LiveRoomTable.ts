import { boolean, index, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core"

/**
 * One row per live room the kit started (migration 20261221T120000,
 * docs/live.md "Rooms"): the lease that keeps a match on one owner.
 *
 * Defined in the Live service surface rather than in Data/, like
 * ServerChargeTable.ts: a project refreshed onto this kernel keeps its own
 * Data/, and the services must compile against it.
 * Data/KernelTables/LiveRoom.ts re-exports it for the drift check.
 */
export const liveRoomsTable = pgTable(
    "live_rooms",
    {
        /** The room's declared name (`liveRoom("arena", ...)`). */
        name: text("name").notNull(),
        /** The app's match id. */
        id: text("id").notNull(),
        /** The process that holds the room (random per process). */
        owner: text("owner").notNull(),
        /** live | ending | ended | lost. */
        state: text("state").notNull(),
        /** Another instance got traffic for the room: the owner drains it. */
        wanted: boolean("wanted").notNull().default(false),
        /** Renewed every 5 s by the owner; older than 15 s means the owner is gone. */
        beatAt: timestamp("beat_at", { withTimezone: true }).notNull(),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
        deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
        endedAt: timestamp("ended_at", { withTimezone: true }),
        /** deadline | ended | drained | lost. */
        endReason: text("end_reason"),
        /** Users room.kick removed: they get no new ticket for this room. */
        kicked: text("kicked").array().notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.name, table.id] }),
        index("live_rooms_open_idx").on(table.state, table.beatAt),
        index("live_rooms_started_idx").on(table.startedAt),
    ],
)
