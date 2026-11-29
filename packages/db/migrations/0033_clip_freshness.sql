-- Clip ingest freshness: RSS sweep + WebSub push.
--
-- 0032 shipped clips with a 6-hourly `playlistItems.list` sweep, on the
-- argument that clips appear ≥1h after a stream ends so push latency buys
-- nothing. That was a category error: it conflated when a clip is CREATED
-- with how fast we INGEST it. Those add — a 6-hourly poll means a viewer sees
-- a clip ~4h after the source stream on average, 7h+ worst case.
--
-- The replacement is two cheap layers plus the existing deep sweep:
--
--   1. WebSub push (0 quota, seconds) — primary. YouTube's PubSubHubbub feed
--      fires on upload AND on description edits, so it also delivers the
--      licence-revocation signal for free.
--   2. A 30-minute RSS sweep (0 quota) — the guarantee layer. YouTube's
--      /feeds/videos.xml returns the FULL <media:description>, which is
--      everything the 許諾番号 parser needs, so this bounds worst-case
--      latency to ~30 min even when a push is dropped, without spending a
--      single API unit.
--   3. The existing playlistItems sweep, demoted to daily — deep 50-entry
--      walk for licence recheck and orphan re-attribution.
--
-- NOTE: applied to production MANUALLY via the Supabase MCP (this repo's
-- Drizzle migration tracking is known-broken — see 0030).

-- ─────────────────────────────────────────────────────────────────────────────
-- WebSub, mirroring channel_platform_link's two-column protocol
-- ─────────────────────────────────────────────────────────────────────────────
-- websub_subscribe_attempted_at is written by the renewer on every POST it
-- sends; websub_expires_at ONLY by the callback's verified GET. Keeping them
-- separate is what stops the renewer from believing a lease the hub never
-- granted (see migration 0005 for the drift this fixed on talent channels).

ALTER TABLE clip_channel
  ADD COLUMN IF NOT EXISTS websub_expires_at           timestamp with time zone,
  ADD COLUMN IF NOT EXISTS websub_subscribe_attempted_at timestamp with time zone;

-- ─────────────────────────────────────────────────────────────────────────────
-- RSS sweep state
-- ─────────────────────────────────────────────────────────────────────────────
-- Only a timestamp, deliberately. Conditional GET was drafted here and then
-- removed: measured against the live endpoint, YouTube's feed returns NEITHER
-- `ETag` NOR `Last-Modified`, only `cache-control: public, max-age=900`. An
-- If-None-Match handshake is therefore impossible, and etag columns would have
-- been storage for a code path that can never fire.

ALTER TABLE clip_channel
  ADD COLUMN IF NOT EXISTS last_rss_polled_at timestamp with time zone;

-- Sweep order: least-recently-swept first, so a run cut short still makes
-- progress across the whole roster.
CREATE INDEX IF NOT EXISTS clip_channel_rss_sweep_idx
  ON clip_channel (last_rss_polled_at NULLS FIRST)
  WHERE review_status = 'approved';

-- Renewal scan: leases missing or expiring soon.
CREATE INDEX IF NOT EXISTS clip_channel_websub_idx
  ON clip_channel (websub_expires_at NULLS FIRST)
  WHERE review_status = 'approved';
