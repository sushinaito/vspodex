import type {NativeExternalLiveQueue,NativeExternalLiveFinisher,NativeExternalLiveCupWindows} from './external-live-store';
import type { DB, SqlExecutor } from './index';
import { sql } from 'drizzle-orm';
import type { Platform, PlatformStream } from '@tsukimi/platform';
import { withQueryDeadline } from './query-deadline';

export const externalLiveEnabled = () =>
  process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1';
export const EXTERNAL_LIVE_FRESH_MS = 20 * 60_000;
export interface PendingExternalArchive {
  streamId: string;
  broadcastId: string;
  expiresAt: string;
}
export interface ExternalLiveClaim {
  external_streamer_id: string;
  platform: Platform;
  account_key: string;
  lease_token: string;
  revision: string | number;
  handle: string | null;
  current_stream_id: string | null;
  broadcast_id: string | null;
  archive_pending: boolean;
  has_pending_archives: boolean;
  viewer_only: boolean;
  /** Archive companion purpose; may still require viewer admission too. */
  archive_only: boolean;
  video_id: string | null;
  broadcast_status: string | null;
}

/** No provider I/O. Coalesces classifier, reviewer and viewed-page demand. */
export async function requestExternalLive(
  dbi: SqlExecutor | NativeExternalLiveQueue,
  person: string,
  platform: Platform | null = null,
) {
  if('externalLiveStorage' in dbi) return dbi.request(person,platform);
  await dbi.execute(
    sql`SELECT public.request_external_live_event(${person}::uuid,${platform}::text)`,
  );
}

/** One short atomic claim; the lease is never held as a database transaction. */
export async function claimExternalLive(
  dbi: SqlExecutor | NativeExternalLiveQueue,
  platform: Platform,
): Promise<ExternalLiveClaim[]> {
  if('externalLiveStorage' in dbi) return dbi.claim(platform);
  // A page visit cannot renew event priority. Archive recovery keeps priority
  // only when the original broadcast is bound to a persisted approved host.
  const archiveEvent = sql`(q.platform='twitch' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(q.pending_archives) w
    JOIN stream_collaborator sc ON sc.external_streamer_id=q.external_streamer_id
      AND sc.external_twitch_stream_id=(w->>'streamId')::uuid
    JOIN stream h ON h.id=sc.stream_id JOIN channel c ON c.id=h.channel_id
    WHERE (w->>'expiresAt')::timestamptz>now() AND sc.review_status<>'rejected'
      AND NOT h.is_hidden AND c.is_active AND c.review_status='approved'
  ))`;
  return (await dbi.execute(sql`
    WITH due AS (
      SELECT q.external_streamer_id,q.platform,
        -- One tier owns selection and admission; lower-tier interest cannot
        -- reorder already-trusted work ahead of an older due deadline.
        CASE WHEN COALESCE((q.event_until>now() OR EXISTS(SELECT 1 FROM stream_collaborator sc JOIN stream s ON s.id=sc.stream_id JOIN channel c ON c.id=s.channel_id WHERE sc.external_streamer_id=q.external_streamer_id AND sc.review_status<>'rejected' AND s.status='live' AND NOT s.is_hidden AND c.is_active AND c.review_status='approved')),false) THEN 0
          WHEN ${archiveEvent} THEN 1
          WHEN q.wanted_until>now() THEN 2 ELSE 3 END AS priority
      FROM external_streamer_live_state q
      CROSS JOIN LATERAL external_live_accounts(q.external_streamer_id) a
      WHERE a.platform=q.platform AND a.account_key=q.account_key AND q.platform=${platform}
        AND EXISTS(SELECT 1 FROM external_live_control WHERE enabled)
        AND q.next_check_at<=now() AND (q.lease_until IS NULL OR q.lease_until<now())
        AND (q.wanted_until>now() OR (q.platform='twitch' AND EXISTS(
          SELECT 1 FROM jsonb_array_elements(q.pending_archives) w WHERE (w->>'expiresAt')::timestamptz>now())) OR EXISTS(
          SELECT 1 FROM stream_collaborator sc JOIN stream s ON s.id=sc.stream_id
          JOIN channel c ON c.id=s.channel_id
          WHERE sc.external_streamer_id=q.external_streamer_id AND sc.review_status<>'rejected'
            AND s.status='live' AND NOT s.is_hidden AND c.is_active AND c.review_status='approved'))
      -- Active/event, trusted archive, current viewer, viewer archive. YouTube
      -- eligibility admits only tiers 0/2, preserving its existing order.
      -- Eight YouTube claims per 30 s pass: the 25 scheduled CR Cup accounts on
      -- a 3-minute cadence need about eight checks a minute (0118).
      ORDER BY priority,q.next_check_at,q.external_streamer_id
      LIMIT ${platform === 'twitch' ? 25 : 8} FOR UPDATE OF q SKIP LOCKED
    ), claimed AS (
      UPDATE external_streamer_live_state q SET lease_token=gen_random_uuid(),lease_until=now()+interval '3 minutes',last_attempt_at=now()
      FROM due WHERE q.external_streamer_id=due.external_streamer_id AND q.platform=due.platform
      RETURNING q.external_streamer_id,q.platform,q.account_key,q.lease_token,q.revision,due.priority>=2 AS viewer_only,
        due.priority IN (1,3) AS archive_only,
        q.current_stream_id,q.broadcast_id,q.archive_pending,
        EXISTS(SELECT 1 FROM jsonb_array_elements(q.pending_archives) w WHERE (w->>'expiresAt')::timestamptz>now()) AS has_pending_archives
    ) SELECT c.*,a.handle,b.platform_video_id AS video_id,b.status::text AS broadcast_status
      FROM claimed c CROSS JOIN LATERAL external_live_accounts(c.external_streamer_id) a
      LEFT JOIN external_stream b ON b.id=c.current_stream_id
      WHERE a.platform=c.platform AND a.account_key=c.account_key
      ORDER BY c.viewer_only,c.archive_only,c.external_streamer_id
  `)) as unknown as ExternalLiveClaim[];
}

export type TwitchReservation = 'admitted' | 'total' | 'viewer' | 'archive' | 'disabled' | 'invalid';
/** Reserve before dispatch; subsets are atomic parts of the same daily total. */
export async function reserveExternalTwitch(
  dbi: SqlExecutor | NativeExternalLiveQueue,
  options: { viewer: boolean; archive: boolean },
): Promise<TwitchReservation> {
  if ('externalLiveStorage' in dbi) return dbi.reserveTwitch(options);
  const rows = await dbi.execute(sql`SELECT reserve_external_twitch(4,${options.viewer},${options.archive}) AS reason`);
  const reason = rows[0]?.reason;
  if (!['admitted','total','viewer','archive','disabled','invalid'].includes(String(reason)))
    throw new Error('Invalid Twitch admission result');
  return reason as TwitchReservation;
}

/** Compatibility helper for callers which only need a boolean live admission. */
export async function admitExternalTwitch(dbi: SqlExecutor | NativeExternalLiveQueue, units = 4, viewer = false): Promise<boolean> {
  if (units !== 4) throw new RangeError('Invalid Twitch reservation');
  return await reserveExternalTwitch(dbi,{viewer,archive:false}) === 'admitted';
}

export type ExternalLiveResult =
  | { streams: PlatformStream[]; observedAt: Date; archiveChecked?: boolean }
  | { unavailable: true }
  | { deferred: true };

/** The only resolver commit boundary. Reject stale leases AND newer evidence.
 * No network calls occur in this transaction. Legacy observations increment
 * revision, so a slow resolver cannot undo a correction made during its fetch. */
export async function finishExternalLive(
  dbi: DB | NativeExternalLiveFinisher,
  claim: ExternalLiveClaim,
  result: ExternalLiveResult,
): Promise<boolean> {
  if('externalLiveStorage' in dbi) return dbi.finish(claim,result);
  return dbi.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
    await tx.execute(sql`SET LOCAL lock_timeout='1s'`);
    const locked = await tx.execute(sql`
      SELECT q.current_stream_id,q.broadcast_id,q.archive_pending,CASE WHEN ${'unavailable' in result || 'deferred' in result} THEN '[]'::jsonb ELSE q.pending_archives END AS pending_archives,b.platform_video_id,b.actual_start_at,
        b.detected_via_stream_id,b.status AS broadcast_status
      FROM external_streamer_live_state q
      CROSS JOIN LATERAL external_live_accounts(q.external_streamer_id) a
      LEFT JOIN external_stream b ON b.id=q.current_stream_id
      WHERE q.external_streamer_id=${claim.external_streamer_id}::uuid AND q.platform=${claim.platform}
        AND q.account_key=${claim.account_key} AND a.platform=q.platform AND a.account_key=q.account_key
        AND q.lease_token=${claim.lease_token}::uuid AND q.lease_until>now()
        AND q.revision=${claim.revision}::bigint
        AND EXISTS(SELECT 1 FROM external_live_control WHERE enabled)
      FOR UPDATE OF q
    `);
    if (!locked.length) {
      await tx.execute(sql`UPDATE external_streamer_live_state SET lease_token=NULL,lease_until=NULL
        WHERE external_streamer_id=${claim.external_streamer_id}::uuid AND platform=${claim.platform}
          AND lease_token=${claim.lease_token}::uuid`);
      return false;
    }
    if ('unavailable' in result || 'deferred' in result) {
      // No admission means no new provider evidence. Keep the real state/time;
      // failures is the existing unsuccessful-attempt backoff, not an error tally.
      await tx.execute(sql`UPDATE external_streamer_live_state SET state=CASE WHEN ${'deferred' in result} THEN state ELSE 'unavailable' END,
        failures=LEAST(failures+1,100),revision=revision+1,lease_token=NULL,lease_until=NULL,
        next_check_at=now()+interval '20 minutes'
        WHERE external_streamer_id=${claim.external_streamer_id}::uuid AND platform=${claim.platform}`);
      return true;
    }
    if (
      !Number.isFinite(result.observedAt.getTime()) ||
      Math.abs(Date.now() - result.observedAt.getTime()) > 60_000
    ) {
      throw new Error('External live observation is not current');
    }
    const live = result.streams
      .filter((s) => s.status === 'live' && !s.isMembersOnly && s.actualStartAt)
      .sort((a, b) => b.actualStartAt!.getTime() - a.actualStartAt!.getTime());
    // Helix videos includes the growing archive of an ongoing broadcast.
    // Its duration is not evidence of an end: the independent streams result
    // wins for that exact broadcast (never correlate by title or timestamp).
    // Share this filter across both historical recovery and row reconciliation.
    const ended = result.streams.filter((s) => s.status === 'ended' && !(
      claim.platform === 'twitch' && live.some(current =>
        current.platformVideoId === s.platformVideoId ||
        (current.broadcastId != null && current.broadcastId === s.broadcastId),
      )
    ));
    // A channel may have concurrent YouTube live events. The current page can
    // show its newest live event, but host POV suggestions retain their scope.
    const upcoming = result.streams
      .filter((s) => s.status === 'scheduled' && !s.isMembersOnly)
      .sort(
        (a, b) =>
          (a.scheduledStartAt?.getTime() ?? Infinity) -
          (b.scheduledStartAt?.getTime() ?? Infinity),
      );
    const pick = live[0] ?? upcoming[0];
    const previous = locked[0]!;
    // Reject out-of-order provider evidence before any archive/end transition.
    // Otherwise Twitch's restart handling could end the newer row first and
    // hide it from the stale-broadcast check.
    if (
      pick?.status === 'live' &&
      previous.broadcast_status === 'live' &&
      previous.actual_start_at &&
      new Date(String(previous.actual_start_at)).getTime() >
        pick.actualStartAt!.getTime()
    ) {
      await tx.execute(sql`UPDATE external_streamer_live_state SET lease_token=NULL,lease_until=NULL,
        next_check_at=now()+interval '2 minutes' WHERE external_streamer_id=${claim.external_streamer_id}::uuid AND platform=${claim.platform}`);
      return false;
    }
    let currentId: string | null = previous.current_stream_id
      ? String(previous.current_stream_id)
      : null;
    let broadcastId = previous.broadcast_id
      ? String(previous.broadcast_id)
      : null;
    let archivePending = Boolean(previous.archive_pending);
    const priorWork = previous.pending_archives as PendingExternalArchive[];
    let pendingArchives = priorWork
      .filter(work => new Date(work.expiresAt).getTime() > result.observedAt.getTime()).slice(-5);

    // Offline is established by Helix streams, independently of archive API
    // availability. A pending archive remains eligible for bounded later checks.
    const priorTwitchEnded =
      claim.platform === 'twitch' &&
      previous.current_stream_id &&
      (!live.length ||
        (previous.broadcast_id
          ? live[0]!.broadcastId !== previous.broadcast_id
          : !previous.actual_start_at ||
            live[0]!.actualStartAt!.getTime() !==
              new Date(String(previous.actual_start_at)).getTime()));
    if (priorTwitchEnded) {
      // Capture the original broadcast before replacing the current pointer.
      // Never extend an existing retry's lifetime on repeated offline checks.
      const expiredCurrent = priorWork.some(work => work.broadcastId === broadcastId
        && new Date(work.expiresAt).getTime() <= result.observedAt.getTime());
      if (expiredCurrent) archivePending = false;
      if (archivePending && !expiredCurrent && broadcastId && /^\d+$/.test(broadcastId)
        && !pendingArchives.some(work => work.broadcastId === broadcastId)) {
        pendingArchives = [...pendingArchives, {
          streamId: String(previous.current_stream_id), broadcastId,
          expiresAt: new Date(result.observedAt.getTime() + 36 * 60 * 60_000).toISOString(),
        }].slice(-5);
      }
      await tx.execute(sql`UPDATE external_stream SET status='ended',updated_at=now(),
        expires_at=CASE WHEN platform_video_id=${previous.broadcast_id ?? null} THEN now() ELSE expires_at END,
        last_polled_at=${result.observedAt.toISOString()}::timestamptz
        WHERE id=${previous.current_stream_id}::uuid AND status='live'`);
    }
    for (const work of pendingArchives) {
      const archive = ended.find(s => s.hasArchive && s.broadcastId === work.broadcastId);
      if (!archive) continue;
      const rows = await tx.execute(sql`
        INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,thumbnail_url,status,
          actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at)
        SELECT ${claim.external_streamer_id}::uuid,'twitch',${archive.platformVideoId},${archive.title.slice(0,512)},
          ${archive.thumbnailUrl},'ended',${archive.actualStartAt?.toISOString() ?? null}::timestamptz,
          ${archive.actualEndAt?.toISOString() ?? null}::timestamptz,original.detected_via_stream_id,
          ${new Date(result.observedAt.getTime()+36*60*60_000).toISOString()}::timestamptz,${result.observedAt.toISOString()}::timestamptz
        FROM external_stream original WHERE original.id=${work.streamId}::uuid
          AND original.external_streamer_id=${claim.external_streamer_id}::uuid AND original.platform='twitch'
        ON CONFLICT(platform,platform_video_id) DO UPDATE SET status='ended',actual_end_at=EXCLUDED.actual_end_at,
          last_polled_at=EXCLUDED.last_polled_at,expires_at=EXCLUDED.expires_at,updated_at=now()
        WHERE external_stream.external_streamer_id=EXCLUDED.external_streamer_id
          AND (external_stream.last_polled_at IS NULL OR external_stream.last_polled_at<=EXCLUDED.last_polled_at)
        RETURNING id`);
      if (!rows.length) continue;
      const archiveId = String(rows[0]!.id);
      await tx.execute(sql`UPDATE stream_collaborator SET external_twitch_stream_id=${archiveId}::uuid
        WHERE external_streamer_id=${claim.external_streamer_id}::uuid
          AND external_twitch_stream_id=${work.streamId}::uuid`);
      if (currentId === work.streamId) { currentId = archiveId; archivePending = false; }
      pendingArchives = pendingArchives.filter(item => item.broadcastId !== work.broadcastId);
    }
    if (pick) {
      const host =
        await tx.execute(sql`SELECT s.id FROM stream_collaborator sc JOIN stream s ON s.id=sc.stream_id
        JOIN channel c ON c.id=s.channel_id WHERE sc.external_streamer_id=${claim.external_streamer_id}::uuid
          AND sc.review_status<>'rejected' AND s.status='live' AND NOT s.is_hidden
          AND c.is_active AND c.review_status='approved'
        ORDER BY s.actual_start_at DESC NULLS LAST LIMIT 1`);
      // Keep an already matched Twitch VOD for the exact broadcast start, while
      // renewing that row's provider evidence for collaborator freshness.
      const existing =
        claim.platform === 'twitch' && pick.status === 'live'
          ? await tx.execute(sql`
        UPDATE external_stream SET
          last_polled_at=GREATEST(last_polled_at,${result.observedAt.toISOString()}::timestamptz),updated_at=now()
        WHERE id=(SELECT id FROM external_stream WHERE external_streamer_id=${claim.external_streamer_id}::uuid
          AND platform='twitch' AND status='live' AND actual_start_at=${pick.actualStartAt!.toISOString()}::timestamptz
          AND expires_at>now() ORDER BY created_at LIMIT 1)
        RETURNING id`)
          : [];
      if (existing.length) currentId = String(existing[0]!.id);
      else {
        const expiry = new Date(
          (
            pick.actualStartAt ??
            pick.scheduledStartAt ??
            result.observedAt
          ).getTime() +
            36 * 60 * 60_000,
        );
        const rows = await tx.execute(sql`
          INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,description,thumbnail_url,
            status,scheduled_start_at,actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
          VALUES (${claim.external_streamer_id}::uuid,${claim.platform},${pick.platformVideoId},${pick.title.slice(0, 512)},
            NULL,${pick.thumbnailUrl},${pick.status},${pick.scheduledStartAt?.toISOString() ?? null}::timestamptz,
            ${pick.actualStartAt?.toISOString() ?? null}::timestamptz,${live.length === 1 ? (host[0]?.id ?? null) : null}::uuid,
            ${expiry.toISOString()}::timestamptz,${result.observedAt.toISOString()}::timestamptz)
          ON CONFLICT(platform,platform_video_id) DO UPDATE SET
            status=EXCLUDED.status,title=EXCLUDED.title,thumbnail_url=EXCLUDED.thumbnail_url,
            actual_start_at=COALESCE(EXCLUDED.actual_start_at,external_stream.actual_start_at),
            actual_end_at=NULL,last_polled_at=EXCLUDED.last_polled_at,expires_at=EXCLUDED.expires_at,updated_at=now()
          WHERE external_stream.external_streamer_id=EXCLUDED.external_streamer_id
            AND (external_stream.last_polled_at IS NULL OR external_stream.last_polled_at<=EXCLUDED.last_polled_at)
          RETURNING id
        `);
        if (!rows.length)
          throw new Error(
            'External broadcast identity or observation conflict',
          );
        currentId = String(rows[0]!.id);
      }
      broadcastId =
        claim.platform === 'twitch'
          ? (pick.broadcastId ?? pick.platformVideoId)
          : pick.platformVideoId;
      archivePending =
        claim.platform === 'twitch' &&
        pick.status === 'live' &&
        !pick.hasArchive;
    }
    // Reconcile known ended videos only from actual provider evidence. Never
    // guess a Twitch broadcast id is a playable archive or infer end on error.
    for (const archive of ended.slice(0, 5)) {
      await tx.execute(sql`UPDATE external_stream SET status='ended',actual_end_at=${archive.actualEndAt?.toISOString() ?? null}::timestamptz,
        last_polled_at=${result.observedAt.toISOString()}::timestamptz,updated_at=now()
        WHERE external_streamer_id=${claim.external_streamer_id}::uuid AND platform=${claim.platform}
          AND platform_video_id=${archive.platformVideoId} AND status<>'ended'
          AND (last_polled_at IS NULL OR last_polled_at<=${result.observedAt.toISOString()}::timestamptz)`);
    }
    await tx.execute(sql`UPDATE external_streamer_live_state SET current_stream_id=${currentId}::uuid,
      broadcast_id=${broadcastId},archive_pending=${archivePending},
      pending_archives=${JSON.stringify(pendingArchives)}::jsonb,
      state=${live.length ? 'live' : 'offline'},checked_at=${result.observedAt.toISOString()}::timestamptz,
      failures=0,revision=revision+1,lease_token=NULL,lease_until=NULL,
      -- Use the attempt clock so provider latency does not add another interval.
      -- Only actual, eligible host starts grant the window; event/viewer interest
      -- cannot renew it. A deadline outside the window returns to normal cadence.
      next_check_at=CASE WHEN GREATEST(now(),last_attempt_at+interval '30 seconds')
          <public.external_live_start_window_until(external_streamer_id)
        THEN GREATEST(now(),last_attempt_at+interval '30 seconds')
        ELSE now()+interval '20 minutes' END,
      wanted_until=CASE WHEN ${claim.viewer_only} THEN LEAST(wanted_until,now()) ELSE wanted_until END
      WHERE external_streamer_id=${claim.external_streamer_id}::uuid AND platform=${claim.platform}`);
    if (live.length === 1 && currentId) {
      const column = sql.raw(
        claim.platform === 'youtube'
          ? 'external_youtube_stream_id'
          : 'external_twitch_stream_id',
      );
      await tx.execute(sql`UPDATE stream_collaborator sc SET ${column}=${currentId}::uuid
        FROM stream h JOIN channel c ON c.id=h.channel_id
        WHERE sc.stream_id=h.id AND sc.external_streamer_id=${claim.external_streamer_id}::uuid
          AND sc.review_status<>'rejected' AND h.status='live' AND NOT h.is_hidden
          AND c.is_active AND c.review_status='approved'
          AND abs(extract(epoch FROM (COALESCE(h.actual_start_at,h.scheduled_start_at)-${live[0]!.actualStartAt!.toISOString()}::timestamptz)))<=21600
          AND ${column} IS DISTINCT FROM ${currentId}::uuid`);
    }
    return true;
  });
}

/** The cleanup and opener calls run on their own short transactions: the
 * migration's SET LOCAL ended with the migration and Supavisor drops startup
 * GUCs, so each call bounds its own lock and statement waits. */
const SHORT_LOCK_TIMEOUT = sql`SET LOCAL lock_timeout='500ms'`;
const SHORT_STATEMENT_TIMEOUT = sql`SET LOCAL statement_timeout='3s'`;
const SHORT_DEADLINE_MS = 3_000;

/** Hands back ONLY claims the pass stopped before any admission was
 * attempted (never started, or stopped at a checkpoint ahead of its first
 * reservation): each lease goes under its own token and nothing else moves,
 * so the row stays due with the deadline it had and the cadence trigger keeps
 * an earlier one. A claim stopped after a reservation was attempted or paid
 * is not released: it keeps its lease until expiry (the cadence). One bounded,
 * best-effort statement for the whole batch: a row another transaction holds
 * is skipped (SKIP LOCKED) and simply keeps its lease until it expires, and
 * the call runs under its own short deadline, never the pass's already
 * aborted signal. Returns how many were released. Never for a claim whose
 * request started; that is a finish. The native D1 release is one atomic
 * command with the same effect (D1 runs one transaction at a time, so no row
 * is held by another). */
export async function releaseExternalLive(dbi: DB | NativeExternalLiveFinisher, claims: ExternalLiveClaim[]): Promise<number> {
  if (claims.length === 0) return 0;
  if ('externalLiveStorage' in dbi) return dbi.release(claims);
  const leases = sql.join(claims.map((c) => sql`(${c.external_streamer_id}::uuid,${c.platform}::text,${c.lease_token}::uuid)`), sql`,`);
  const rows = await withQueryDeadline(SHORT_DEADLINE_MS, () => dbi.transaction(async (tx) => {
    await tx.execute(SHORT_LOCK_TIMEOUT);
    await tx.execute(SHORT_STATEMENT_TIMEOUT);
    return (await tx.execute(sql`WITH r AS (
        SELECT q.external_streamer_id,q.platform FROM external_streamer_live_state q
        WHERE (q.external_streamer_id,q.platform,q.lease_token) IN (${leases}) FOR UPDATE OF q SKIP LOCKED
      ), done AS (
        UPDATE external_streamer_live_state q SET lease_token=NULL,lease_until=NULL FROM r
        WHERE q.external_streamer_id=r.external_streamer_id AND q.platform=r.platform RETURNING 1
      ) SELECT count(*)::int AS released FROM done`)) as unknown as Array<{ released?: unknown }>;
  }), { detached: true });
  return Number(rows[0]?.released ?? 0);
}

/** undefined_function, undefined_table, undefined_column (drizzle wraps the driver error as `cause`). */
const sqlState = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
const isMissingSchedule = (err: unknown) => {
  const code = sqlState(err) ?? sqlState((err as { cause?: unknown } | null)?.cause);
  return code !== undefined && ['42883', '42P01', '42703'].includes(code);
};

/** Opens the CR Cup discovery window scheduled around now for the listed
 * accounts (migration 0118), once per JST day. `granted` is the number of
 * accounts granted by this call: 0 outside every window and, inside one,
 * once every eligible account holds the day (an account skipped earlier —
 * freshly live, held by another transaction — can still be granted later).
 * `open` says whether a schedule row covers now, so the caller knows a
 * window is open even when nothing was granted. `null` when the schedule is
 * not installed (its function or tables are missing), which the caller
 * treats as "nothing to open". Any other failure, including the deadline, is
 * thrown for the caller to log. The SQL never waits on a held row (SKIP
 * LOCKED; it only inserts state rows that do not exist), but the conflict
 * check of that insert does wait on another transaction's uncommitted first
 * insert of the same row: the call's own lock timeout bounds that wait, and
 * the query is cancelled, not abandoned, when the deadline or `signal`
 * fires. No provider I/O. The native D1 schema always has the schedule: its
 * one atomic command answers both values (never null), and a deadline or
 * `signal` that fires first leaves its outcome unknown, never retried. */
export async function openScheduledCupWindows(dbi: DB | NativeExternalLiveCupWindows, options: { signal?: AbortSignal } = {}): Promise<{ granted: number; open: boolean } | null> {
  if ('externalLiveStorage' in dbi) return dbi.openCupWindows(options.signal);
  try {
    const rows = await withQueryDeadline(SHORT_DEADLINE_MS, () => dbi.transaction(async (tx) => {
      await tx.execute(SHORT_LOCK_TIMEOUT);
      await tx.execute(SHORT_STATEMENT_TIMEOUT);
      return (await tx.execute(sql`SELECT public.open_external_live_cup_windows() AS granted,
        EXISTS(SELECT 1 FROM public.external_live_cup_schedule WHERE opens_at<=now() AND now()<closes_at) AS open`)) as unknown as Array<{ granted?: unknown; open?: unknown }>;
    }), { signal: options.signal });
    const granted = Number(rows[0]?.granted ?? 0);
    return { granted: Number.isFinite(granted) ? granted : 0, open: rows[0]?.open === true };
  } catch (err) {
    if (isMissingSchedule(err)) return null;
    throw err;
  }
}
