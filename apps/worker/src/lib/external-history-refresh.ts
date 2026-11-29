import { sql, type DB, type NativeExternalHistory } from '@tsukimi/db';
import { youtubeAdapter } from '@tsukimi/platform';
import { admitYoutubeLiveRefresh, type NativeYouTubeLiveRefreshStore } from './youtube-live-refresh-budget';

let nextSweep = 0;
export function resetExternalHistoryRefresh() { nextSweep = 0; }
/** Finalize original YouTube broadcasts independently of the current channel.
 * Existing daemon only: one 24-video batch/20m (72 reads/day plus startup scans),
 * within two hours of an approved host ending; provider reservations use the
 * existing event allowance. A failed lookup never invents an end time. */
export async function refreshExternalHistory(database: DB | (NativeExternalHistory & NativeYouTubeLiveRefreshStore), signal: AbortSignal) {
  if (signal.aborted || Date.now() < nextSweep) return;
  nextSweep = Date.now() + 20 * 60_000;
  const claims = 'externalLiveStorage' in database ? await database.claimHistory() : await database.execute(sql`
    WITH due AS (
      SELECT b.id,CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END AS channel_id
      FROM external_stream b JOIN external_streamer x ON x.id=b.external_streamer_id
      WHERE b.platform='youtube' AND b.status IN ('live','scheduled') AND b.expires_at>now()
        AND x.review_status='approved' AND b.platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
        AND COALESCE(b.watch_status_checked_at,'-infinity')<=now()-interval '20 minutes'
        AND EXISTS(SELECT 1 FROM external_live_control WHERE enabled)
        AND EXISTS(SELECT 1 FROM stream h JOIN channel c ON c.id=h.channel_id
          JOIN stream_collaborator sc ON sc.stream_id=h.id AND sc.external_streamer_id=x.id
          WHERE h.status='ended' AND h.actual_end_at>now()-interval '2 hours' AND h.actual_end_at<=now()
            AND NOT h.is_hidden AND c.is_active AND c.review_status='approved' AND sc.review_status<>'rejected'
            AND (sc.external_youtube_stream_id=b.id OR b.detected_via_stream_id=h.id))
      ORDER BY b.watch_status_checked_at ASC NULLS FIRST,b.id LIMIT 24 FOR UPDATE OF b SKIP LOCKED
    ) UPDATE external_stream b SET watch_status_checked_at=now() FROM due WHERE b.id=due.id
      RETURNING b.id,b.platform_video_id,due.channel_id,b.watch_status_checked_at::text AS lease
  `) as Array<{ id: string; platform_video_id: string; channel_id: string | null; lease: string }>;
  for (const claim of claims) {
    if (signal.aborted || !/^UC[A-Za-z0-9_-]{22}$/.test(claim.channel_id ?? '')) continue;
    if (!(await admitYoutubeLiveRefresh(database, 1))) break;
    try {
      const streams = await youtubeAdapter.fetchStreamsByVideoIds([claim.platform_video_id], {
        signal: AbortSignal.any([signal,AbortSignal.timeout(5000)]),
        expectedChannelId: claim.channel_id!, requirePublicEmbedding:true,
      });
      const result = streams.find(s => s.platformVideoId===claim.platform_video_id && !s.isMembersOnly);
      if (!result || !['live','ended'].includes(result.status) || !result.actualStartAt) continue;
      if ('externalLiveStorage' in database) await database.finishHistory(claim,{status:result.status as 'live'|'ended',actualStartAt:result.actualStartAt,actualEndAt:result.actualEndAt});
      else await database.execute(sql`UPDATE external_stream b SET status=${result.status}::stream_status,
        actual_start_at=${result.actualStartAt.toISOString()}::timestamptz,
        actual_end_at=${result.actualEndAt?.toISOString() ?? null}::timestamptz,last_polled_at=now(),updated_at=now()
        WHERE b.id=${claim.id}::uuid AND b.watch_status_checked_at=${claim.lease}::text::timestamptz
          AND b.status IN ('live','scheduled') AND b.expires_at>now()
          AND EXISTS(SELECT 1 FROM external_live_control WHERE enabled)
          AND EXISTS(SELECT 1 FROM external_streamer x WHERE x.id=b.external_streamer_id AND x.review_status='approved'
            AND CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END=${claim.channel_id})`);
    } catch { /* retain evidence and the shared attempt cooldown */ }
  }
}
