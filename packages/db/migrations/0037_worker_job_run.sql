-- Durable schedule markers for daemon-hosted periodic jobs.
--
-- The Render free-tier daemon restarts ~4×/day (14 `serve: starting poll loop`
-- events over 3.5 days, mean uptime 5.7h, shortest gap 11 min). An in-process
-- setInterval is fine for the 30-minute clip sweep — worst case one delayed
-- cycle — but a setInterval(24h) on a process that dies every ~5 hours would
-- essentially never fire. Daily jobs therefore key off this table instead of
-- process uptime: the daemon polls on a short interval and claims a slot only
-- when the row says nobody has run it for the current slot yet.
--
-- The claim is a conditional UPSERT (see apps/worker/src/lib/durable-schedule.ts)
-- so two overlapping instances during a deploy rotation cannot both win.

CREATE TABLE IF NOT EXISTS worker_job_run (
  job_name          text PRIMARY KEY,
  -- Slot this run was claimed for, not wall-clock start. Comparing against the
  -- slot (rather than "did it run in the last 24h") keeps the job pinned to its
  -- intended time of day even after a restart storm delays one cycle.
  slot_at           timestamptz NOT NULL,
  last_started_at   timestamptz NOT NULL,
  last_finished_at  timestamptz,
  -- 'running' | 'ok' | 'failed'. A row stuck at 'running' means the daemon died
  -- mid-job; the retry predicate reclaims it rather than waiting for tomorrow.
  last_status       text NOT NULL,
  last_error        text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE worker_job_run IS
  'Durable schedule markers for daemon-hosted daily jobs; survives Render free-tier restarts.';
