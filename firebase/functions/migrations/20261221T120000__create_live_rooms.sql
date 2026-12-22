-- Live rooms (docs/live.md "Rooms"): one row per room the kit started, the
-- lease that keeps a match on one owner. Matches
-- src/Services/Live/LiveRoomTable.ts exactly.
--
-- The owner (one process of the `rooms` export, maxInstances 1) renews
-- beat_at every 5 s. Another instance never takes over a room whose beat is
-- under 15 s old: it sets `wanted`, which makes the owner drain. A room whose
-- beat is older is finalised as lost (onEnd(null, "lost")). `kicked` users
-- get no new ticket for the room. Rows stay after the room ends: the free
-- development room-hours budget sums the last day's.
-- Never edit this file after it ships: add a new migration instead.

CREATE TABLE live_rooms (
    name text NOT NULL,
    id text NOT NULL,
    owner text NOT NULL,
    state text NOT NULL,
    wanted boolean NOT NULL DEFAULT false,
    beat_at timestamptz NOT NULL,
    started_at timestamptz NOT NULL,
    deadline_at timestamptz NOT NULL,
    ended_at timestamptz,
    end_reason text,
    kicked text[] NOT NULL,
    CONSTRAINT live_rooms_name_id_pk PRIMARY KEY (name, id)
);

CREATE INDEX live_rooms_open_idx ON live_rooms (state, beat_at);
CREATE INDEX live_rooms_started_idx ON live_rooms (started_at);
