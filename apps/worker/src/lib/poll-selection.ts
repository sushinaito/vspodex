import { sql, type Platform, type SqlExecutor } from '@tsukimi/db';

interface PollCandidate {
  link_id: string;
  channel_id: string;
  platform: Platform;
  platform_channel_id: string;
  last_polled_at: Date | null;
  poll_interval_seconds: number;
  due_count: number;
}

/** Rank the existing due queue before applying the YouTube allowance. Every
 * approved channel remains eligible for discovery; Twitch spends no YT credit.
 * Deferred links retain their timestamps and therefore their place in line.
 */
export async function selectPollCandidates(
  dbi: SqlExecutor,
  { batch, youtubeLimit }: { batch: number; youtubeLimit: number },
): Promise<PollCandidate[]> {
  return dbi.execute(sql`
    WITH due AS (
      SELECT cpl.id AS link_id, cpl.channel_id, cpl.platform,
        cpl.platform_channel_id, cpl.last_polled_at, cpl.poll_interval_seconds,
        row_number() OVER (PARTITION BY cpl.platform ORDER BY cpl.last_polled_at NULLS FIRST, cpl.id) AS platform_rank
      FROM channel_platform_link cpl
      JOIN channel c ON c.id = cpl.channel_id
      WHERE c.is_active = true AND c.review_status = 'approved'
        AND (cpl.last_polled_at IS NULL
          OR cpl.last_polled_at < now() - (cpl.poll_interval_seconds || ' seconds')::interval)
    )
    SELECT link_id, channel_id, platform, platform_channel_id, last_polled_at,
      poll_interval_seconds, (count(*) OVER())::int AS due_count
    FROM due WHERE platform <> 'youtube' OR platform_rank <= ${youtubeLimit}
    ORDER BY last_polled_at NULLS FIRST, link_id
    LIMIT ${batch}
  `);
}
