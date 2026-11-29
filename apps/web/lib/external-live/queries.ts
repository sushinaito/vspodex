import {
  getDb,
  sql,
  externalLiveEnabled,
  withQueryAbort,
  withNativeStorageWork,
  NativeStorageUnavailableError,
  type SqlExecutor,
} from '@tsukimi/db';
import { currentNativeWebContext, getNativeWebStore } from '@/lib/db/native-web-context';
import { cupStartHosts } from '@/lib/campaigns/cup-start';
import { externalLiveSnapshotSchema, externalLiveInterestSchema, type ExternalLiveInterest, type ExternalLiveInterestReason, type ExternalLiveSnapshot } from './types';
import { createExternalLiveDispatcher } from './cache';
import { isPovIdentityRead } from './pov-read-exempt';
import { createD1ExternalLiveStore } from './d1-store';
import { EXTERNAL_LIVE_CHECK_MS, EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from './timing';

type ExternalLivePlatform = ExternalLiveSnapshot['platform'];
const NATIVE_STORAGE = 'native-web-d1';
/** `read` and `interest` as before; `cup-start` is interest carrying the
 * validated CR Cup hint (its own mode, never a trailing segment, so the
 * native storage suffix below keeps its position). */
type DispatchMode = 'read' | 'interest' | 'cup-start';

// PostgreSQL remains selected until full website cutover acceptance. A native
// request carries its storage identity in the key, so a snapshot cached from
// one database is never served to a request bound to another, while the token
// bucket stays one process-wide budget.
const dispatch = createExternalLiveDispatcher<ExternalLiveSnapshot | ExternalLiveInterest | null>((key: string) => {
  const [mode, id, platform, storage, ...namespace] = key.split(':');
  if (storage === undefined) {
    return mode === 'cup-start' ? queryInterest(id!, platform!, getDb(), { kind: 'cup-start' })
      : mode === 'interest' ? queryInterest(id!, platform!, getDb())
      : queryExternalLive(id!, platform!, getDb());
  }
  // In-flight requests for one identity share this load, so it owns its
  // lifetime instead of borrowing the first caller's; every store call inside
  // carries its own deadline.
  return withNativeStorageWork(async () => {
    const native = currentNativeWebContext();
    if (storage !== NATIVE_STORAGE || native?.options.namespace !== namespace.join(':')) {
      throw new NativeStorageUnavailableError('External live storage scope changed');
    }
    const store = getNativeWebStore(createD1ExternalLiveStore)!;
    return mode === 'read' ? queryNativeExternalLive(store, id!, platform as ExternalLivePlatform)
      : queryNativeInterest(store, id!, platform as ExternalLivePlatform, mode === 'cup-start' ? { kind: 'cup-start' } : undefined);
  });
}, Date.now, isPovIdentityRead);

function dispatchKey(mode: DispatchMode, id: string, platform: string): string {
  const native = currentNativeWebContext();
  const key = `${mode}:${id.toLowerCase()}:${platform}`;
  return native ? `${key}:${NATIVE_STORAGE}:${native.options.namespace}` : key;
}

/** Callers that hand in a PostgreSQL executor cannot run in a native request. */
function explicitExecutor(dbi: SqlExecutor): SqlExecutor {
  if (currentNativeWebContext()) {
    throw new NativeStorageUnavailableError('An explicit PostgreSQL executor is unavailable in a native web request');
  }
  return dbi;
}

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
    ? queryExternalLive(id, platform, explicitExecutor(dbi))
    : dispatch(dispatchKey('read', id, platform)) as Promise<ExternalLiveSnapshot | null>;
}

type ExternalLiveStore = ReturnType<typeof createD1ExternalLiveStore>;

function snapshotFromRow(row: Record<string, unknown> | null | undefined): ExternalLiveSnapshot | null {
  if (!row) return null;
  return externalLiveSnapshotSchema.parse({
    ...row,
    checkedAt: row.checkedAt
      ? new Date(String(row.checkedAt)).toISOString()
      : null,
  });
}

/** One read-only D1 statement; the row has the source row's shape. */
async function queryNativeExternalLive(
  store: ExternalLiveStore,
  id: string,
  platform: ExternalLivePlatform,
): Promise<ExternalLiveSnapshot | null> {
  return withQueryAbort(AbortSignal.timeout(5000), async () => snapshotFromRow(await store.snapshot(id, platform)));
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
    return snapshotFromRow(rows[0]);
  });
}

/** Interest shares the read throttle but never reuses a completed response.
 * A validated `reason` (the CR Cup cup-start window) runs its own bounded SQL
 * first; whatever it did not act on falls through to the ordinary interest,
 * so the hint is never more than a hint. */
export async function requestExternalLiveInterest(id: string, platform: string, dbi?: SqlExecutor, reason?: ExternalLiveInterestReason): Promise<ExternalLiveInterest | null> {
  if (!externalLiveEnabled() || !validExternalLiveParams(id, platform)) return null;
  return dbi ? queryInterest(id, platform, explicitExecutor(dbi), reason)
    : dispatch(dispatchKey(reason ? 'cup-start' : 'interest', id, platform)) as Promise<ExternalLiveInterest | null>;
}
/** The shared native queue admits (one atomic batch), then one read reports the
 * outcome. An unknown acknowledgement throws before that read; nothing retries.
 * A validated cup-start hint takes the native port of 0118 with the same static
 * hosts the PostgreSQL path sends (the native schema always has it, so there is
 * no missing-function latch); without hosts it is ordinary interest, as there. */
async function queryNativeInterest(store: ExternalLiveStore, id: string, platform: ExternalLivePlatform, reason?: ExternalLiveInterestReason): Promise<ExternalLiveInterest | null> {
  return withQueryAbort(AbortSignal.timeout(5000), async () => {
    const hosts = reason?.kind === 'cup-start' && platform === 'youtube' ? cupStartHosts(id) : null;
    const row = hosts ? await store.cupStartInterest(id, platform, hosts) : await store.interest(id, platform);
    return row ? externalLiveInterestSchema.parse(row) : null;
  });
}

/** Migration 0117 may not be applied yet: its function is then re-probed
 * every ten minutes and hints are answered on the ordinary floor meanwhile. */
let earlyUnavailableUntil = 0;
const EARLY_PROBE_MS = 10 * 60_000;
export function resetExternalLiveEarlyProbe(): void { earlyUnavailableUntil = 0; }
/** undefined_function, undefined_column, undefined_table (drizzle wraps the driver error as `cause`). */
const sqlState = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
const isMissingSql = (err: unknown) => {
  const code = sqlState(err) ?? sqlState((err as { cause?: unknown } | null)?.cause);
  return code !== undefined && ['42883', '42703', '42P01'].includes(code);
};
const earlyOutcome = (rows: unknown) =>
  externalLiveInterestSchema.shape.early.parse((rows as Array<{ early?: unknown }>)[0]?.early ?? undefined);

async function queryInterest(id: string, platform: string, dbi: SqlExecutor, reason?: ExternalLiveInterestReason): Promise<ExternalLiveInterest | null> {
  return withQueryAbort(AbortSignal.timeout(5000), async () => {
    let early: ExternalLiveInterest['early'];
    // The hosts come from static campaign config for an approved YouTube POV
    // identity; the day's first cup go-live is read from the database. Slugs
    // are [a-z0-9-]: one comma-joined text parameter (postgres.js sends a
    // one-element JS array as a bare string).
    const hosts = reason?.kind === 'cup-start' && platform === 'youtube' ? cupStartHosts(id) : null;
    if (hosts && Date.now() >= earlyUnavailableUntil) {
      try {
        early = earlyOutcome(await dbi.execute(sql`SELECT public.request_external_live_cup_start(${id}::uuid,${platform}::text,string_to_array(${hosts.slugs.join(',')}::text,','),${hosts.titlePattern}::text) AS early`));
      } catch (err) {
        if (!isMissingSql(err)) throw err;
        earlyUnavailableUntil = Date.now() + EARLY_PROBE_MS;
      }
    }
    // Separate statements are intentional: the result read must see the
    // admission's writes, not the older snapshot of a sibling CTE. All query
    // round trips are charged to the shared process budget before any starts.
    if (early !== 'opened') await dbi.execute(sql`SELECT public.request_external_live(${id}::uuid,${platform}::text)`);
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
    return rows[0] ? externalLiveInterestSchema.parse({ ...rows[0], ...(early ? { early } : {}) }) : null;
  });
}
