-- Time-series capture of `stream.concurrent_viewers` so the watch-page
-- monitor panel can draw a viewer line chart for a stream. The single
-- `stream.concurrent_viewers` integer gets OVERWRITTEN on every poll, so
-- without this table we can't reconstruct the curve after the fact.
--
-- Writes: the worker's `applyChannelSnapshot` (packages/db/src/ingest.ts)
-- inserts one row per polled live stream that reports a viewer count.
-- Poll cadence for live streams is ~30s, so a 4-hour stream produces
-- ~480 rows — small even before retention.
--
-- Reads: server component on /watch/[platform]/[videoId] queries the
-- series for the current stream, bucketed for chart display.

CREATE TABLE IF NOT EXISTS stream_viewer_snapshot (
  stream_id   uuid NOT NULL REFERENCES stream(id) ON DELETE cascade,
  sampled_at  timestamp with time zone NOT NULL DEFAULT now(),
  viewers     integer NOT NULL,
  PRIMARY KEY (stream_id, sampled_at),
  CONSTRAINT stream_viewer_snapshot_viewers_nonneg_check CHECK (viewers >= 0)
);

-- Chart query walks the rows for one stream in chronological order.
CREATE INDEX IF NOT EXISTS stream_viewer_snapshot_stream_idx
  ON stream_viewer_snapshot (stream_id, sampled_at);
