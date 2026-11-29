-- Data cleanup: reject `external_streamer` rows that are actually a host
-- channel's own sub/archive account, not an external collaborator.
--
-- The regex in apps/worker/src/lib/extract-external-streamers.ts captured
-- handles like `@AizawaEma_sub` from the host's description, and the roster
-- filter (exact-match on `channel_platform_link.platform_handle`) didn't
-- recognise them as the host since they aren't registered under the host's
-- channel row. The forward fix lands a host-stem prefix filter alongside
-- this cleanup; the rows below are the ones already polluting production
-- watch pages today.
--
-- Setting `review_status='rejected'` is enough to hide the chip without
-- losing the audit trail — `getStreamCollaborators` LEFT JOINs
-- `external_streamer ON review_status='approved'` and drops the chip when
-- that join misses. The matching `stream_collaborator` rows can stay so the
-- admin queue still reflects what was extracted.

UPDATE external_streamer
SET review_status = 'rejected',
    updated_at = now()
WHERE id IN (
  -- Aizawa Ema's twitch-archive YouTube channel — see 6sFqNQ0tkf8 etc.
  '7469cba5-0c51-4e9d-9b83-65de730ec5da',
  -- Tachibana Hinano alt YouTube channel ID
  'a3a034cb-fd3c-4eb2-89e8-00611c138ae0',
  -- Kaminari Qpi alt YouTube channel ID
  'b53ec66b-c470-4995-9ce6-eba3ec2e2111'
)
AND review_status <> 'rejected';
