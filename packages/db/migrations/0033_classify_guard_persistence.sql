-- Persist the classifier's two "don't waste a Gemini request" guards.
--
-- Both guards used to live only in module-level Maps
-- (apps/worker/src/lib/classify-block-cache.ts,
--  apps/worker/src/lib/model-exhaustion.ts) on the assumption that the
-- classifier is a long-lived Render daemon. It isn't: Render's in-process
-- classifier is a no-op (its Singapore egress gets
-- 400 FAILED_PRECONDITION "User location is not supported" from Google), and
-- the classifier that actually runs in prod is
-- .github/workflows/classify-streams.yml — a `*/30 * * * *` cron that boots a
-- BRAND-NEW Node process 48 times a day. Every guard therefore reset 48×/day:
--
--   * one stream that trips Gemini's PROHIBITED_CONTENT filter sat at the head
--     of the LIFO candidate window forever (pickCandidates only excludes rows
--     that already have a stream_classification), re-sending the same blocked
--     prompt on every run — 48 wasted requests/day, ~10% of the primary
--     model's 500 RPD free-tier ceiling, per blocked stream. With
--     DEFAULT_BATCH=20 a candidate window full of such rows also made the run
--     log "queue empty, exiting" while real work went unclassified;
--   * a model already 429-dead for the UTC day was re-probed by every fresh
--     process, and each miss then burned a request against the fallback
--     model's separate bucket too.
--
-- NOTE: like the other recent migrations in this repo, migration tracking here
-- is known-broken (`pnpm db migrate` fails on enum re-create). Apply this file
-- to production MANUALLY via the Supabase MCP / raw SQL. Committed here for
-- schema parity and documentation. The worker code probes for these relations
-- with to_regclass and falls back to the old in-memory-only behaviour when
-- they are absent, so shipping the code before applying this file is safe (it
-- just doesn't fix anything until the file is applied).

-- Safety-filter blocks. Keyed (stream_id, model) — a DEDICATED TABLE rather
-- than a `stream.classify_blocked_at` column because the block is a property
-- of the (stream, model) PAIR, not of the stream:
--   * the primary model is env-configurable (STREAM_CLASSIFY_MODEL) and has
--     already been swapped twice this year (gemini-3.1 → 3.5-flash-lite). A
--     prompt one model's safety classifier refuses is routinely accepted by
--     the next, so a swap must re-open every block — a per-stream column
--     cannot express that, a (stream_id, model) row expires by itself when the
--     model name changes;
--   * `reason` keeps the block auditable (today the caller only ever writes
--     PROHIBITED_CONTENT, but Gemini's promptFeedback.blockReason has other
--     values and the column costs nothing);
--   * `stream` is the hottest table in the schema; this keeps the write off it.
--
-- expires_at makes a block a LEASE, never a tombstone: a transient safety
-- misfire re-enters the candidate pool once the lease lapses (default 30 days,
-- see blockTtlDays() / CLASSIFY_BLOCK_TTL_DAYS in classify-block-cache.ts).
-- The PK's leading stream_id column is what the pickCandidates NOT EXISTS
-- probes, so no extra index is needed for the read path.
CREATE TABLE IF NOT EXISTS stream_classify_block (
  stream_id  uuid        NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  model      text        NOT NULL,
  reason     text        NOT NULL,
  blocked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT stream_classify_block_pkey PRIMARY KEY (stream_id, model)
);
--> statement-breakpoint

-- Supports the once-per-process housekeeping DELETE of lapsed leases. Cannot
-- be a partial index on `expires_at > now()` — now() isn't immutable.
CREATE INDEX IF NOT EXISTS stream_classify_block_expires_at_idx
  ON stream_classify_block (expires_at);
--> statement-breakpoint

-- Daily per-model 429 exhaustion, one row per (model, UTC day). Separate table
-- from the blocks above because the grain is different (a model-day, not a
-- stream) and because the free-tier buckets are per-model: primary
-- gemini-3.5-flash-lite 500/day, fallback gemma 1500/day, both resetting at
-- 00:00 UTC. `day` (a date, not a timestamp) IS the reset semantics — a row
-- stamped with an earlier day is stale by construction, which is the same
-- rule the in-memory registry already used, so nothing needs to sweep it.
-- reset_at is stored purely so a log line can name the refill time.
CREATE TABLE IF NOT EXISTS llm_model_exhaustion (
  model     text        NOT NULL,
  day       date        NOT NULL,
  reset_at  timestamptz NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT llm_model_exhaustion_pkey PRIMARY KEY (model, day)
);
--> statement-breakpoint

-- Match the deny-all RLS posture of every other table in this DB (see
-- 0002_rls_and_extensions / 0030_rls_deny_all_remaining_tables): the worker
-- reads/writes on the direct DB connection, which BYPASSES RLS, while anon /
-- authenticated PostgREST access gets nothing. Enable RLS with NO policies.
ALTER TABLE public.stream_classify_block ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.llm_model_exhaustion  ENABLE ROW LEVEL SECURITY;
