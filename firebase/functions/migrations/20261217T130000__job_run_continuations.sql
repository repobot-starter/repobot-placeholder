-- Continuable job runs (docs/jobs.md, "Continuable jobs"). Matches
-- src/Data/Jobs/JobRun.ts exactly.
--
-- A continuable run is a job_runs row with a run_key: started on demand
-- (jobsService.start), it carries its checkpoint in state and runs as a
-- series of steps, each claimed by a tick under a lease. attempt counts the
-- claims and doubles as the fencing token: a worker whose lease was taken
-- over can no longer write the row. Cron runs keep run_key NULL and their
-- one-run-per-due-time claim, now a partial unique index.

ALTER TABLE job_runs
    ADD COLUMN run_key text,
    ADD COLUMN state jsonb,
    ADD COLUMN lease_until timestamptz,
    ADD COLUMN attempt integer NOT NULL DEFAULT 0;

ALTER TABLE job_runs DROP CONSTRAINT job_runs_status_check;
ALTER TABLE job_runs
    ADD CONSTRAINT job_runs_status_check CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED'));

ALTER TABLE job_runs DROP CONSTRAINT job_runs_job_name_scheduled_for_unique;
CREATE UNIQUE INDEX job_runs_cron_claim_unique ON job_runs (job_name, scheduled_for) WHERE run_key IS NULL;

ALTER TABLE job_runs
    ADD CONSTRAINT job_runs_job_name_run_key_unique UNIQUE (job_name, run_key);

CREATE INDEX job_runs_continuation_due_idx ON job_runs (status, scheduled_for) WHERE run_key IS NOT NULL;
