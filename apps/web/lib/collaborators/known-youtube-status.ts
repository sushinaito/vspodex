import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1KnownYouTubeStatusStore } from './d1-known-youtube-status-store';
import { getDb, sql, externalLiveEnabled, currentQueryAbortSignal, executeYouTubeCommit } from '@tsukimi/db';
import { resolveYouTubeDailyQuotaLimit, admissionStartedAt, YouTubeDispatchAuthorization,
  YouTubeClient, type YouTubeAdmissionReceipt } from '@tsukimi/platform';
import { z } from 'zod';

const responseSchema = z.object({ items: z.array(z.object({
  id: z.string(),
  snippet: z.object({ channelId: z.string(), liveBroadcastContent: z.string() }),
  status: z.object({ privacyStatus: z.string(), embeddable: z.boolean() }),
  liveStreamingDetails: z.object({
    actualStartTime: z.string().datetime().optional(),
    actualEndTime: z.string().datetime().optional(),
  }).optional(),
})).max(24) });
const youtubeVideoId = /^[A-Za-z0-9_-]{11}$/;
let keyIndex = 0;
type Claim = { id: string; video_id: string; channel_id: string; checked_at: string };

/** Resolve only already-confirmed waiting rooms, directly from a watch request.
 * The DB claim shares the cooldown and daily budget across viewers/instances.
 * Never infer live from PLAYING: a VOD can play too. Never discover a channel. */
export async function refreshKnownYoutubeStatus(
  hostId: string,
  onReadBytes?: (bytes: number) => void,
) {
  await refreshFromClaims(
    'host', hostId,
    (apiKey) => sql`
      SELECT claim_watch_youtube_status_v2(${hostId}::uuid,${apiKey.slice(-6)},
        ${resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT)}::integer) AS claim
    `,
    onReadBytes,
  );
}

/** End or promote the YouTube temp page being watched, without a live host.
 * Host-chip scheduled→live stays on {@link refreshKnownYoutubeStatus}. */
export async function refreshKnownYoutubeVideoStatus(
  videoId: string,
  onReadBytes?: (bytes: number) => void,
): Promise<boolean> {
  if (!youtubeVideoId.test(videoId)) return false;
  return refreshFromClaims(
    'video', videoId,
    (apiKey) => sql`
      SELECT claim_watch_youtube_video_status_v2(${videoId},${apiKey.slice(-6)},
        ${resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT)}::integer) AS claim
    `,
    onReadBytes,
  );
}

async function refreshFromClaims(
  kind: 'host' | 'video', identity: string,
  claimSql: (apiKey: string) => ReturnType<typeof sql>,
  onReadBytes?: (bytes: number) => void,
): Promise<boolean> {
  const keys = (process.env.YOUTUBE_API_KEYS ?? process.env.YOUTUBE_API_KEY ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (!keys.length) return false;
  const apiKey = keys[keyIndex++ % keys.length]!;
  const native = getNativeWebStore(createD1KnownYouTubeStatusStore);
  const db = native ? null : getDb();
  let claims: Claim[];
  let wireBytes=0;
  let authorization: YouTubeDispatchAuthorization;
  const started = admissionStartedAt();
  try {
    const rows = native ? [{ claim: await native.claim(kind, identity, apiKey.slice(-6), resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT)) }] : await executeYouTubeCommit(() => db!, claimSql(apiKey), 1000);
    wireBytes=Buffer.byteLength(JSON.stringify(rows));
    const claim = rows[0]?.claim as { permit: YouTubeAdmissionReceipt; work: Claim[] } | null;
    if (!claim?.work?.length) { onReadBytes?.(wireBytes); return false; }
    claims = claim.work;
    authorization = new YouTubeDispatchAuthorization(claim.permit, started);
  } catch {
    // Missing migration, quota uncertainty or lock contention cannot break playback.
    return false;
  }
  onReadBytes?.(wireBytes);
  if (!claims.length) return false;

  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  url.search = new URLSearchParams({
    key: apiKey, id: claims.map((c) => c.video_id).join(','),
    part: 'snippet,status,liveStreamingDetails',
    fields: 'items(id,snippet(channelId,liveBroadcastContent),status(privacyStatus,embeddable),liveStreamingDetails(actualStartTime,actualEndTime))',
  }).toString();
  let changedBytes = 0;
  let changedCount = 0;
  try {
    // One attempt, already charged by the claim. No singleton quota listener:
    // recording again here would double count; failed calls keep their charge.
    const owner = currentQueryAbortSignal();
    const timeout = owner ? AbortSignal.any([owner, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000);
    const client = new YouTubeClient({ apiKeys: [apiKey], requireAdmission: true, requestTimeoutMs: 2000, maxResponseBytes: 32768 });
    const body = await client.callJson(url, 'videos.list', timeout, authorization);
    if (Buffer.byteLength(JSON.stringify(body))>32_768) return false;
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) return false;
    const transitions = parsed.data.items.flatMap((video) => {
      const claim = claims.find((c) => c.video_id===video.id && c.channel_id===video.snippet.channelId);
      const live = video.liveStreamingDetails;
      if (!claim || !live?.actualStartTime || video.status.privacyStatus!=='public'
        || !video.status.embeddable) return [];
      const status = live.actualEndTime ? 'ended' : video.snippet.liveBroadcastContent==='live' ? 'live' : null;
      if (!status) return [];
      return [{ claim, status, start: live.actualStartTime, end: live.actualEndTime ?? null }];
    });
    if (!transitions.length) return false;
    const values = sql.join(transitions.map(({ claim, status, start, end }) => sql`
      -- Keep the lease token as text on the wire: postgres.js converts a
      -- timestamptz parameter through Date and would discard microseconds.
      (${claim.id}::uuid,${claim.video_id},${claim.channel_id},${claim.checked_at}::text::timestamptz,
       ${status}::stream_status,${start}::timestamptz,${end}::timestamptz)
    `), sql`, `);
    const changed = native ? await native.apply(transitions, externalLiveEnabled()) : await executeYouTubeCommit(() => db!, sql`
      UPDATE external_stream es SET status=v.status,actual_start_at=v.started,
        actual_end_at=v.ended,updated_at=now(),last_polled_at=${externalLiveEnabled() ? sql`now()` : sql`es.last_polled_at`},
        expires_at=CASE WHEN v.ended IS NOT NULL THEN v.ended+interval '24 hours'
          ELSE GREATEST(es.expires_at,v.started+interval '36 hours') END
      FROM (VALUES ${values}) AS v(id,video_id,channel_id,checked_at,status,started,ended)
      WHERE es.id=v.id AND es.platform='youtube' AND es.platform_video_id=v.video_id
        AND es.watch_status_checked_at=v.checked_at
        AND es.expires_at>now()
        AND (
          (es.status='scheduled' AND v.status IN ('live','ended'))
          OR (es.status='live' AND v.status IN ('live','ended'))
        )
        AND EXISTS(SELECT 1 FROM external_streamer x
          WHERE x.id=es.external_streamer_id AND x.review_status='approved'
            AND CASE WHEN x.platform='youtube' THEN x.platform_channel_id
              WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END=v.channel_id)
      RETURNING es.id
    `, 3000);
    changedCount = changed.length;
    changedBytes = Buffer.byteLength(JSON.stringify(changed));
  } catch {
    // Keep the last known metadata. No fabricated offline/live state on failure.
    return false;
  }
  // Let the outer response's byte guard propagate rather than swallowing it
  // in the optional provider failure boundary.
  onReadBytes?.(changedBytes);
  return changedCount > 0;
}
