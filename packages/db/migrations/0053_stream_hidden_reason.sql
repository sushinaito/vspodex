-- 0053: stream.hidden_reason — provenance for automatic hides.
--
-- Cleanup stamps youtube_no_show / twitch_schedule_placeholder / upstream_gone.
-- Ingest can then reverse only an automatic YouTube no-show when a future
-- reschedule or an archived broadcast proves the row should be visible,
-- without undoing a moderator hide (NULL reason).
--
-- Apply this file before deploying worker/web code that reads the column.
-- Safe to re-run.

ALTER TABLE public.stream
  ADD COLUMN IF NOT EXISTS hidden_reason text;
--> statement-breakpoint

ALTER TABLE public.stream
  DROP CONSTRAINT IF EXISTS stream_hidden_reason_check;
--> statement-breakpoint

ALTER TABLE public.stream
  ADD CONSTRAINT stream_hidden_reason_check
  CHECK (
    hidden_reason IS NULL
    OR hidden_reason IN ('youtube_no_show', 'twitch_schedule_placeholder', 'upstream_gone')
  );
--> statement-breakpoint

ALTER TABLE public.stream
  DROP CONSTRAINT IF EXISTS stream_hidden_reason_requires_hidden_check;
--> statement-breakpoint

ALTER TABLE public.stream
  ADD CONSTRAINT stream_hidden_reason_requires_hidden_check
  CHECK (hidden_reason IS NULL OR is_hidden = true);
