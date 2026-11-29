-- Data cleanup: reject `external_streamer` rows that duplicate an active
-- roster member (same platform_handle OR same platform_channel_id under
-- the same platform).
--
-- These rows leak into the chip strip on third-party watch pages even
-- though the same person already has a proper roster entry — typically
-- they were created before the talent's `channel_platform_link` was
-- seeded, so the regex extractor's exact-match filter (the bare
-- `rosterHandleSet.has(lower)` check in extract-external-streamers.ts)
-- didn't catch them at insert time. Once the platform_link is added the
-- forward path is correctly gated; this migration cleans up the existing
-- pollution.
--
-- Idempotent — re-runs are no-ops because the predicate filters out
-- already-rejected rows.

UPDATE external_streamer es
SET review_status = 'rejected',
    updated_at = now()
FROM channel_platform_link cpl
JOIN channel c ON c.id = cpl.channel_id AND c.is_active = true
WHERE cpl.platform::text = es.platform::text
  AND es.review_status <> 'rejected'
  AND (
    -- handle match (strip a leading "@" from the stored cpl handle)
    (
      es.platform_handle IS NOT NULL
      AND LOWER(REGEXP_REPLACE(cpl.platform_handle, '^@', '')) = LOWER(es.platform_handle)
    )
    OR
    -- legacy UC channel id match
    (
      es.platform_channel_id IS NOT NULL
      AND LOWER(cpl.platform_channel_id) = LOWER(es.platform_channel_id)
    )
  );
