import {
  getDb,
  sql,
  externalLiveEnabled,
  withQueryAbort,
  type SqlExecutor,
} from '@tsukimi/db';
import { externalLiveSnapshotSchema, externalLiveInterestSchema, type ExternalLiveInterest, type ExternalLiveSnapshot } from './types';
import { createExternalLiveDispatcher } from './cache';
import { EXTERNAL_LIVE_CHECK_MS, EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from './timing';

const dispatch = createExternalLiveDispatcher<ExternalLiveSnapshot | ExternalLiveInterest | null>((key: string) => {
  const [mode, id, platform] = key.split(':');
  return mode === 'interest' ? queryInterest(id!, platform!, getDb())
    : queryExternalLive(id!, platform!, getDb());
});

export function validExternalLiveParams(id: string, platform: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    ) && ['youtube', 'twitch'].includes(platform)
  );
}

/** One compact query per CDN miss, no platform calls. Interest is refreshed
 * only for page demand, at most every twenty minutes per account. GET snapshots are read-only. */
export async function getExternalLive(
  id: string,
  platform: string,
  dbi?: SqlExecutor,
): Promise<ExternalLiveSnapshot | null> {
  if (!externalLiveEnabled() || !validExternalLiveParams(id, platform))
    return null;
  return dbi
    ? queryExternalLive(id, platform, dbi)
    : dispatch(`read:${id.toLowerCase()}:${platform}`) as Promise<ExternalLiveSnapshot | null>;
}

async function queryExternalLive(
  id: string,
  platform: string,
  dbi: SqlExecutor,
): Promise<ExternalLiveSnapshot | null> {
  return withQueryAbort(AbortSignal.timeout(5000), async () => {
    const rows = (await dbi.execute(sql`
      SELECT e.id,${platform}::text AS platform,left(a.account_key,256) AS "accountKey",left(COALESCE(e.display_name,e.raw_name),128) AS "displayName",
        ARRAY(SELECT p.platform FROM external_live_accounts(e.id) p) AS platforms,
        left(a.handle,128) AS handle,CASE WHEN octet_length(e.avatar_url)<=1024 THEN e.avatar_url END AS "avatarUrl",
        CASE WHEN e.platform::text=${platform} THEN CASE WHEN octet_length(e.channel_url)<=1024 THEN e.channel_url END
          ELSE CASE WHEN octet_length(e.secondary_channel_url)<=1024 THEN e.secondary_channel_url END END AS "channelUrl",
        CASE WHEN q.external_streamer_id IS NULL THEN 'checking'
          WHEN (q.state='live' AND b.id IS NULL) OR q.checked_at<now()-(CASE WHEN q.state='live'
            THEN ${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS}::double precision ELSE ${EXTERNAL_LIVE_CHECK_MS}::double precision END)*interval '1 millisecond'
            THEN 'unavailable' ELSE q.state END AS state,
        q.checked_at AS "checkedAt",COALESCE(q.revision,0)::text AS revision,
        CASE WHEN b.id IS NULL OR (b.platform='twitch' AND b.status='ended' AND b.platform_video_id=q.broadcast_id) THEN NULL ELSE jsonb_build_object('id',b.id,'videoId',b.platform_video_id,
          'title',left(b.title,256),'status',b.status,'thumbnailUrl',CASE WHEN octet_length(b.thumbnail_url)<=1024 THEN b.thumbnail_url END,
          'start',COALESCE(b.actual_start_at,b.scheduled_start_at)) END AS broadcast
      FROM external_streamer e CROSS JOIN LATERAL external_live_accounts(e.id) a
      LEFT JOIN external_streamer_live_state q ON q.external_streamer_id=e.id AND q.platform=a.platform AND q.account_key=a.account_key
      LEFT JOIN external_stream b ON b.id=q.current_stream_id AND b.external_streamer_id=e.id AND b.platform::text=a.platform
      WHERE e.id=${id}::uuid AND a.platform=${platform} AND e.review_status='approved'
      LIMIT 1
    `)) as unknown as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return externalLiveSnapshotSchema.parse({
      ...row,
      checkedAt: row.checkedAt
        ? new Date(String(row.checkedAt)).toISOString()
        : null,
    });
  });
}

/** Interest shares the read throttle but never reuses a completed response. */
export async function requestExternalLiveInterest(id: string, platform: string, dbi?: SqlExecutor): Promise<ExternalLiveInterest | null> {
  if (!externalLiveEnabled() || !validExternalLiveParams(id, platform)) return null;
  return dbi ? queryInterest(id, platform, dbi)
    : dispatch(`interest:${id.toLowerCase()}:${platform}`) as Promise<ExternalLiveInterest | null>;
}
async function queryInterest(id: string, platform: string, dbi: SqlExecutor): Promise<ExternalLiveInterest | null> {
  return withQueryAbort(AbortSignal.timeout(5000), async () => {
    // Separate statements are intentional: the result read must see the
    // admission's writes, not the older snapshot of a sibling CTE. Both query
    // round trips are charged to the shared process budget before either starts.
    await dbi.execute(sql`SELECT public.request_external_live(${id}::uuid,${platform}::text)`);
    const rows = await dbi.execute(sql`SELECT
      CASE WHEN NOT ctl.enabled OR q.account_key IS DISTINCT FROM a.account_key THEN 'unavailable'
        WHEN q.wanted_until>now() THEN 'queued' ELSE 'deferred' END AS status,
      CASE WHEN NOT ctl.enabled OR q.external_streamer_id IS NULL THEN 60 ELSE LEAST(1200,GREATEST(30,CEIL(EXTRACT(EPOCH FROM (
        GREATEST(q.requested_at,COALESCE(q.checked_at,'-infinity'),COALESCE(q.last_attempt_at,'-infinity'))
        +interval '20 minutes'-now()
      )))::integer)) END AS "retryAfterSeconds"
      FROM external_live_accounts(${id}::uuid) a CROSS JOIN external_live_control ctl
      LEFT JOIN external_streamer_live_state q ON q.external_streamer_id=${id}::uuid AND q.platform=a.platform
      WHERE a.platform=${platform} LIMIT 1`);
    return rows[0] ? externalLiveInterestSchema.parse(rows[0]) : null;
  });
}
