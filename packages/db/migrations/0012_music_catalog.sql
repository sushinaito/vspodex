-- M9 (catalog): VSpo song discography.
--
-- Three tables sit on top of the existing channel/stream graph:
--
--   song          One row per unique composition (cover target or VSpo
--                 original). Decoupled from any specific recording so a
--                 popular song like "群青" is one row, with N performances
--                 from N members hanging off it.
--
--   performance   A specific recording / upload of a song by a primary VSpo
--                 channel. Unique per (platform, platform_video_id) — same
--                 row whether the source is a normal upload or a premiere.
--                 `source_stream_id` is non-null when the recording was first
--                 broadcast as a livestream/premiere; that lets us avoid
--                 re-classifying the same video twice and lets the UI link
--                 back to the live archive.
--
--   performance_performer   Many-to-many for collabs. The `primary_channel_id`
--                 on `performance` is one performer; this table adds
--                 secondaries (other vocalists, mix, video editor, …).
--
--   song_tag      Free-form tags for browse/filter (genre, season, anime
--                 tie-in). Owned by admins.
--
-- `song_id` and `performance.song_id` are nullable on purpose: the worker
-- classifier emits performances with `review_status='pending'` and no song
-- assigned. Admins resolve the song (pick existing or create) at review time.
--
-- Karaoke / utawaku streams are intentionally NOT classified by the worker —
-- they would explode into thousands of rows with no per-song timestamps. If
-- per-song karaoke set-lists become a goal later, that is a separate table.

CREATE TABLE IF NOT EXISTS song (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  canonical_title   text NOT NULL,
  romanized_title   text,
  -- Original songwriter / artist. NULL for VSpo originals where the member
  -- IS the original artist (use `is_vspo_original = true` for those).
  original_artist   text,
  song_type         text NOT NULL,
  release_year      integer,
  language          text,
  is_vspo_original  boolean NOT NULL DEFAULT false,
  -- Optional foreign IDs. JSONB to keep migrations cheap as we add providers.
  --   { "spotify": "...", "isrc": "...", "mb_recording_id": "..." }
  external_ids      jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes             text,
  created_at        timestamp with time zone NOT NULL DEFAULT now(),
  updated_at        timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT song_type_check CHECK (song_type IN ('cover', 'original', 'group_release')),
  CONSTRAINT song_release_year_check CHECK (release_year IS NULL OR (release_year BETWEEN 1900 AND 2100))
);

CREATE INDEX IF NOT EXISTS song_title_trgm_idx
  ON song USING gin (canonical_title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS song_type_idx
  ON song USING btree (song_type);

CREATE INDEX IF NOT EXISTS song_vspo_original_idx
  ON song USING btree (created_at)
  WHERE is_vspo_original = true;

CREATE TABLE IF NOT EXISTS performance (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- Nullable so the classifier can stage pending rows before a song is
  -- resolved. Approval flow assigns a song; deleting a song unsets the FK
  -- (the performance row stays as a candidate for re-classification).
  song_id             uuid REFERENCES song(id) ON DELETE set null,
  primary_channel_id  uuid NOT NULL REFERENCES channel(id) ON DELETE cascade,
  platform            platform NOT NULL,
  platform_video_id   text NOT NULL,
  performance_type    text NOT NULL,
  -- Exact upload title. Kept for search even after the song is normalized.
  title_raw           text NOT NULL,
  released_at         timestamp with time zone,
  duration_seconds    integer,
  thumbnail_url       text,
  -- True when the recording was first a livestream/premiere. `source_stream_id`
  -- gives the back-pointer; both columns let us classify uploads vs archives
  -- without a JOIN in hot queries.
  is_archived_stream  boolean NOT NULL DEFAULT false,
  source_stream_id    uuid REFERENCES stream(id) ON DELETE set null,
  is_active           boolean NOT NULL DEFAULT true,
  -- Reuses the existing review_status enum (pending|approved|rejected).
  review_status       review_status NOT NULL DEFAULT 'pending',
  -- 0..1 score from the classifier; null for manual entries.
  classifier_score    real,
  -- Short tag describing why the classifier matched, e.g.
  -- 'cover-utatte-mita' or 'mv-bracket'. Useful when tuning rules.
  classifier_reason   text,
  created_at          timestamp with time zone NOT NULL DEFAULT now(),
  updated_at          timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT performance_type_check CHECK (performance_type IN ('cover_video', 'mv', 'original', 'studio_release')),
  CONSTRAINT performance_score_check CHECK (classifier_score IS NULL OR (classifier_score BETWEEN 0 AND 1))
);

CREATE UNIQUE INDEX IF NOT EXISTS performance_platform_video_unique
  ON performance USING btree (platform, platform_video_id);

CREATE INDEX IF NOT EXISTS performance_song_idx
  ON performance USING btree (song_id);

CREATE INDEX IF NOT EXISTS performance_primary_channel_idx
  ON performance USING btree (primary_channel_id);

CREATE INDEX IF NOT EXISTS performance_released_idx
  ON performance USING btree (released_at DESC NULLS LAST)
  WHERE is_active = true AND review_status = 'approved';

-- Powers the admin review queue: only pending rows, newest first.
CREATE INDEX IF NOT EXISTS performance_pending_idx
  ON performance USING btree (created_at DESC)
  WHERE review_status = 'pending';

CREATE INDEX IF NOT EXISTS performance_title_trgm_idx
  ON performance USING gin (title_raw gin_trgm_ops);

CREATE TABLE IF NOT EXISTS performance_performer (
  performance_id  uuid NOT NULL REFERENCES performance(id) ON DELETE cascade,
  channel_id      uuid NOT NULL REFERENCES channel(id) ON DELETE cascade,
  role            text NOT NULL DEFAULT 'vocalist',
  PRIMARY KEY (performance_id, channel_id, role)
);

CREATE INDEX IF NOT EXISTS performance_performer_channel_idx
  ON performance_performer USING btree (channel_id);

CREATE TABLE IF NOT EXISTS song_tag (
  song_id  uuid NOT NULL REFERENCES song(id) ON DELETE cascade,
  tag      text NOT NULL,
  PRIMARY KEY (song_id, tag)
);

CREATE INDEX IF NOT EXISTS song_tag_tag_idx
  ON song_tag USING btree (tag);

ALTER TABLE public.song                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.performance           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.performance_performer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.song_tag              ENABLE ROW LEVEL SECURITY;
