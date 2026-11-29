/**
 * Live-host refresh for external (non-roster) collaborator temp watch pages.
 *
 * The classify tick spawns an `external_stream` row for every approved
 * external talent a host stream chips — but it does so exactly once, when
 * the host is classified, and a stream is never classified twice. So if the
 * partner has not started yet at that moment, the fetch either finds nothing
 * (no row, chip falls back to an off-site channel link) or finds their last
 * VOD (an `ended` row the freshness check then treats as current for 24h).
 * A partner who goes live ten minutes later is invisible for the whole
 * collab. Polling cadence cannot help: externals are deliberately outside the
 * poll loop.
 *
 * This sweep closes the gap. For each approved external talent chipped on a
 * host that is LIVE right now, whose current temp page is missing, ended,
 * scheduled, or a stale YouTube live row, re-run the fetch within the existing
 * cooldown. A future waiting room does not prove that a different broadcast has not gone live.
 *
 * Stale Twitch live pages also remain eligible after the host ends, until
 * the page expires. Otherwise channel playback can outlive the collaboration
 * indefinitely and a stream-id row never gets reconciled into its archive.
 *
 * Cost control:
 *   - New/missing/ended/scheduled pages require a LIVE host. Future schedules
 *     also require a snapshot at least 20 minutes old, including after restart.
 *   - Per-talent cooldown (REFRESH_COOLDOWN_MS, 20 min, owner decision
 *     2026-09-02): a talent who simply is not streaming today costs one
 *     snapshot (~3 YouTube units / ~3-4 Helix points) per 20 minutes for as
 *     long as some host chipping them stays live. Process-local — a daemon
 *     restart re-checks once, which is bounded and harmless.
 *   - Per-pass cap (MAX_PER_PASS) bounds a single tick's spend when a large
 *     event names many externals at once; the cooldown map makes the next
 *     pass pick up whoever was left.
 *   - YouTube calls remain behind the fetch's own quota gate ('normal' mode
 *     only). A skipped talent stays eligible and is retried after cooldown.
 *     Newly eligible live rows also reserve up to four units per attempt in
 *     the shared 5,000-unit/Pacific-day ledger. The legacy fetch retains its
 *     normal-mode guard; permanent resolution admits up to 95% shared quota.
 *
 * Called from the classify tick's post-loop sweep block (3-min cadence).
 */
import { sql } from 'drizzle-orm';
import { externalStreamOrderSql } from '@tsukimi/db';
import type { WorkerDb } from './db';
import { fetchAndUpsertExternalStream } from './external-stream-fetch';
import { externalLiveEnabled } from '@tsukimi/db';
import { log } from './log';
import { admitYoutubeLiveRefresh } from './youtube-live-refresh-budget';

/** Minimum gap between two refresh attempts for the same external talent. */
export const REFRESH_COOLDOWN_MS = 20 * 60 * 1000;

/** Most talents one pass may re-resolve. */
export const MAX_PER_PASS = 25;

/** Entries older than this are dropped from the cooldown map on each pass. */
const COOLDOWN_MAP_TTL_MS = 6 * 3600 * 1000;

interface RefreshCandidate {
  externalStreamerId: string;
  /** One live host stream chipping this talent — recorded as detected_via. */
  hostStreamId: string;
  /** Newly eligible YouTube live rows share a separate durable API budget. */
  refreshYoutubeLive?: boolean;
}

interface RefreshExternalStreamsResult {
  /** Talents that matched the staleness query this pass (pre-cooldown). */
  candidates: number;
  /** Talents actually handed to the fetch (post-cooldown, post-cap). */
  attempted: number;
  /** Fetches that created or updated an `external_stream` row. */
  refreshed: number;
  /** Fetches the YouTube quota gate turned away. */
  skippedQuota: number;
}

interface RefreshOptions {
  signal?: AbortSignal;
  /** Test seam — defaults to Date.now(). */
  now?: number;
}

/** Test seam — clears the cooldown map so each test starts cold. */
export function resetExternalRefreshCooldowns(): void {
  lastAttemptAt.clear();
}

const lastAttemptAt = new Map<string, number>();

/**
 * Pure cooldown filter, exported for tests: keeps candidates whose last
 * attempt is older than the cooldown (or never happened), in input order,
 * up to `max`.
 */
export function pickDueCandidates(
  candidates: ReadonlyArray<RefreshCandidate>,
  attempts: ReadonlyMap<string, number>,
  nowMs: number,
  max: number = MAX_PER_PASS,
  cooldownMs: number = REFRESH_COOLDOWN_MS,
): RefreshCandidate[] {
  const out: RefreshCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (out.length >= max) break;
    if (seen.has(c.externalStreamerId)) continue;
    seen.add(c.externalStreamerId);
    const last = attempts.get(c.externalStreamerId);
    if (last !== undefined && nowMs - last < cooldownMs) continue;
    out.push(c);
  }
  return out;
}

/**
 * Missing/ended/scheduled pages require a LIVE host. Existing Twitch live
 * pages are checked after 20 minutes even if the host ended. YouTube live
 * pages require a current live host and the same persisted age bound.
 * Return at most 250 compact candidates, oldest
 * check first, before the existing cooldown and 25-attempt cap.
 */
export async function loadCandidates(dbi: WorkerDb): Promise<RefreshCandidate[]> {
  const rows = (await dbi.execute(sql`
    WITH hosts AS (
      SELECT sc.external_streamer_id, s.id, s.status, s.actual_start_at
      FROM stream s
      JOIN stream_collaborator sc ON sc.stream_id = s.id
      JOIN channel c ON c.id = s.channel_id
      WHERE s.status = 'live' AND NOT s.is_hidden
        AND c.is_active AND c.review_status = 'approved'
      UNION
      SELECT x.external_streamer_id, s.id, s.status, s.actual_start_at
      FROM external_stream x
      JOIN stream s ON s.id = x.detected_via_stream_id
      JOIN channel c ON c.id = s.channel_id
      WHERE x.platform = 'twitch' AND x.status = 'live' AND x.expires_at > now()
        AND (x.last_polled_at IS NULL OR x.last_polled_at <= now() - interval '20 minutes')
        AND NOT s.is_hidden AND c.is_active AND c.review_status = 'approved'
    )
    SELECT "externalStreamerId", "hostStreamId", "refreshYoutubeLive" FROM (
      SELECT DISTINCT ON (es.id)
        es.id AS "externalStreamerId",
        s.id AS "hostStreamId",
        latest.last_polled_at AS "lastPolledAt",
        COALESCE(latest.platform = 'youtube' AND latest.status = 'live', false) AS "refreshYoutubeLive"
      FROM hosts s
      JOIN external_streamer es ON es.id = s.external_streamer_id
    LEFT JOIN LATERAL (
      SELECT x.platform, x.status, x.scheduled_start_at, x.last_polled_at
      FROM external_stream x
      WHERE x.external_streamer_id = es.id
        AND x.expires_at > now()
      ORDER BY ${externalStreamOrderSql('x')}
      LIMIT 1
    ) latest ON true
    WHERE es.review_status = 'approved'
      AND es.platform IN ('youtube', 'twitch')
      AND (
        (s.status = 'live' AND (
          latest.status IS NULL
          OR latest.status = 'ended'
          OR (latest.platform = 'youtube' AND latest.status = 'live'
            AND (latest.last_polled_at IS NULL
              OR latest.last_polled_at <= now() - interval '20 minutes'))
          OR (latest.status = 'scheduled' AND (
            latest.scheduled_start_at < now()
            OR latest.last_polled_at IS NULL
            OR latest.last_polled_at <= now() - interval '20 minutes'
          ))
        ))
        -- The page may use the identity's secondary Twitch account.
        OR (latest.platform = 'twitch' AND latest.status = 'live'
          AND (latest.last_polled_at IS NULL
            OR latest.last_polled_at <= now() - interval '20 minutes'))
      )
    ORDER BY es.id, s.actual_start_at DESC NULLS LAST
    ) candidates
    ORDER BY "lastPolledAt" ASC NULLS FIRST, "externalStreamerId"
    LIMIT 250
  `)) as Array<{ externalStreamerId: string; hostStreamId: string; refreshYoutubeLive: boolean }>;
  return rows.map((r) => ({
    externalStreamerId: r.externalStreamerId,
    hostStreamId: r.hostStreamId,
    refreshYoutubeLive: r.refreshYoutubeLive,
  }));
}

export async function refreshExternalStreamsForLiveHosts(
  dbi: WorkerDb,
  options: RefreshOptions = {},
): Promise<RefreshExternalStreamsResult> {
  const now = options.now ?? Date.now();
  if (externalLiveEnabled()) return { candidates:0,attempted:0,refreshed:0,skippedQuota:0 };
  for (const [id, at] of lastAttemptAt) {
    if (now - at > COOLDOWN_MAP_TTL_MS) lastAttemptAt.delete(id);
  }

  const candidates = await loadCandidates(dbi);
  const result: RefreshExternalStreamsResult = {
    candidates: candidates.length,
    attempted: 0,
    refreshed: 0,
    skippedQuota: 0,
  };
  if (candidates.length === 0) return result;

  const due = pickDueCandidates(candidates, lastAttemptAt, now);
  for (const c of due) {
    if (options.signal?.aborted) break;
    lastAttemptAt.set(c.externalStreamerId, now);
    result.attempted += 1;
    try {
      if (c.refreshYoutubeLive && !await admitYoutubeLiveRefresh(dbi)) {
        result.skippedQuota += 1;
        continue;
      }
      const out = await fetchAndUpsertExternalStream(c.externalStreamerId, c.hostStreamId, {
        signal: options.signal,
        refreshEnded: true,
        refreshScheduled: true,
      });
      if (out.status === 'created' || out.status === 'updated') {
        result.refreshed += 1;
        log.info('external-refresh: temp page refreshed', {
          externalStreamerId: c.externalStreamerId,
          hostStreamId: c.hostStreamId,
          status: out.status,
          platformVideoId: out.platformVideoId,
        });
      } else if (out.status === 'skipped_quota') {
        result.skippedQuota += 1;
      }
    } catch (err) {
      log.warn('external-refresh: fetch failed', {
        externalStreamerId: c.externalStreamerId,
        error: String(err),
      });
    }
  }

  if (result.attempted > 0) {
    log.info('external-refresh: pass done', { ...result, due: due.length });
  }
  return result;
}
