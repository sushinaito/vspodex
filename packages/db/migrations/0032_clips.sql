-- 切り抜き / clips.
--
-- Licensed clip channels ("切り抜きチャンネル") and the clips they publish,
-- attributed back to the source stream. VSpo's guideline requires every clip
-- description to carry the source stream URL plus a project-issued 許諾番号,
-- which makes both attribution and licence verification deterministic — we
-- parse the source video id out of the description and join it against
-- `stream.platform_video_id` (stream_platform_video_unique) with zero API
-- calls. See docs/spec-clips-tab-2026-07-25.md.
--
-- Deliberately NOT reusing `channel` / `channel_platform_link`: those drive
-- the talent roster, /channels, favourites, the timetable and the poll loop.
-- ~200 clipper rows would leak into every one of those queries. This mirrors
-- the `external_streamer` review-queue pattern instead.
--
-- NOTE: this repo's migration tracking is known-broken (see 0030), so this
-- file is applied to production MANUALLY via the Supabase MCP, not via
-- `pnpm db migrate`. Committed here for schema parity and documentation.

-- ─────────────────────────────────────────────────────────────────────────────
-- clip_channel
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clip_channel (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform            platform NOT NULL DEFAULT 'youtube',
  platform_channel_id text NOT NULL,
  platform_handle     text,
  display_name        text,
  avatar_url          text,
  description         text,

  -- Most recently observed 許諾番号 and which agency's pattern matched it.
  -- The pattern registry lives in apps/worker/src/lib/clip-license.ts; the
  -- format is not published by any agency and was derived empirically.
  license_number      text,
  license_agency      text,
  -- Last time we saw a compliant upload. Goes stale when a licence lapses.
  license_verified_at timestamp with time zone,

  -- Authoritative language for the UI filter. Clip channels are near-always
  -- monolingual, so this is a channel-level property with an optional
  -- per-video override on clip_video.language.
  language            text,
  language_source     text,

  review_status       review_status NOT NULL DEFAULT 'pending',

  -- Cached at approval time so the 6-hourly poll skips its channels.list hop
  -- (saves 1 quota unit per channel per poll).
  uploads_playlist_id text,
  last_upload_at      timestamp with time zone,
  last_polled_at      timestamp with time zone,

  discovered_via      text,
  created_at          timestamp with time zone NOT NULL DEFAULT now(),
  updated_at          timestamp with time zone NOT NULL DEFAULT now(),

  CONSTRAINT clip_channel_language_check
    CHECK (language IS NULL OR language IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')),
  CONSTRAINT clip_channel_language_source_check
    CHECK (language_source IS NULL OR language_source IN ('metadata', 'heuristic', 'manual')),
  CONSTRAINT clip_channel_discovered_via_check
    CHECK (discovered_via IS NULL OR discovered_via IN ('search', 'manual', 'description-link'))
);

-- Plain (not lower()) unique: YouTube channel ids are case-sensitive
-- base64url. This matches channel_platform_link's own unique. lower() is used
-- only for the handle, where case genuinely doesn't identify.
CREATE UNIQUE INDEX IF NOT EXISTS clip_channel_platform_id_unique
  ON clip_channel (platform, platform_channel_id);

CREATE UNIQUE INDEX IF NOT EXISTS clip_channel_handle_unique
  ON clip_channel (platform, lower(platform_handle))
  WHERE platform_handle IS NOT NULL;

CREATE INDEX IF NOT EXISTS clip_channel_review_idx
  ON clip_channel (review_status, created_at DESC);

-- Poll picks the least-recently-polled approved channels first.
CREATE INDEX IF NOT EXISTS clip_channel_poll_idx
  ON clip_channel (last_polled_at NULLS FIRST)
  WHERE review_status = 'approved';

-- ─────────────────────────────────────────────────────────────────────────────
-- clip_video
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clip_video (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clip_channel_id          uuid NOT NULL REFERENCES clip_channel(id) ON DELETE cascade,
  platform                 platform NOT NULL DEFAULT 'youtube',
  platform_video_id        text NOT NULL,
  title                    text NOT NULL,
  description              text,
  thumbnail_url            text,
  duration_seconds         integer,
  -- Many 切り抜き channels are Shorts-first. There's no API flag for it;
  -- this is the ≤60s duration heuristic. Drives the 9:16 card treatment and
  -- the Shorts on/off filter.
  is_short                 boolean NOT NULL DEFAULT false,
  published_at             timestamp with time zone,

  -- Per-video override. NULL means "inherit clip_channel.language", which is
  -- the normal case.
  language                 text,

  -- ON DELETE set null, not cascade: losing the source stream row must not
  -- delete a clip that users may have favourited or playlisted.
  source_stream_id         uuid REFERENCES stream(id) ON DELETE set null,
  -- Kept even when no stream row exists — clips routinely reference streams
  -- older than our archive window.
  source_platform_video_id text,
  -- Denormalised host talent. Populated from the source stream, or from one
  -- videos.list on the source id when the stream predates our archive.
  source_channel_id        uuid REFERENCES channel(id) ON DELETE set null,

  license_number           text,
  attribution_method       text NOT NULL DEFAULT 'unresolved',
  status                   text NOT NULL DEFAULT 'visible',

  created_at               timestamp with time zone NOT NULL DEFAULT now(),
  updated_at               timestamp with time zone NOT NULL DEFAULT now(),

  CONSTRAINT clip_video_language_check
    CHECK (language IS NULL OR language IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')),
  CONSTRAINT clip_video_attribution_check
    CHECK (attribution_method IN ('description-link', 'manual', 'unresolved')),
  CONSTRAINT clip_video_status_check
    CHECK (status IN ('visible', 'hidden', 'pending')),
  CONSTRAINT clip_video_duration_check
    CHECK (duration_seconds IS NULL OR duration_seconds >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS clip_video_platform_video_unique
  ON clip_video (platform, platform_video_id);

-- The global /clips feed: WHERE status='visible' ORDER BY published_at DESC.
-- Without this every candidate index is prefixed by a source/channel column
-- and the feed has nothing to use.
CREATE INDEX IF NOT EXISTS clip_video_feed_idx
  ON clip_video (published_at DESC, id DESC)
  WHERE status = 'visible';

-- Watch page: clips of this stream.
CREATE INDEX IF NOT EXISTS clip_video_source_stream_idx
  ON clip_video (source_stream_id, published_at DESC)
  WHERE status = 'visible' AND source_stream_id IS NOT NULL;

-- Admin: everything one clipper has published.
CREATE INDEX IF NOT EXISTS clip_video_channel_idx
  ON clip_video (clip_channel_id, published_at DESC);

-- Re-attribution sweep: find clips whose source stream arrived after the clip.
CREATE INDEX IF NOT EXISTS clip_video_unresolved_idx
  ON clip_video (source_platform_video_id)
  WHERE source_stream_id IS NULL AND source_platform_video_id IS NOT NULL;

-- ─────────────────────────────────────────────────────────────────────────────
-- clip_video_talent
-- ─────────────────────────────────────────────────────────────────────────────
-- Which roster talents appear in a clip. Written at ingest from the source
-- stream's host plus its approved stream_collaborator matches.
--
-- Without this table, a clip of talent A guesting on talent B's stream has
-- source_channel_id = B and would never appear on A's channel tab.
--
-- published_at is denormalised so the per-talent tab can sort without joining
-- back to clip_video.

CREATE TABLE IF NOT EXISTS clip_video_talent (
  clip_video_id uuid NOT NULL REFERENCES clip_video(id) ON DELETE cascade,
  channel_id    uuid NOT NULL REFERENCES channel(id) ON DELETE cascade,
  -- true for the source stream's own channel, false for collaborators.
  is_primary    boolean NOT NULL DEFAULT false,
  published_at  timestamp with time zone,
  PRIMARY KEY (clip_video_id, channel_id)
);

CREATE INDEX IF NOT EXISTS clip_video_talent_channel_idx
  ON clip_video_talent (channel_id, published_at DESC);

-- ─────────────────────────────────────────────────────────────────────────────
-- User-scoped: favourites and blocklists
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS user_clip_favorite (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES user_profile(id) ON DELETE cascade,
  clip_video_id uuid NOT NULL REFERENCES clip_video(id) ON DELETE cascade,
  display_order integer NOT NULL DEFAULT 0,
  created_at    timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS user_clip_favorite_unique
  ON user_clip_favorite (user_id, clip_video_id);
CREATE INDEX IF NOT EXISTS user_clip_favorite_order_idx
  ON user_clip_favorite (user_id, display_order);

-- Hide one specific clip.
CREATE TABLE IF NOT EXISTS user_clip_block (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES user_profile(id) ON DELETE cascade,
  clip_video_id uuid NOT NULL REFERENCES clip_video(id) ON DELETE cascade,
  created_at    timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS user_clip_block_unique
  ON user_clip_block (user_id, clip_video_id);

-- Hide an entire clipper channel.
CREATE TABLE IF NOT EXISTS user_clip_channel_block (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES user_profile(id) ON DELETE cascade,
  clip_channel_id uuid NOT NULL REFERENCES clip_channel(id) ON DELETE cascade,
  created_at      timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS user_clip_channel_block_unique
  ON user_clip_channel_block (user_id, clip_channel_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- Playlists: extend the existing system rather than adding a parallel one
-- ─────────────────────────────────────────────────────────────────────────────
-- user_playlist_item_target_check is a strict two-way XOR over
-- (stream_id, performance_id). Adding clips makes it three-way. Rewriting a
-- check constraint is cheap while the feature ships and annoying later, so it
-- happens here even though nothing writes 'clip' playlists until phase 5.

ALTER TABLE user_playlist DROP CONSTRAINT IF EXISTS user_playlist_type_check;
ALTER TABLE user_playlist ADD CONSTRAINT user_playlist_type_check
  CHECK (playlist_type IN ('stream', 'music', 'clip'));

ALTER TABLE user_playlist_item
  ADD COLUMN IF NOT EXISTS clip_video_id uuid REFERENCES clip_video(id) ON DELETE cascade;

ALTER TABLE user_playlist_item DROP CONSTRAINT IF EXISTS user_playlist_item_target_check;
ALTER TABLE user_playlist_item ADD CONSTRAINT user_playlist_item_target_check
  CHECK (
    (stream_id IS NOT NULL)::int
  + (performance_id IS NOT NULL)::int
  + (clip_video_id IS NOT NULL)::int
  = 1
  );

CREATE UNIQUE INDEX IF NOT EXISTS user_playlist_item_clip_unique
  ON user_playlist_item (playlist_id, clip_video_id)
  WHERE clip_video_id IS NOT NULL;

-- ─────────────────────────────────────────────────────────────────────────────
-- RLS — deny-all, no policies
-- ─────────────────────────────────────────────────────────────────────────────
-- Same model as every other table in this DB (see 0002 and 0030): the Next.js
-- app and the worker read/write through Drizzle on the direct connection
-- (service-role / postgres, which BYPASSES RLS), and the browser only talks to
-- our Server Actions / Route Handlers, never to PostgREST. RLS with no
-- policies means PostgREST returns empty for anon/authenticated browsers while
-- server-side queries continue to work unchanged.
--
-- This matters more than usual here: three of these tables are user-scoped,
-- so leaving them exposed would leak one user's favourites and blocklists to
-- every other visitor.

ALTER TABLE public.clip_channel            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clip_video              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clip_video_talent       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_clip_favorite      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_clip_block         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_clip_channel_block ENABLE ROW LEVEL SECURITY;
