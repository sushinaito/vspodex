-- Chat ingestion (live + replay). Two new tables:
--
--   chat_event          — one row per persisted notable event.
--   chat_ingest_state   — one row per stream we've ingested chat for; runtime
--                         status + live-mode aggregates.
--
-- Filter rule: we do NOT store the full chat firehose. Persistence is gated to:
--   * superchats / super stickers (paid)
--   * messages pinned by mod / owner
--   * messages from the channel owner or a designated moderator
--   * messages from authors whose youtube_channel_id matches a row in our
--     `channel` table (the "another VSpo member commented" signal)
--
-- Member-only "green" messages are NOT persisted. Members-only STREAMS
-- (stream.is_members_only = true) are skipped entirely — anonymous masterchat
-- fetches return nothing for those.
--
-- See packages/db/src/schema.ts and apps/worker/src/lib/chat/ for the
-- canonical column comments and the ingest pipeline.

CREATE TABLE IF NOT EXISTS chat_event (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id               uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  -- YouTube/masterchat action id; unique per stream. Enables idempotent
  -- re-ingest (live → replay backfill writes the same id, ON CONFLICT skip).
  action_id               text NOT NULL,
  -- Priority-resolved event type (superchat > super_sticker > pinned >
  -- owner_message > moderator_message > roster_member_chat). See schema.ts.
  event_type              text NOT NULL,
  -- Author identity. author_channel_id is YouTube's external channel id;
  -- author_channel_uuid is non-NULL iff the chatter matches a row in our
  -- channel registry (drives the cross-member-appearance feature). The
  -- denormalization avoids a JOIN on the watch-page hot path.
  author_channel_id       text NOT NULL,
  author_display_name     text NOT NULL,
  author_photo_url        text,
  author_channel_uuid     uuid REFERENCES channel(id) ON DELETE SET NULL,
  is_owner                boolean NOT NULL DEFAULT false,
  is_moderator            boolean NOT NULL DEFAULT false,
  is_verified             boolean NOT NULL DEFAULT false,
  -- Message body. NULL for super_sticker events.
  message                 text,
  -- Superchat amount in micros of the ORIGINAL currency
  -- (e.g. 1.00 USD → 1_000_000). We do NOT normalize to USD; the watch
  -- page renders totals grouped by currency. bigint because JPY totals
  -- in micros can exceed int32 for big SCs.
  amount_micros           bigint,
  currency                text,
  -- YouTube SC tier background colour (#rrggbb). Drives chip styling.
  body_background_color   text,
  -- ts_emitted is when YouTube emitted the action. ts_offset_seconds is
  -- (ts_emitted - stream.actual_start_at) in seconds, computed at ingest
  -- and NULL until the stream's actual_start_at lands. Powers click-to-seek
  -- (?t=X) in the notable-events timeline.
  ts_emitted              timestamptz NOT NULL,
  ts_offset_seconds       integer,
  -- Full masterchat action, kept for future field extraction (sticker IDs,
  -- custom emoji, membership badge thumbnails, gradient colours, etc).
  raw_json                jsonb NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chat_event_event_type_check
    CHECK (event_type IN (
      'superchat',
      'super_sticker',
      'pinned',
      'owner_message',
      'moderator_message',
      'roster_member_chat'
    )),
  -- amount_micros and currency are paired-or-null.
  CONSTRAINT chat_event_sc_pair_check
    CHECK ((amount_micros IS NULL) = (currency IS NULL)),
  -- Only paid event types carry a SC amount.
  CONSTRAINT chat_event_sc_only_paid_check
    CHECK (
      amount_micros IS NULL
      OR event_type IN ('superchat', 'super_sticker')
    ),
  -- A roster_member_chat row is only persisted when the author IS in our
  -- roster — guards against bad inserts where the type was misapplied.
  CONSTRAINT chat_event_roster_chat_requires_match_check
    CHECK (
      event_type <> 'roster_member_chat'
      OR author_channel_uuid IS NOT NULL
    )
);
--> statement-breakpoint
-- Idempotent re-ingest: live and replay paths write the same action_id.
CREATE UNIQUE INDEX IF NOT EXISTS chat_event_stream_action_unique
  ON chat_event (stream_id, action_id);
--> statement-breakpoint
-- Watch-page timeline ordering.
CREATE INDEX IF NOT EXISTS chat_event_stream_ts_idx
  ON chat_event (stream_id, ts_emitted);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chat_event_stream_type_idx
  ON chat_event (stream_id, event_type);
--> statement-breakpoint
-- "Did any roster member appear in this stream?" — partial index for the
-- watch-page "VSpo member appeared" badge query.
CREATE INDEX IF NOT EXISTS chat_event_roster_appearances_idx
  ON chat_event (stream_id)
  WHERE author_channel_uuid IS NOT NULL;
--> statement-breakpoint
-- "Show all SCs / appearances by channel X" — for the channel-page UX.
CREATE INDEX IF NOT EXISTS chat_event_author_channel_idx
  ON chat_event (author_channel_uuid, ts_emitted DESC)
  WHERE author_channel_uuid IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS chat_ingest_state (
  stream_id                   uuid PRIMARY KEY REFERENCES stream(id) ON DELETE CASCADE,
  -- 'live'   = ingested while the stream was broadcasting.
  -- 'replay' = ingested from get_live_chat_replay after the stream ended.
  mode                        text NOT NULL,
  -- 'active'    = currently ingesting (live mode, connection open).
  -- 'completed' = ingest finished (stream ended for live; replay walk done).
  -- 'error'     = unrecoverable error mid-ingest; see error_message.
  -- 'skipped'   = stream was members-only / unavailable / unsupported.
  status                      text NOT NULL DEFAULT 'active',
  started_at                  timestamptz NOT NULL DEFAULT now(),
  ended_at                    timestamptz,
  -- Last masterchat event timestamp we processed. Helps diagnose gaps.
  last_event_ts               timestamptz,
  -- Aggregates computed from the firehose during LIVE ingest only.
  -- Replay backfill writes events but does NOT update these counters
  -- (merging across passes isn't worth the complexity).
  total_messages_seen         integer NOT NULL DEFAULT 0,
  unique_chatters_seen        integer NOT NULL DEFAULT 0,
  peak_messages_per_minute    integer NOT NULL DEFAULT 0,
  -- SC totals by currency. Updated in-place on each persisted SC/sticker
  -- event during live ingest. Shape: { "JPY": 45000000, "USD": 12000000 }
  -- where values are sums of amount_micros in the matching currency.
  sc_totals_by_currency       jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Count of chat_event rows we've written for this stream.
  events_persisted            integer NOT NULL DEFAULT 0,
  error_message               text,
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chat_ingest_state_mode_check
    CHECK (mode IN ('live', 'replay')),
  CONSTRAINT chat_ingest_state_status_check
    CHECK (status IN ('active', 'completed', 'error', 'skipped'))
);
--> statement-breakpoint
-- Live-ingest reconciliation: every poll tick lists active rows to decide
-- which streams need new connections opened or existing ones torn down.
CREATE INDEX IF NOT EXISTS chat_ingest_state_active_idx
  ON chat_ingest_state (updated_at DESC)
  WHERE status = 'active';
