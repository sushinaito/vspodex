-- Durable outbox for outbound stream notifications (Discord webhooks).
--
-- WHY AN OUTBOX AND NOT A DIRECT POST FROM THE POLL TICK
--
-- The Render daemon restarts ~4x/day (mean uptime 5.7h). A fire-and-forget
-- POST issued from inside applyChannelSnapshot would be lost whenever a
-- restart, a Discord 5xx, or a transient network error landed between the
-- status transition and the HTTP call — and because `stream_status_history`
-- only records a transition once, there would be nothing left to replay from.
-- Writing the intent to a table first makes delivery survive the restart.
--
-- WHY (stream_id, kind) IS UNIQUE
--
-- The unique index IS the dedupe. A stream that flaps scheduled -> live ->
-- scheduled -> live emits several `to_status = 'live'` history rows, and
-- re-running a backfill re-walks transitions that already fired. Both become
-- ON CONFLICT DO NOTHING no-ops, so a given stream can announce each kind at
-- most once for its entire lifetime. This is the guard that matters most:
-- everything else here bounds *when* we send, this bounds *how many times*.
--
-- WHY settled_at RATHER THAN delivered_at
--
-- Four terminal states share one column: 'sent' (Discord accepted it),
-- 'skipped_stale' (the row aged out before we could deliver — see
-- NOTIFY_MAX_AGE_MS in apps/worker/src/lib/discord-notify.ts; announcing a
-- stream that started four hours ago is worse than staying quiet),
-- 'skipped_hidden' (a moderator hid the stream between enqueue and drain),
-- and 'failed' (retries exhausted). Naming the column `delivered_at` would
-- have made three of the four a lie, and the drain predicate needs "stop
-- considering this row" rather than "this row was sent".
--
-- SIZE
--
-- ~42 rows/day at the measured transition rate (22.7 live + 19.0 scheduled),
-- pruned to 7 days by the drain loop, so the table holds ~300 rows in steady
-- state. That matters: the database is at 358MB of the 500MB free ceiling.
--
-- NOTE: this repo's migration tracking is known-broken, so this file is
-- applied to production MANUALLY via the Supabase MCP, not via `pnpm db
-- migrate`. Committed here for schema parity.

CREATE TABLE IF NOT EXISTS notification_outbox (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id   uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  settled_at  timestamptz,
  outcome     text,
  attempts    integer NOT NULL DEFAULT 0,
  last_error  text,
  CONSTRAINT notification_outbox_kind_check
    CHECK (kind IN ('live', 'scheduled')),
  CONSTRAINT notification_outbox_outcome_check
    CHECK (outcome IS NULL OR outcome IN ('sent', 'skipped_stale', 'skipped_hidden', 'failed')),
  CONSTRAINT notification_outbox_attempts_nonneg_check
    CHECK (attempts >= 0),
  -- settled_at and outcome move together or not at all: a settled row with no
  -- outcome is unexplainable, and an outcome with no settled_at would still be
  -- picked up by the drain predicate below and re-sent forever.
  CONSTRAINT notification_outbox_settled_pair_check
    CHECK ((settled_at IS NULL) = (outcome IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS notification_outbox_stream_kind_unique
  ON notification_outbox (stream_id, kind);

-- Partial index matching the drain's exact predicate + ORDER BY. The pending
-- set is single digits at any moment while the table itself accumulates a
-- week of settled rows, so a full index would be almost entirely dead weight.
CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx
  ON notification_outbox (created_at)
  WHERE settled_at IS NULL;

-- Deny-all RLS, same posture as every other table here (see 0030 and 0039):
-- `anon` holds Supabase's default public grants and the browser never reads
-- this table — the worker reaches it as `postgres` (rolbypassrls) over the
-- pooler. Without this, an anonymous writer could settle rows to suppress
-- notifications, or insert rows to make the daemon post arbitrary streams.
ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;
