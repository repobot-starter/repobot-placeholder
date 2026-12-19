-- The background worker's lease (docs/worker.md). Matches
-- src/Services/Worker/WorkerLeaseTable.ts exactly.
--
-- One row per lease (today one: "worker"). The instance whose holder is
-- written here, with expires_at in the future, runs the worker's tasks; it
-- renews every 5 seconds and the lease expires 20 seconds after the last
-- renewal, so a crashed instance is taken over within about 20 seconds and,
-- during a rollout, the new instance waits until the old one releases it
-- (on SIGTERM) or it expires. Not an advisory lock: a lock held by a dead
-- connection can outlive the instance for much longer.

CREATE TABLE worker_lease (
    name text PRIMARY KEY,
    holder text NOT NULL,
    acquired_at timestamptz NOT NULL,
    renewed_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
