/**
 * Rescue YouTube stream rows that are stuck at `scheduled` long after their
 * start time.
 *
 * How a row gets stuck
 * ────────────────────
 * `fetchChannelSnapshot` discovers a channel's streams through its `UU…`
 * uploads playlist. YouTube omits members-only videos from that playlist for
 * unauthenticated callers, but the channel's WebSub/RSS feed still announces
 * them at publish time — so a members-gated broadcast is ingested once, as
 * `scheduled`, and is then invisible to every subsequent poll. It never flips
 * to `live` and never flips to `ended`.
 *
 * `applyChannelSnapshot`'s orphan reconciliation doesn't catch this: it only
 * force-ends rows that are already `live`, precisely so a partial snapshot
 * can't kill an in-progress broadcast. A `scheduled` row missing from the
 * snapshot is indistinguishable there from one that simply isn't due yet.
 *
 * The same freeze happens to a video that was deleted or made private between
 * its announcement and its start.
 *
 * How this fixes it
 * ─────────────────
 * `videos.list` has no playlist blind spot — asked by id, it returns full
 * `liveStreamingDetails` for a members-only video. So we periodically sweep
 * overdue `scheduled` rows, re-resolve them by id, and apply the result
 * through the normal ingest path (which records the status transition and
 * refreshes the timestamps). Ids the API no longer returns are hidden.
 * YouTube no-shows the API still lists as `scheduled` are hidden after 7 days
 * by the same quota-free database sweep that retires Twitch placeholders.
 *
 * A no-show hide is reversible (0053): ingest un-hides the row when upstream
 * later reports a future reschedule or an archived broadcast. For that to be
 * reachable the row has to be looked up again after it is hidden — a channel
 * that uploads daily has long pushed a week-old placeholder out of the
 * ten-item uploads playlist the poll loop reads — so the by-id sweep keeps
 * re-resolving its own `youtube_no_show` rows, once a day, for a month past
 * the missed slot. Rows a human un-hid (`manual_unhide`) are never re-hidden
 * by either policy.
 *
 * Cost: one `videos.list` call (1 unit) per sweep, and only when the sweep
 * actually finds overdue rows — which, once the backlog drains, is rare. The
 * hidden no-shows ride the same batch, so they add at most a unit a day.
 */
import type { SQL } from 'drizzle-orm';
import { db } from './db';
import { log } from './log';
import { getQuotaSnapshot } from './quota';
import type { ScheduledRepairStore, StaleRow } from './scheduled-repair-store';
import {
  applyChannelSnapshot,
  HIDDEN_REASON_YOUTUBE_NOSHOW,
  sql,
  type Platform,
} from '@tsukimi/db';
import { youtubeAdapter, type PlatformStream } from '@tsukimi/platform';

/**
 * How far past `scheduled_start_at` a row must be before we treat it as stuck.
 * Comfortably past `applyChannelSnapshot`'s LATE_GIVE_UP_MS (90 min), so a
 * genuinely-delayed broadcast that the normal poll is still tracking is never
 * pulled into this path.
 */
const STALE_AFTER_MS = 3 * 60 * 60 * 1000;

/**
 * Minimum gap between re-checks of the same row. A no-show placeholder — a
 * broadcast the streamer never started and never deleted — stays `scheduled`
 * in `videos.list` forever, so without a backoff it would cost a lookup on
 * every sweep for the rest of time. Every attempt stamps `updated_at`, so this
 * caps a permanently-unresolvable row at 4 lookups a day.
 */
const RECHECK_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Re-check cadence for a row this sweep already hid as a `youtube_no_show`.
 * Once a day is enough to notice a reschedule before its new slot (announced
 * days ahead, as a rule) while keeping a permanently-abandoned placeholder at
 * one lookup a day instead of four.
 */
export const HIDDEN_NOSHOW_RECHECK_MS = 24 * 60 * 60 * 1000;

/**
 * How long past the missed slot a hidden no-show keeps being re-checked. A
 * placeholder nobody has rescheduled or deleted in a month is not coming
 * back; past this the row is left alone and the daily lookup stops.
 */
export const HIDDEN_NOSHOW_RESCUE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Ids per sweep. One `videos.list` batch — 1 quota unit. */
const DEFAULT_LIMIT = 50;

/**
 * How far past `scheduled_start_at` a YouTube row may stay `scheduled` before
 * cleanup hides it as a no-show. Exported so the SQL policy has a direct test.
 */
export const YOUTUBE_NOSHOW_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReconcileStaleScheduledResult {
  /** Rows selected as stuck and looked up. */
  checked: number;
  /** Rows the API resolved (status and/or schedule refreshed). */
  resolved: number;
  /** Rows the API no longer returns; hidden as deleted/privated. */
  hidden: number;
  /** Expired Twitch schedule placeholders hidden. */
  twitchSegmentsHidden: number;
  /** YouTube no-shows still scheduled after YOUTUBE_NOSHOW_AFTER_MS, hidden. */
  youtubeNoshowsHidden: number;
  /** Index signature so the result can be passed straight to log.info's meta. */
  [key: string]: number;
}

function postgresScheduledRepairStore(): ScheduledRepairStore {
  const dbi = db();
  return {
    quotaSnapshot: getQuotaSnapshot,
    retire: () => retireStaleAutoHides(dbi),
    select: limit => dbi.execute<StaleRow>(staleScheduledSelector({ limit })),
    async apply(channelId, streams) {
      await applyChannelSnapshot(dbi, { channelId, platform: 'youtube' satisfies Platform, streams, skipOrphanReconciliation: true });
    },
    finish: (attempted, gone) => finishScheduledReconciliation(dbi, attempted, gone),
  };
}

export async function reconcileStaleScheduled({
  signal,
  limit = DEFAULT_LIMIT,
  store,
}: {
  store?: ScheduledRepairStore;
  signal?: AbortSignal;
  limit?: number;
} = {}): Promise<ReconcileStaleScheduledResult> {
  const result: ReconcileStaleScheduledResult = {
    checked: 0,
    resolved: 0,
    hidden: 0,
    twitchSegmentsHidden: 0,
    youtubeNoshowsHidden: 0,
  };

  signal?.throwIfAborted();
  const storage = store ?? postgresScheduledRepairStore();

  // Costs no YouTube quota, so it runs before the throttle check below —
  // otherwise a throttled day would also be a day these accrete unswept.
  const autoHidden = await storage.retire(signal);
  result.twitchSegmentsHidden = autoHidden.twitchSegmentsHidden;
  result.youtubeNoshowsHidden = autoHidden.youtubeNoshowsHidden;

  // This is repair work, not live coverage — it yields the remaining budget to
  // the poll loop rather than competing with it.
  signal?.throwIfAborted();
  const quota = await storage.quotaSnapshot();
  signal?.throwIfAborted();
  if (quota.mode !== 'normal') {
    if (result.twitchSegmentsHidden > 0 || result.youtubeNoshowsHidden > 0) {
      log.info('reconcile-scheduled: swept (youtube lookup skipped, quota throttled)', result);
    } else {
      log.debug('reconcile-scheduled: skipped, quota throttled', { mode: quota.mode });
    }
    return result;
  }

  const rows = await storage.select(Number.isFinite(limit) ? Math.min(DEFAULT_LIMIT, Math.max(0, Math.floor(limit))) : 0, signal);

  if (rows.length === 0) {
    if (result.twitchSegmentsHidden > 0 || result.youtubeNoshowsHidden > 0) {
      log.info('reconcile-scheduled: swept', result);
    }
    return result;
  }
  result.checked = rows.length;

  const videoIds = rows.map((r) => r.platform_video_id);
  signal?.throwIfAborted();
  const streams = await youtubeAdapter.fetchStreamsByVideoIds(videoIds, { signal });
  signal?.throwIfAborted();

  // Group by channel: applyChannelSnapshot writes one channel at a time, and a
  // single sweep spans however many channels have stuck rows.
  const channelIdByVideoId = new Map(rows.map((r) => [r.platform_video_id, r.channel_id]));
  const byChannel = new Map<string, PlatformStream[]>();
  for (const ps of streams) {
    const channelId = channelIdByVideoId.get(ps.platformVideoId);
    // Defensive: videos.list only ever echoes ids we asked for.
    if (!channelId) continue;
    const bucket = byChannel.get(channelId);
    if (bucket) bucket.push(ps);
    else byChannel.set(channelId, [ps]);
  }

  for (const [channelId, channelStreams] of byChannel) {
    // skipOrphanReconciliation is mandatory here: this is a partial snapshot of
    // one channel (a handful of stuck ids), so the orphan pass would read every
    // genuinely-live broadcast on that channel as missing and force-end it.
    signal?.throwIfAborted();
    await storage.apply(channelId, channelStreams, signal);
    result.resolved += channelStreams.length;
  }

  // Ids the API didn't return: deleted, privated, or region-blocked. Nothing
  // will ever resolve them, and they'd otherwise sit in upcoming feeds forever
  // advertising a stream that no longer exists.
  const returnedIds = new Set(streams.map((s) => s.platformVideoId));
  const goneRowIds = rows.filter((r) => !returnedIds.has(r.platform_video_id)).map((r) => r.id);
  // Hide/backoff share the same ordered channel/link/video/row protocol as
  // snapshots. SQL rechecks candidate eligibility and hide provenance after all lock waits.
  signal?.throwIfAborted();
  result.hidden = await storage.finish(rows.map(r => r.id), goneRowIds, signal);

  log.info('reconcile-scheduled: swept', result);
  return result;
}

/**
 * The by-id lookup's candidate set. Exported so the visibility policy — which
 * hidden rows are still worth a `videos.list` unit — has a direct test.
 *
 * Two arms share the overdue/approved-channel predicate:
 *   - visible rows, every RECHECK_AFTER_MS, until the 7-day sweep hides them;
 *   - rows this module hid as `youtube_no_show`, every HIDDEN_NOSHOW_RECHECK_MS
 *     for HIDDEN_NOSHOW_RESCUE_WINDOW_MS past the slot. Ingest un-hides one
 *     when the lookup shows a future reschedule or an archived broadcast; ids
 *     the API drops become `upstream_gone` and leave the set.
 * Moderator hides (NULL reason) and `upstream_gone` are never looked up again.
 */
export function staleScheduledSelector({
  staleMs = STALE_AFTER_MS,
  recheckMs = RECHECK_AFTER_MS,
  hiddenRecheckMs = HIDDEN_NOSHOW_RECHECK_MS,
  hiddenRescueWindowMs = HIDDEN_NOSHOW_RESCUE_WINDOW_MS,
  limit = DEFAULT_LIMIT,
}: {
  staleMs?: number;
  recheckMs?: number;
  hiddenRecheckMs?: number;
  hiddenRescueWindowMs?: number;
  limit?: number;
} = {}): SQL {
  return sql`
    SELECT s.id, s.channel_id, s.platform_video_id
    FROM stream s
    JOIN channel c ON c.id = s.channel_id
    WHERE s.platform = 'youtube'
      AND s.status = 'scheduled'
      AND c.is_active = true
      AND c.review_status = 'approved'
      AND s.scheduled_start_at IS NOT NULL
      AND s.scheduled_start_at < now() - (${staleMs} || ' milliseconds')::interval
      AND (
        (
          s.is_hidden = false
          AND s.updated_at < now() - (${recheckMs} || ' milliseconds')::interval
        )
        OR (
          s.is_hidden = true
          AND s.hidden_reason = ${HIDDEN_REASON_YOUTUBE_NOSHOW}
          AND s.updated_at < now() - (${hiddenRecheckMs} || ' milliseconds')::interval
          AND s.scheduled_start_at > now() - (${hiddenRescueWindowMs} || ' milliseconds')::interval
        )
      )
    ORDER BY s.scheduled_start_at DESC
    LIMIT ${limit}
  `;
}

/** Both policies share one bounded SQL sweep, returning only two counts. */
export async function retireStaleAutoHides(
  dbi: ReturnType<typeof db>,
): Promise<{ twitchSegmentsHidden: number; youtubeNoshowsHidden: number }> {
  const rows = await dbi.transaction(tx => tx.execute(sql`
    SELECT twitch_segments_hidden,youtube_noshows_hidden
    FROM reconcile_scheduled_streams(NULL::uuid[],NULL::uuid[])
  `));
  return {
    twitchSegmentsHidden: Number(rows[0]?.twitch_segments_hidden ?? 0),
    youtubeNoshowsHidden: Number(rows[0]?.youtube_noshows_hidden ?? 0),
  };
}

/** Finish the existing provider batch without another provider call. */
export async function finishScheduledReconciliation(
  dbi: ReturnType<typeof db>, attemptedIds: string[], goneIds: string[],
): Promise<number> {
  const rows = await dbi.transaction(tx => tx.execute(sql`
    SELECT upstream_gone_hidden FROM reconcile_scheduled_streams(
      ARRAY[${sql.join(attemptedIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[],
      ARRAY[${sql.join(goneIds.map(id => sql`${id}::uuid`), sql`, `)}]::uuid[])
  `));
  return Number(rows[0]?.upstream_gone_hidden ?? 0);
}
