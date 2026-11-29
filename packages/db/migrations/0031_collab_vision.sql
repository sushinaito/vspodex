-- collab-vision — silent-collab detection via live-frame screenshots.
--
-- Three sidecar tables + one candidate-pair function, all written/read by the
-- `tsubaki-collab-vision` Cloudflare Worker (apps/collab-vision) over PostgREST
-- with the service-role key. Sidecar (vs. extending stream/stream_collaborator)
-- so the worker's PENDING suggestions stay a REVIEW QUEUE — this worker NEVER
-- writes stream_collaborator; a human promotes an approved suggestion.
--
-- NOTE: like the other recent migrations in this repo, migration tracking here
-- is known-broken (`pnpm db migrate` fails on enum re-create). Apply this file
-- to production MANUALLY via the Supabase MCP / raw SQL. Committed here for
-- schema parity and documentation.

-- Dedupe / audit log: one row per pair we've looked at. pair_key = the two
-- stream uuids sorted ascending and joined with ':' (must match pairKey() in
-- apps/collab-vision/src/gating.ts and the candidates function below).
CREATE TABLE IF NOT EXISTS collab_vision_check (
  pair_key      text PRIMARY KEY,
  stream_id_a   uuid NOT NULL,
  stream_id_b   uuid NOT NULL,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  overlay_found boolean,
  result        jsonb
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS collab_vision_check_checked_at_idx
  ON collab_vision_check (checked_at DESC);
--> statement-breakpoint

-- Human-review queue. One PENDING row per confidently-detected silent collab.
-- unique(stream_id_a, stream_id_b) so a re-run upserts rather than duplicates;
-- the worker always orders the pair a<b (sorted), matching the check pair_key.
CREATE TABLE IF NOT EXISTS collab_vision_suggestion (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id_a         uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  stream_id_b         uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  matched_channel_ids uuid[],
  confidence          real,
  evidence            text,
  frame_source        text,
  review_status       review_status NOT NULL DEFAULT 'pending',
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT collab_vision_suggestion_pair_unique UNIQUE (stream_id_a, stream_id_b),
  CONSTRAINT collab_vision_suggestion_confidence_check
    CHECK (confidence IS NULL OR (confidence BETWEEN 0 AND 1))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS collab_vision_suggestion_pending_idx
  ON collab_vision_suggestion (created_at DESC)
  WHERE review_status = 'pending';
--> statement-breakpoint

-- Daily budget counters (one row per UTC day). Both caps guard scarce free-tier
-- resources: vision_calls shares the classifier's 500 RPD Gemini bucket;
-- browser_sessions guards Browser Rendering's 10 browser-minutes/day.
CREATE TABLE IF NOT EXISTS collab_vision_budget (
  day              date PRIMARY KEY,
  vision_calls     int NOT NULL DEFAULT 0,
  browser_sessions int NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- Match the deny-all RLS posture of every other table in this DB (see
-- 0002_rls_and_extensions / 0030_rls_deny_all_remaining_tables): the worker
-- reads/writes with the service-role key, which BYPASSES RLS, while anon /
-- authenticated PostgREST access gets nothing. Enable RLS with NO policies.
ALTER TABLE collab_vision_check      ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE collab_vision_suggestion ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE collab_vision_budget     ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- Candidate PAIRS to screenshot-check this run.
--
-- Returns pairs of streams that:
--   * are both status='live' and not hidden
--   * belong to DISTINCT, both-active, both-approved channels
--   * share the SAME non-null stream_classification.game_canonical
--   * are NOT already mutually linked as collaborators (neither stream has a
--     stream_collaborator row pointing at the other's channel)
--   * whose pair_key has NOT been checked in the last 12 hours
-- Ordered mirror/watchalong titles first, then most-recently-started; capped
-- at 20 so the worker (which only takes MAX_GROUPS_PER_RUN) has fresh choices.
--
-- SECURITY INVOKER (default): the worker calls it as service_role, which
-- already bypasses RLS, so no elevated definer rights are needed. No GRANT —
-- this repo grants nothing to anon/authenticated (they can't reach it) and
-- service_role bypasses; matches the no-grant pattern in existing migrations.
CREATE OR REPLACE FUNCTION collab_vision_candidates()
RETURNS TABLE (
  stream_id_a          uuid,
  stream_id_b          uuid,
  platform_a           platform,
  platform_b           platform,
  platform_video_id_a  text,
  platform_video_id_b  text,
  title_a              text,
  title_b              text,
  channel_id_a         uuid,
  channel_id_b         uuid,
  display_name_a       text,
  display_name_b       text,
  avatar_url_a         text,
  avatar_url_b         text,
  twitch_handle_a      text,
  twitch_handle_b      text,
  game_canonical       text,
  has_mirror_marker    boolean
)
LANGUAGE sql
STABLE
AS $$
  WITH live_games AS (
    -- Live, visible streams with a resolved canonical game.
    SELECT
      s.id            AS stream_id,
      s.channel_id,
      s.platform,
      s.platform_video_id,
      s.title,
      s.actual_start_at,
      sc.game_canonical,
      c.display_name,
      c.avatar_url,
      -- The channel's twitch login handle, if any (nullable).
      (
        SELECT cpl.platform_handle
        FROM channel_platform_link cpl
        WHERE cpl.channel_id = c.id
          AND cpl.platform = 'twitch'
        LIMIT 1
      ) AS twitch_handle
    FROM stream s
    JOIN channel c               ON c.id = s.channel_id
    JOIN stream_classification sc ON sc.stream_id = s.id
    WHERE s.status = 'live'
      AND s.is_hidden = false
      AND c.is_active = true
      AND c.review_status = 'approved'
      AND sc.game_canonical IS NOT NULL
  ),
  pairs AS (
    -- All distinct-channel, same-game pairs, ordered a<b by stream id so
    -- pair_key is stable and each unordered pair appears once.
    SELECT
      a.stream_id        AS stream_id_a,
      b.stream_id        AS stream_id_b,
      a.platform         AS platform_a,
      b.platform         AS platform_b,
      a.platform_video_id AS platform_video_id_a,
      b.platform_video_id AS platform_video_id_b,
      a.title            AS title_a,
      b.title            AS title_b,
      a.channel_id       AS channel_id_a,
      b.channel_id       AS channel_id_b,
      a.display_name     AS display_name_a,
      b.display_name     AS display_name_b,
      a.avatar_url       AS avatar_url_a,
      b.avatar_url       AS avatar_url_b,
      a.twitch_handle    AS twitch_handle_a,
      b.twitch_handle    AS twitch_handle_b,
      a.game_canonical   AS game_canonical,
      (a.stream_id::text || ':' || b.stream_id::text) AS pair_key,
      GREATEST(
        COALESCE(a.actual_start_at, 'epoch'::timestamptz),
        COALESCE(b.actual_start_at, 'epoch'::timestamptz)
      ) AS newest_start,
      (
        a.title ~* '(ミラー|mirror|みるぞ|watchalong|watch ?along|同時視聴)'
        OR
        b.title ~* '(ミラー|mirror|みるぞ|watchalong|watch ?along|同時視聴)'
      ) AS has_mirror_marker
    FROM live_games a
    JOIN live_games b
      ON a.channel_id <> b.channel_id
     AND a.game_canonical = b.game_canonical
     -- a<b by stream id: each unordered pair exactly once, matching pairKey().
     AND a.stream_id < b.stream_id
  )
  SELECT
    p.stream_id_a, p.stream_id_b,
    p.platform_a, p.platform_b,
    p.platform_video_id_a, p.platform_video_id_b,
    p.title_a, p.title_b,
    p.channel_id_a, p.channel_id_b,
    p.display_name_a, p.display_name_b,
    p.avatar_url_a, p.avatar_url_b,
    p.twitch_handle_a, p.twitch_handle_b,
    p.game_canonical,
    p.has_mirror_marker
  FROM pairs p
  -- Not already mutually linked as collaborators (either direction).
  WHERE NOT EXISTS (
    SELECT 1 FROM stream_collaborator sca
    WHERE sca.stream_id = p.stream_id_a
      AND sca.matched_channel_id = p.channel_id_b
  )
  AND NOT EXISTS (
    SELECT 1 FROM stream_collaborator scb
    WHERE scb.stream_id = p.stream_id_b
      AND scb.matched_channel_id = p.channel_id_a
  )
  -- Not checked recently (12h dedupe window).
  AND NOT EXISTS (
    SELECT 1 FROM collab_vision_check cvc
    WHERE cvc.pair_key = p.pair_key
      AND cvc.checked_at > now() - interval '12 hours'
  )
  ORDER BY p.has_mirror_marker DESC, p.newest_start DESC
  LIMIT 20;
$$;
