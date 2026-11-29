import { sql, WEBSUB_VERIFY_WINDOW_MS, YOUTUBE_WEBSUB_TOPIC_PREFIX } from '@tsukimi/db';

export const MAX_WEBSUB_RENEWALS_PER_PASS = 50;
export const WEBSUB_PASS_TIMEOUT_MS = 120_000;
export const WEBSUB_TRANSPORT_FAILURE_LIMIT = 3;
export const WEBSUB_RETRY_JITTER_MS = 10 * 60_000;

/** Shared ordering prevents clip backlog from taking priority over an expiring
 * talent lease, and NULL-first attempts prevent untouched channels starving.
 * Jitter only lengthens the shared verification/retry floor; never stamp future
 * attempt timestamps, which the callback uses as proof of a solicited request.
 */
export function renewalCandidates(now: Date, renewWindowMs: number, implausibleMs: number) {
  const cutoff = new Date(now.getTime() + renewWindowMs).toISOString();
  const implausible = new Date(now.getTime() + implausibleMs).toISOString();
  return sql`
    WITH eligible AS (
      SELECT 'youtube'::text AS kind,id,platform_channel_id,websub_expires_at,websub_subscribe_attempted_at
      FROM channel_platform_link WHERE platform='youtube'
      UNION ALL
      SELECT 'clips'::text AS kind,id,platform_channel_id,websub_expires_at,websub_subscribe_attempted_at
      FROM clip_channel WHERE platform='youtube' AND review_status='approved'
    )
    SELECT kind,id,platform_channel_id AS "platformChannelId"
    FROM eligible e
    WHERE (
      websub_expires_at IS NULL OR websub_expires_at < ${cutoff}::timestamptz
      OR websub_expires_at > ${implausible}::timestamptz
      OR NOT EXISTS (SELECT 1 FROM websub_subscription s
        WHERE s.callback_kind=e.kind AND s.platform_channel_id=e.platform_channel_id
          AND s.topic=(${YOUTUBE_WEBSUB_TOPIC_PREFIX} || e.platform_channel_id))
    ) AND (
      websub_subscribe_attempted_at IS NULL
      OR websub_subscribe_attempted_at + (
        ${WEBSUB_VERIFY_WINDOW_MS} + ((hashtext(id::text)::bigint & 2147483647) % ${WEBSUB_RETRY_JITTER_MS + 1})
      ) * interval '1 millisecond' < ${now.toISOString()}::timestamptz
    )
    ORDER BY CASE WHEN websub_expires_at > ${now.toISOString()}::timestamptz AND websub_expires_at < ${cutoff}::timestamptz THEN 0 ELSE 1 END,
      CASE WHEN websub_expires_at > ${now.toISOString()}::timestamptz AND websub_expires_at < ${cutoff}::timestamptz THEN websub_expires_at END ASC NULLS LAST,
      websub_subscribe_attempted_at ASC NULLS FIRST,kind,id
    LIMIT ${MAX_WEBSUB_RENEWALS_PER_PASS}
  `;
}
