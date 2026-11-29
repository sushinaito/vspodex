-- 0055: stream.hidden_reason = 'manual_unhide' — make a human un-hide durable.
--
-- 0053 gave automatic hides provenance so ingest can reverse only its own
-- decision. It left a human un-hide indistinguishable from a never-hidden row:
-- both are `is_hidden = false, hidden_reason IS NULL`. The 15-minute cleanup
-- sweep (`retireStaleAutoHides`) hides every visible `scheduled` row past its
-- no-show / placeholder window, so an admin un-hide of such a row was re-hidden
-- on the next tick, with no error and no trace on the admin side.
--
-- `setStreamHiddenAction` now stamps `manual_unhide` on un-hide, and the sweep
-- only touches rows whose reason is NULL. 0053's `hidden_reason IS NULL OR
-- is_hidden = true` constraint could not represent that state, so it is
-- replaced by one that ties each value to the visibility it describes: the
-- automatic reasons require a hidden row, `manual_unhide` a visible one.
--
-- Apply this file BEFORE releasing web code that writes `manual_unhide`; on the
-- 0053 shape that write is a 23514 check violation. Safe to re-run.

ALTER TABLE public.stream
  DROP CONSTRAINT IF EXISTS stream_hidden_reason_check;
--> statement-breakpoint

ALTER TABLE public.stream
  ADD CONSTRAINT stream_hidden_reason_check
  CHECK (
    hidden_reason IS NULL
    OR hidden_reason IN (
      'youtube_no_show',
      'twitch_schedule_placeholder',
      'upstream_gone',
      'manual_unhide'
    )
  );
--> statement-breakpoint

ALTER TABLE public.stream
  DROP CONSTRAINT IF EXISTS stream_hidden_reason_requires_hidden_check;
--> statement-breakpoint

ALTER TABLE public.stream
  DROP CONSTRAINT IF EXISTS stream_hidden_reason_state_check;
--> statement-breakpoint

ALTER TABLE public.stream
  ADD CONSTRAINT stream_hidden_reason_state_check
  CHECK (
    hidden_reason IS NULL
    OR (hidden_reason = 'manual_unhide') = (is_hidden = false)
  );
