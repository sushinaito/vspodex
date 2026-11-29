import { createD1ExternalLiveCupStart, createD1ExternalLiveQueue, type ExternalLiveEarly } from '@tsukimi/db/d1';
import { createNativePublicRead, nativePublicIdentity, type PublicReadBinding } from '@/lib/db/d1-public-read';
import type { CupStartHosts } from '@/lib/campaigns/cup-start';
import { EXTERNAL_LIVE_CHECK_MS, EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from './timing';

/** PostgreSQL uuid input: any case, optional braces, a hyphen allowed after any
 * group of four digits. Anything else throws, as the `::uuid` cast does. */
function postgresUuid(value: unknown): string {
  const match = typeof value === 'string' ? /^(\{)?([0-9a-fA-F]{4}(?:-?[0-9a-fA-F]{4}){7})(\})?$/.exec(value) : null;
  if (!match || Boolean(match[1]) !== Boolean(match[3])) throw new Error('invalid input syntax for type uuid');
  const hex = match[2]!.replaceAll('-', '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type ExternalLivePlatform = 'youtube' | 'twitch';
interface SnapshotRow {
  id: string; platform: ExternalLivePlatform; accountKey: string | null; displayName: string;
  primaryPlatform: string | null; secondaryPlatform: string | null;
  handle: string | null; avatarUrl: string | null; channelUrl: string | null;
  state: string; checkedAt: string | null; revision: string;
  hasBroadcast: number; broadcastId: string | null; broadcastVideoId: string | null;
  broadcastTitle: string | null; broadcastStatus: string | null;
  broadcastThumbnailUrl: string | null; broadcastStart: string | null;
}

// Imported timestamps use canonical UTC text with six fractional digits, so
// text order is time order and the clock is compared in the same spelling.
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
const before = (ms: number) => `(strftime('%Y-%m-%dT%H:%M:%f','now','-${ms / 1000} seconds')||'000Z')`;
const micros = (v: string) => `(unixepoch(substr(${v},1,19))*1000000+CAST(substr(${v},21,6) AS INTEGER))`;
// PostgreSQL octet_length(): bytes, not characters. left() and substr() both count code points.
const within = (column: string, bytes: number) => `CASE WHEN length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END`;
const accounts = 'app_external_live_accounts';

/** The source builds the broadcast with jsonb_build_object, which renders a
 * timestamptz as ISO text in the session zone (UTC) without trailing zeros. */
function jsonTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{6})Z$/.exec(value);
  if (!parts) throw Error('Invalid native external live timestamp');
  const fraction = parts[2]!.replace(/0+$/, '');
  return `${parts[1]}${fraction ? `.${fraction}` : ''}+00:00`;
}

const snapshotSql = `
  SELECT e.id AS id,?2 AS platform,substr(a.account_key,1,256) AS accountKey,substr(coalesce(e.display_name,e.raw_name),1,128) AS displayName,
    (SELECT p.platform FROM ${accounts} p WHERE p.external_streamer_id=?1 AND p.platform=e.platform) AS primaryPlatform,
    (SELECT p.platform FROM ${accounts} p WHERE p.external_streamer_id=?1 AND p.platform<>e.platform) AS secondaryPlatform,
    substr(a.handle,1,128) AS handle,${within('e.avatar_url', 1024)} AS avatarUrl,
    CASE WHEN e.platform=?2 THEN ${within('e.channel_url', 1024)} ELSE ${within('e.secondary_channel_url', 1024)} END AS channelUrl,
    CASE WHEN q.external_streamer_id IS NULL THEN 'checking'
      WHEN (q.state='live' AND b.id IS NULL) OR q.checked_at<CASE WHEN q.state='live'
        THEN ${before(EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS)} ELSE ${before(EXTERNAL_LIVE_CHECK_MS)} END
        THEN 'unavailable' ELSE q.state END AS state,
    q.checked_at AS checkedAt,CAST(coalesce(q.revision,0) AS TEXT) AS revision,
    CASE WHEN b.id IS NULL OR (b.platform='twitch' AND b.status='ended' AND b.platform_video_id=q.broadcast_id) THEN 0 ELSE 1 END AS hasBroadcast,
    b.id AS broadcastId,b.platform_video_id AS broadcastVideoId,substr(b.title,1,256) AS broadcastTitle,b.status AS broadcastStatus,
    ${within('b.thumbnail_url', 1024)} AS broadcastThumbnailUrl,coalesce(b.actual_start_at,b.scheduled_start_at) AS broadcastStart
  FROM ${accounts} a JOIN public__external_streamer e ON e.id=a.external_streamer_id
  LEFT JOIN public__external_streamer_live_state q ON q.external_streamer_id=e.id AND q.platform=a.platform AND q.account_key=a.account_key
  LEFT JOIN public__external_stream b ON b.id=q.current_stream_id AND b.external_streamer_id=e.id AND b.platform=a.platform
  WHERE a.external_streamer_id=?1 AND a.platform=?2 AND e.id=?1 AND e.review_status='approved'
  LIMIT 1`;

// Same outcome and retry delay as the source's second statement: the newest of
// request, check and attempt plus the twenty-minute cooldown, rounded up to
// whole seconds and clamped to 30..1200. `d` is that remaining time in
// microseconds; integer division truncates toward zero, so ceil adds one only
// for a positive remainder.
const interestSql = `
  WITH outcome AS (
    SELECT ctl.enabled AS enabled,q.external_streamer_id AS queued,
      CASE WHEN ctl.enabled=0 OR q.account_key IS NOT a.account_key THEN 'unavailable'
        WHEN q.wanted_until>${clock} THEN 'queued' ELSE 'deferred' END AS status,
      ${micros("max(q.requested_at,coalesce(q.checked_at,''),coalesce(q.last_attempt_at,''))")}+1200000000-${micros(clock)} AS d
    FROM ${accounts} a JOIN public__external_live_control ctl ON ctl.id=1
    LEFT JOIN public__external_streamer_live_state q ON q.external_streamer_id=?1 AND q.platform=a.platform
    WHERE a.external_streamer_id=?1 AND a.platform=?2 LIMIT 1
  ) SELECT status,CASE WHEN enabled=0 OR queued IS NULL THEN 60
      ELSE min(1200,max(30,d/1000000+(d%1000000>0))) END AS retryAfterSeconds FROM outcome`;

/**
 * Native reads and the viewer-demand write for permanent external live pages.
 *
 * `snapshot` is one read-only statement. `interest` is the shared queue
 * primitive (one atomic three-statement batch, the same cooldown the worker
 * observes, never event priority) followed by one read of its outcome; a lost
 * or malformed acknowledgement throws before that read and is never retried.
 */
export function createD1ExternalLiveStore(binding: PublicReadBinding) {
  const read = createNativePublicRead(binding);
  const queue = createD1ExternalLiveQueue(binding);
  const cup = createD1ExternalLiveCupStart(binding);

  /**
   * request_external_live_cup_start's argument checks (0118), as PostgreSQL
   * makes them before the body: the identity is cast first (`::uuid` input
   * syntax, which throws), then a person, wanted_platform 'youtube', 1-16
   * host_slugs (cardinality() counts null elements) and a 1-256 character
   * title_pattern (length() counts characters); a NUL in any text argument
   * throws, as PostgreSQL's text input does. The command answers
   * 'disabled' ahead of this verdict, as the source does; nothing else of the
   * hosts or the pattern decides since 0118, so neither is sent.
   */
  function cupStartArguments(
    id: string | null, platform: string | null, slugs: readonly (string | null)[] | null, pattern: string | null,
  ): { person: string | null; valid: boolean } {
    const person = id === null ? null : postgresUuid(id);
    if ((platform !== null && typeof platform !== 'string') || (pattern !== null && typeof pattern !== 'string')
      || (slugs !== null && (!Array.isArray(slugs) || slugs.some((slug) => slug !== null && typeof slug !== 'string')))) {
      throw Error('Invalid cup-start input');
    }
    // PostgreSQL text cannot hold NUL: such an argument fails on input, before the function runs.
    if ([platform, pattern, ...(slugs ?? [])].some((value) => value !== null && value.includes('\u0000'))) throw Error('Invalid cup-start input');
    const length = pattern === null ? 0 : [...pattern].length;
    return { person, valid: person !== null && platform === 'youtube' && slugs !== null && slugs.length >= 1 && slugs.length <= 16 && length >= 1 && length <= 256 };
  }

  return {
    /** Exactly `SELECT public.request_external_live_cup_start(id,platform,slugs,pattern)`: one atomic command. */
    async cupStart(id: string | null, platform: string | null, slugs: readonly (string | null)[] | null, pattern: string | null): Promise<ExternalLiveEarly> {
      const { person, valid } = cupStartArguments(id, platform, slugs, pattern);
      return cup.request({ person, valid, viewer: false });
    },
    /**
     * The web's interest with the validated CR Cup hint, as the PostgreSQL path
     * runs it: the cup-start function, ordinary interest unless it opened a
     * window, then the outcome read. A valid hint is two round trips: its
     * command falls through to ordinary interest inside its own transaction.
     * An invalid one ('disabled' or 'invalid', nothing written) is followed by
     * the ordinary admission, as the source's is.
     */
    async cupStartInterest(id: string, platform: ExternalLivePlatform, hosts: CupStartHosts): Promise<Record<string, unknown> | null> {
      const person = nativePublicIdentity(id);
      const { valid } = cupStartArguments(person, platform, hosts.slugs, hosts.titlePattern);
      const early = await cup.request({ person, valid, viewer: valid });
      if (!valid) await queue.requestViewer(person, platform);
      const row = (await read<Record<string, unknown>>(interestSql, [person, platform], 1))[0];
      return row ? { ...row, early } : null;
    },
    async snapshot(id: string, platform: ExternalLivePlatform): Promise<Record<string, unknown> | null> {
      const row = (await read<SnapshotRow>(snapshotSql, [nativePublicIdentity(id), platform], 1))[0];
      if (!row) return null;
      return {
        id: row.id, platform: row.platform, accountKey: row.accountKey, displayName: row.displayName,
        // Source order: the primary account, then the secondary one.
        platforms: [row.primaryPlatform, row.secondaryPlatform].filter((value) => value !== null),
        handle: row.handle, avatarUrl: row.avatarUrl, channelUrl: row.channelUrl,
        state: row.state, checkedAt: row.checkedAt, revision: row.revision,
        broadcast: row.hasBroadcast ? {
          id: row.broadcastId, videoId: row.broadcastVideoId, title: row.broadcastTitle, status: row.broadcastStatus,
          thumbnailUrl: row.broadcastThumbnailUrl, start: jsonTimestamp(row.broadcastStart),
        } : null,
      };
    },
    async interest(id: string, platform: ExternalLivePlatform): Promise<Record<string, unknown> | null> {
      const person = nativePublicIdentity(id);
      await queue.requestViewer(person, platform);
      return (await read<Record<string, unknown>>(interestSql, [person, platform], 1))[0] ?? null;
    },
  };
}
