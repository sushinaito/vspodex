/**
 * Low-cost presence sweep over dormant scheduled chat rooms (フリチャ).
 *
 * The continuous ingest pool no longer holds a get_live_chat poller open on
 * every free-chat room 24/7 — that polling was ~all of the worker's outbound
 * bandwidth (see pool.ts). Instead, this sweep runs every
 * CHAT_FREECHAT_SWEEP_INTERVAL_MS and issues ONE get_live_chat fetch per
 * dormant room. The initial chat page carries the room's recent message
 * history (YouTube's buffer is message-count-bound, and dormant rooms see a
 * few messages an hour), so a periodic single fetch loses essentially
 * nothing; persistEvents' ON CONFLICT dedup makes overlapping pages free.
 *
 * Each fetched action goes through the same filterAction pipeline as live
 * ingest, so what lands in chat_event is identical in shape: owner messages
 * (the streamer talking in their own フリチャ — the followed-channels
 * presence signal), roster members visiting, superchats, stickers, pins.
 *
 * When a sweep inserts an event that is actually FRESH (emitted within
 * FRESH_EVENT_WINDOW_MS), the room is reported via `onActivity` — the
 * runner promotes it back into the continuous pool for a while, so a room
 * that just woke up (owner chatting, SC flurry, pre-guerrilla buzz) gets
 * full-fidelity ingest instead of waiting out the next sweep. First-ever
 * sweeps of a room insert its historical page too; the freshness check is
 * what keeps that from promoting every room at rollout.
 *
 * Terminal masterchat errors (chat disabled, members-only, private…) put the
 * room on an in-memory 24h dead-list. The daemon restarts ~4×/day, so the
 * list resets and a dead room costs at most a few probes a day — deliberate:
 * no schema change, and rooms whose chat comes back are re-discovered.
 *
 * The sweep also heals stale `chat_ingest_state.status='active'` rows. A
 * continuous ingest that was killed mid-flight (the container's shutdown drain
 * is capped at 5s, so a slow flush never reaches markStateCompleted) leaves the
 * row 'active'; before the sweep existed the next reconcile re-subscribed the
 * room and markStateActive's upsert overwrote it, but dormant rooms are now
 * only subscribed on promotion and ended or hidden streams never, so the row
 * would otherwise sit 'active' forever. Dormant rooms are healed in the room
 * loop; ended and hidden streams never reach that loop and are healed by one D1
 * pass per sweep: one read, plus one batch only when something qualifies
 * (PostgreSQL has no such pass). The pool's live task set is the source of truth
 * for "is being ingested right now".
 *
 * Aggregates (chat_ingest_state counters) are NOT updated by the sweep —
 * they stay per-continuous-session by design (see ingest.ts caveat).
 */
import { Masterchat } from 'masterchat';
import type { Action } from 'masterchat';
import { sql, type NewChatEvent } from '@tsukimi/db';
import { db } from '../db';
import { log } from '../log';
import { filterAction } from './filter';
import { isTerminalIngestError, persistEvents } from './ingest';
// A room is swept iff it is NOT continuously ingested, so the sweep has to
// read the very same window the pool claims — hence the shared constants.
import { SCHEDULED_INGEST_LAG_MIN, SCHEDULED_INGEST_LEAD_MIN } from './pool';
import type { RosterCache } from './roster-cache';
import { assertChatStore, type ChatStore } from './store';

export const FREECHAT_SWEEP_INTERVAL_MS = parseInt(
  process.env.CHAT_FREECHAT_SWEEP_INTERVAL_MS ?? String(30 * 60_000),
  10,
);

/**
 * How recent an inserted event must be to count as "the room is active now"
 * rather than history we're seeing for the first time. Two sweep intervals:
 * anything emitted since the previous sweep is fresh by construction, and
 * the extra interval absorbs a sweep that ran long or was skipped once.
 */
const FRESH_EVENT_WINDOW_MS = 2 * FREECHAT_SWEEP_INTERVAL_MS;

/** Terminal errors bench a room for this long before we probe it again. */
const DEAD_ROOM_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * Upper bound on rooms per sweep — a runaway roster (or a bug upstream
 * flooding `stream` with scheduled rows) must not turn the sweep back into
 * the always-on firehose it replaced. VSpo-scale is ~roster-size (<40).
 */
const SWEEP_ROW_CAP = 60;

type SweepRow = {
  id: string;
  platform_video_id: string;
  youtube_channel_id: string;
  actual_start_at: Date | null;
  /** chat_ingest_state.status, or null when the room was never ingested. */
  ingest_status: string | null;
};

interface FreechatSweepOpts {
  store?: ChatStore;
  rosterCache: RosterCache;
  /**
   * Called once per room whose sweep inserted at least one fresh event.
   * The runner uses this to promote the room into continuous ingest.
   */
  onActivity: (streamId: string) => void;
  /** Rooms to skip this pass — typically the currently-promoted set. */
  getExcludedIds?: () => ReadonlySet<string>;
  /**
   * Stream ids the continuous pool has a running ingest task for. Read
   * fresh each sweep. Nothing in this set is probed OR healed — the pool
   * owns those rows, and its task will finalize the state row itself.
   */
  getActiveIngestIds?: () => ReadonlySet<string>;
}

interface FreechatSweepResult {
  swept: number;
  eventsPersisted: number;
  promoted: number;
  deadListed: number;
  /** Stale status='active' rows transitioned to 'completed' this pass. */
  healed: number;
}

export function createFreechatSweep(opts: FreechatSweepOpts) {
  const { rosterCache, onActivity, getExcludedIds, getActiveIngestIds, store } = opts;
  assertChatStore(store);
  if (store && (typeof rosterCache.usesStore !== 'function' || !rosterCache.usesStore(store))) {
    throw new Error('Native freechat sweep requires a roster cache using the same store');
  }
  /** streamId → epoch-ms until which we don't probe it. */
  const deadUntil = new Map<string, number>();

  async function sweepOnce(signal: AbortSignal): Promise<FreechatSweepResult> {
    const result: FreechatSweepResult = {
      swept: 0,
      eventsPersisted: 0,
      promoted: 0,
      deadListed: 0,
      healed: 0,
    };
    const rows = store ? await store.dormant({
      leadMinutes: SCHEDULED_INGEST_LEAD_MIN, lagMinutes: SCHEDULED_INGEST_LAG_MIN,
    }, signal) : await queryDormantRooms();
    if (rows.length >= SWEEP_ROW_CAP) {
      log.warn('chat.freechat: sweep row cap hit — some rooms not swept', {
        cap: SWEEP_ROW_CAP,
      });
    }

    const excluded = getExcludedIds?.() ?? new Set<string>();
    const activeIngests = getActiveIngestIds?.() ?? new Set<string>();
    const now = Date.now();
    // Prune expired dead-list entries so the map stays bounded.
    for (const [id, until] of deadUntil) {
      if (until <= now) deadUntil.delete(id);
    }

    // Never blocks probing: the next sweep repeats the pass. The store logs the
    // stream IDs before its write, so a lost acknowledgement cannot lose them.
    if (store) {
      try {
        const healed = await store.healOrphans([...activeIngests], signal);
        result.healed += healed.length;
        if (healed.length > 0) {
          log.info('chat.freechat: healed orphan active ingest states', {
            healed: healed.length,
          });
        }
      } catch (err) {
        log.warn('chat.freechat: orphan active-state heal failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const row of rows) {
      if (signal.aborted) break;
      if (excluded.has(row.id)) continue;
      if (activeIngests.has(row.id)) continue;

      // Not being ingested by this process (checked above), yet the state
      // row still says it is — a drain-killed session. Heal before probing
      // so the fix doesn't depend on the probe succeeding.
      if (row.ingest_status === 'active') {
        try {
          if (store) await store.heal(row.id, signal);
          else await healStaleActive(row.id);
          result.healed += 1;
          log.info('chat.freechat: healed stale active ingest state', {
            streamId: row.id,
            videoId: row.platform_video_id,
          });
        } catch (err) {
          log.warn('chat.freechat: stale-active heal failed', {
            streamId: row.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const benchedUntil = deadUntil.get(row.id);
      if (benchedUntil !== undefined && benchedUntil > Date.now()) continue;

      try {
        const { persisted, fresh } = await sweepRoom(row);
        result.swept += 1;
        result.eventsPersisted += persisted;
        if (fresh) {
          result.promoted += 1;
          onActivity(row.id);
          log.info('chat.freechat: fresh activity, promoting', {
            streamId: row.id,
            videoId: row.platform_video_id,
            persisted,
          });
        }
      } catch (err) {
        if (signal.aborted) break;
        if (isTerminalIngestError(err)) {
          deadUntil.set(row.id, Date.now() + DEAD_ROOM_COOLDOWN_MS);
          result.deadListed += 1;
          log.info('chat.freechat: room not sweepable, benching', {
            streamId: row.id,
            videoId: row.platform_video_id,
            reason: err instanceof Error ? err.message : String(err),
            cooldownMs: DEAD_ROOM_COOLDOWN_MS,
          });
        } else {
          // Transient (network, parse) — just retry on the next sweep.
          log.warn('chat.freechat: sweep fetch failed', {
            streamId: row.id,
            videoId: row.platform_video_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return result;
  }

  async function sweepRoom(
    row: SweepRow,
  ): Promise<{ persisted: number; fresh: boolean }> {
    // Direct construction (no .init()) skips the bot-challenged /watch
    // scrape — same rationale as IngestStreamOpts.youtubeChannelId.
    const mc = new Masterchat(row.platform_video_id, row.youtube_channel_id, {
      mode: 'live',
    });
    const response = await mc.fetch({ topChat: false });
    const actions: Action[] = response.actions ?? [];

    const events: NewChatEvent[] = [];
    for (const action of actions) {
      const ev = filterAction(action, {
        streamId: row.id,
        actualStartAt: row.actual_start_at,
        lookupRosterChannel: (id) => rosterCache.lookup(id),
      });
      if (ev) events.push(ev);
    }

    const persisted = await persistEvents(events, store);
    // Fresh = we inserted something AND at least one event was emitted
    // recently. `persisted > 0` alone would promote every room on its
    // first-ever sweep (historical page); a fresh timestamp alone would
    // re-promote on every sweep until the event ages out of the window even
    // though it's already stored.
    const freshCutoff = Date.now() - FRESH_EVENT_WINDOW_MS;
    const fresh =
      persisted > 0 &&
      events.some((ev) => {
        const ts =
          ev.tsEmitted instanceof Date
            ? ev.tsEmitted.getTime()
            : Date.parse(String(ev.tsEmitted));
        return Number.isFinite(ts) && ts >= freshCutoff;
      });
    return { persisted, fresh };
  }

  /**
   * The complement of pool.ts's scheduled window: scheduled rooms whose
   * start time is NULL, long past, or far future.
   *
   * Rooms whose last continuous ingest ended 'skipped' (DisabledChat /
   * members-only / private / 403) are held out for 6h from that verdict,
   * then become candidates again — the same cooldown pool.ts applies to
   * near-window rooms. It cannot be a permanent exclusion: 'skipped' also
   * covers transient server-side denials, and a フリチャ's far-future
   * scheduled_start_at means the pool's near-window pass never comes round
   * to re-probe it. If the room really is dead, the probe fails terminally
   * and the in-memory dead-list benches it for 24h.
   */
  async function queryDormantRooms(): Promise<SweepRow[]> {
    return await db().execute<SweepRow>(sql`
      SELECT s.id,
             s.platform_video_id,
             cpl.platform_channel_id AS youtube_channel_id,
             s.actual_start_at,
             cis.status AS ingest_status
      FROM stream s
      JOIN channel c ON c.id = s.channel_id
      JOIN channel_platform_link cpl ON cpl.channel_id = c.id AND cpl.platform = 'youtube'
      LEFT JOIN chat_ingest_state cis ON cis.stream_id = s.id
      WHERE s.platform = 'youtube'
        AND s.is_hidden = false
        AND s.is_members_only = false
        AND c.is_active = true
        AND c.review_status = 'approved'
        AND s.status = 'scheduled'
        AND (
          s.scheduled_start_at IS NULL
          OR s.scheduled_start_at >= NOW() + ${SCHEDULED_INGEST_LEAD_MIN} * INTERVAL '1 minute'
          OR s.scheduled_start_at <= NOW() - ${SCHEDULED_INGEST_LAG_MIN} * INTERVAL '1 minute'
        )
        AND (
          cis.stream_id IS NULL
          OR cis.status <> 'skipped'
          OR cis.updated_at < NOW() - INTERVAL '6 hours'
        )
      ORDER BY s.scheduled_start_at ASC NULLS LAST
      LIMIT ${SWEEP_ROW_CAP}
    `);
  }

  /**
   * Transition a stale 'active' row to 'completed' — the status the aborted
   * ingest would have written had its drain finished. Compare-and-set on
   * status so a session that finalized between our SELECT and this UPDATE
   * (or one owned by an overlapping instance during a deploy) is left as it
   * is. ingest.ts's markStateCompleted is unconditional by design (the task
   * owns its row); this one must not be.
   */
  async function healStaleActive(streamId: string): Promise<void> {
    await db().execute(sql`
      UPDATE chat_ingest_state
      SET status = 'completed',
          ended_at = NOW(),
          updated_at = NOW()
      WHERE stream_id = ${streamId}::uuid
        AND status = 'active'
    `);
  }

  return { sweepOnce };
}
