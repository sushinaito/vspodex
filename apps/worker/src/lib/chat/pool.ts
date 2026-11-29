/**
 * Chat-ingest pool — manages one ingestStream task per eligible YouTube stream.
 *
 * Reconcile-driven: on each call to `reconcile()`, we diff the currently
 * eligible (live or chat-bearing scheduled), non-members-only YouTube streams
 * against our active task set and either subscribe (start a new ingest) or
 * unsubscribe (abort an existing one). The poll loop calls reconcile() once
 * per tick; that doubles as the rehydrate-on-startup path (when the worker
 * boots, no tasks are active, so the first reconcile starts everything
 * fresh).
 *
 * Scheduled streams are only ingested continuously inside a window around
 * their scheduled_start_at. YouTube "free chat" rooms (フリチャ) sit at
 * status='scheduled' permanently while serving live chat, and ingesting all
 * ~roster-size of them 24/7 was the dominant source of the worker's outbound
 * bandwidth (~30 MB/h of get_live_chat polling against Render's 5 GB/mo
 * Hobby allowance — 2026-08-31). Outside the window, dormant rooms are
 * covered by the low-cost freechat sweep (freechat-sweep.ts), which can
 * promote a room back into this pool when it sees fresh activity — the
 * promotion set is injected via `getPromotedIds` and bypasses the window
 * and the 6h probe cooldown, but not the common visibility filters.
 *
 * We cap concurrent ingests via MAX_CONCURRENT_INGESTS — for VSpo-scale this
 * is currently far above the steady-state count of live streams (~5-15 at
 * peak) plus near-window scheduled rooms, but defends against a runaway
 * condition.
 */
import { sql } from '@tsukimi/db';
import { db } from '../db';
import { log } from '../log';
import { ingestStream } from './ingest';
import type { RosterCache } from './roster-cache';
import { assertChatStore, type ChatStore } from './store';

const MAX_CONCURRENT_INGESTS = parseInt(process.env.CHAT_MAX_CONCURRENT ?? '40', 10);

/**
 * Continuous-ingest window for scheduled streams, in minutes around
 * scheduled_start_at: start ingesting LEAD minutes before the announced
 * start (pre-live waiting chat + instant pickup at go-live), keep it for
 * LAG minutes past it (streamers routinely start late; once actually live
 * the row is status='live' and the window no longer matters).
 */
export const SCHEDULED_INGEST_LEAD_MIN = parseInt(
  process.env.CHAT_SCHEDULED_INGEST_LEAD_MIN ?? '60',
  10,
);
export const SCHEDULED_INGEST_LAG_MIN = parseInt(
  process.env.CHAT_SCHEDULED_INGEST_LAG_MIN ?? '120',
  10,
);

/**
 * How long to wait before re-subscribing a stream whose ingest task ended by
 * itself while the stream was still live.
 *
 * We DO want to resubscribe — a task that died on an unparseable chat action
 * used to leave the stream blind for its entire remaining runtime. But
 * reconcile runs every 30s, so resubscribing unconditionally would spin on a
 * stream that fails immediately every time. One cooldown window bounds that to
 * a few attempts per stream while still recovering within a couple of minutes.
 *
 * It also covers the benign case: a task that exited because chat genuinely
 * ended, on a stream still flagged live, has nothing to gain from an instant
 * retry either.
 */
const RESUBSCRIBE_COOLDOWN_MS = parseInt(
  process.env.CHAT_RESUBSCRIBE_COOLDOWN_MS ?? '120000',
  10,
);

// Type alias rather than interface: `db().execute<T>()` requires
// `T extends Record<string, unknown>`, which closed type literals satisfy
// but augmentable interfaces don't.
type LiveStreamRow = {
  id: string;
  platform_video_id: string;
  /** YouTube channel id (UCxxxx) for the host. Used by ingestStream to
   * skip masterchat's /watch scrape — see ingest.ts for the rationale. */
  youtube_channel_id: string;
  actual_start_at: Date | null;
};

interface ActiveTask {
  controller: AbortController;
  task: Promise<void>;
}

export class ChatIngestPool {
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly draining = new Map<string, ActiveTask>();
  private stopped = false;
  /**
   * streamId → earliest epoch-ms at which we may resubscribe it. Populated
   * when a task releases its own slot; entries are dropped once the stream
   * leaves the live set, so this stays bounded by concurrent live streams.
   */
  private readonly resubscribeAfter = new Map<string, number>();

  constructor(
    private readonly rosterCache: RosterCache,
    private readonly parentSignal: AbortSignal,
    /**
     * Stream ids the freechat sweep has promoted into continuous ingest.
     * Read fresh on every reconcile so expiry (owned by the caller) takes
     * effect on the next tick without extra plumbing.
     */
    private readonly getPromotedIds: () => string[] = () => [],
    private readonly store?: ChatStore,
  ) {
    assertChatStore(store);
    if (store && (typeof rosterCache.usesStore !== 'function' || !rosterCache.usesStore(store))) {
      throw new Error('Native chat pool requires a roster cache using the same store');
    }
    parentSignal.addEventListener(
      'abort',
      () => {
        for (const { controller } of this.tasks.values()) controller.abort();
      },
      { once: true },
    );
  }

  /**
   * Diff active tasks against the current set of live, non-members-only
   * YouTube streams. Start new ingests for streams that just went live,
   * tear down ingests for streams that went ended/hidden.
   */
  async reconcile(): Promise<void> {
    if (this.stopped || this.parentSignal.aborted) return;

    const rows = await this.queryLiveStreams();
    if (this.stopped || this.parentSignal.aborted) return;
    const liveIds = new Set(rows.map((r) => r.id));

    // Tear-down: streams no longer live (or hidden, or now flagged
    // members-only). Aborting the controller wakes the ingest loop's
    // `signal.aborted` check; it flushes any pending events and marks
    // status='completed' before returning.
    for (const [streamId, task] of this.tasks) {
      if (!liveIds.has(streamId)) {
        log.info('chat.pool: unsubscribe', { streamId });
        task.controller.abort();
        this.tasks.delete(streamId);
        this.draining.set(streamId, task);
      }
    }

    // Forget cooldowns for streams that are no longer candidates, so the map
    // doesn't accumulate an entry per stream we've ever ingested.
    for (const streamId of this.resubscribeAfter.keys()) {
      if (!liveIds.has(streamId)) this.resubscribeAfter.delete(streamId);
    }

    // Start-up: streams that went live since last reconcile. Subject to
    // the concurrency cap.
    const now = Date.now();
    for (const row of rows) {
      if (this.tasks.has(row.id) || this.draining.has(row.id)) continue;
      const cooldownUntil = this.resubscribeAfter.get(row.id);
      if (cooldownUntil !== undefined && cooldownUntil > now) continue;
      if (this.tasks.size + this.draining.size >= MAX_CONCURRENT_INGESTS) {
        log.warn('chat.pool: concurrency cap hit, skipping', {
          streamId: row.id,
          cap: MAX_CONCURRENT_INGESTS,
          active: this.tasks.size,
        });
        break;
      }
      this.subscribe(row);
    }
  }

  /** Number of active subscriptions; final drains remain separately owned. */
  size(): number {
    return this.tasks.size;
  }

  /**
   * Stream ids with an active subscription or pending final drain — a snapshot.
   * The freechat sweep treats this as the source of truth for "this
   * process is ingesting it", both to avoid double-fetching and to know
   * which stale status='active' rows are safe to heal.
   */
  activeIds(): ReadonlySet<string> {
    return new Set([...this.tasks.keys(), ...this.draining.keys()]);
  }

  /**
   * Stop all ingests and wait for them to flush + finalize. Called on
   * worker shutdown after the parent signal aborts.
   */
  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const { controller } of this.tasks.values()) controller.abort();
    await Promise.allSettled([...this.tasks.values(), ...this.draining.values()].map((t) => t.task));
    this.tasks.clear();
    this.draining.clear();
  }

  private subscribe(row: LiveStreamRow): void {
    const controller = new AbortController();
    // Wire parent shutdown → per-task abort.
    const parentAbort = () => controller.abort();
    this.parentSignal.addEventListener('abort', parentAbort, { once: true });

    const task = ingestStream({
      streamId: row.id,
      videoId: row.platform_video_id,
      youtubeChannelId: row.youtube_channel_id,
      actualStartAt: row.actual_start_at,
      mode: 'live',
      ...(this.store ? { store: this.store } : {}),
      rosterCache: this.rosterCache,
      signal: controller.signal,
    })
      .catch((err) =>
        log.error('chat.pool: ingest task crashed', err, { streamId: row.id }),
      )
      .finally(() => {
        this.parentSignal.removeEventListener('abort', parentAbort);
        // A deliberately unsubscribed session still owns its final write.
        // Release that ownership only after the task has actually settled.
        if (this.draining.get(row.id)?.task === task) this.draining.delete(row.id);
        // Natural completion keeps the existing retry cooldown.
        if (!controller.signal.aborted && this.tasks.get(row.id)?.task === task) {
          this.tasks.delete(row.id);
          this.resubscribeAfter.set(row.id, Date.now() + RESUBSCRIBE_COOLDOWN_MS);
          log.info('chat.pool: slot released, will retry', {
            streamId: row.id,
            videoId: row.platform_video_id,
            cooldownMs: RESUBSCRIBE_COOLDOWN_MS,
          });
        }
      });

    this.tasks.set(row.id, { controller, task });
    log.info('chat.pool: subscribe', {
      streamId: row.id,
      videoId: row.platform_video_id,
      active: this.tasks.size,
    });
  }

  /**
   * Streams eligible for continuous chat ingest. Includes:
   *   - All live YouTube streams (status='live')
   *   - Scheduled YouTube streams inside the LEAD/LAG window around
   *     scheduled_start_at that also look ingestable — i.e. either never
   *     probed yet, currently being ingested, or whose last probe is older
   *     than 6h. The 6h cooldown prevents tight re-probing of scheduled
   *     premieres that have no live chat (those land in 'completed' with
   *     zero events, or 'skipped' if masterchat throws
   *     DisabledChat/Unavailable).
   *   - Scheduled streams promoted by the freechat sweep, regardless of
   *     window or probe cooldown: the sweep just saw fresh chat activity in
   *     the room, so a cooldown stamped by the gating teardown (the abort
   *     marks the row 'completed' with a fresh updated_at) must not block
   *     the resubscribe.
   *
   * Dormant フリチャ — scheduled forever with a NULL / far-future / long-past
   * start time — match none of these; the freechat sweep owns them.
   *
   * Common filters (always applied): non-members-only, non-hidden, approved
   * channel, YouTube platform.
   */
  private async queryLiveStreams(): Promise<LiveStreamRow[]> {
    const promoted = this.getPromotedIds();
    if (this.store) return this.store.live(promoted, {
      leadMinutes: SCHEDULED_INGEST_LEAD_MIN, lagMinutes: SCHEDULED_INGEST_LAG_MIN,
    }, this.parentSignal);
    const promotedClause =
      promoted.length > 0
        ? sql`OR s.id IN (${sql.join(
            promoted.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;
    return await db().execute<LiveStreamRow>(sql`
      SELECT s.id,
             s.platform_video_id,
             cpl.platform_channel_id AS youtube_channel_id,
             s.actual_start_at
      FROM stream s
      JOIN channel c ON c.id = s.channel_id
      JOIN channel_platform_link cpl ON cpl.channel_id = c.id AND cpl.platform = 'youtube'
      LEFT JOIN chat_ingest_state cis ON cis.stream_id = s.id
      WHERE s.platform = 'youtube'
        AND s.is_hidden = false
        AND s.is_members_only = false
        AND c.is_active = true
        AND c.review_status = 'approved'
        AND (
          s.status = 'live'
          OR (
            s.status = 'scheduled'
            AND (
              (
                s.scheduled_start_at IS NOT NULL
                AND s.scheduled_start_at < NOW() + ${SCHEDULED_INGEST_LEAD_MIN} * INTERVAL '1 minute'
                AND s.scheduled_start_at > NOW() - ${SCHEDULED_INGEST_LAG_MIN} * INTERVAL '1 minute'
                AND (
                  cis.stream_id IS NULL
                  OR cis.status = 'active'
                  OR cis.updated_at < NOW() - INTERVAL '6 hours'
                )
              )
              ${promotedClause}
            )
          )
        )
      -- Live streams must win a concurrency slot before scheduled rooms:
      -- reconcile() iterates this list in order and breaks at
      -- MAX_CONCURRENT_INGESTS, so live rows have to sort first or they get
      -- silently dropped if the cap is ever saturated.
      ORDER BY (s.status = 'live') DESC,
               s.actual_start_at ASC NULLS LAST
    `);
  }
}
