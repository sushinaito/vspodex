/**
 * Backfill collab events from existing classified streams.
 *
 * Default is the hashtag/bracket pass only: walk classified (and unclassified)
 * streams not yet in an event, run tryGroupStreamByHashtag then
 * tryGroupStreamByBracketLabel. Idempotent. Used to populate events from
 * history without re-classifying anything.
 *
 * The collab-overlap sweep is live+scheduled only and already runs inside
 * classifyStreamsTick (`sweepCollabOverlapEvents`). `--overlap-only` remains
 * as an explicit ops escape hatch for a one-shot overlap pass.
 *
 * Usage:
 *   tsukimi-worker detect-events                  # hashtag/bracket backfill
 *   tsukimi-worker detect-events --hashtag-only   # same as default
 *   tsukimi-worker detect-events --overlap-only   # skip hashtag; overlap sweep only
 *
 * Safe to re-run. Streams already attached to an event are skipped by the
 * grouping logic.
 */
import { sql } from 'drizzle-orm';
import { db, type WorkerDb } from '../lib/db';
import { log } from '../lib/log';
import {
  tryGroupStreamByHashtag,
  tryGroupStreamByBracketLabel,
  sweepCollabOverlapEvents,
} from '../lib/group-events';
import { assertEventBackfillStore, type EventBackfillStore } from '../lib/commands/event-backfill-store';
import { runNativeHashtagBackfill } from '../lib/commands/event-backfill';

const HASHTAG_BATCH = 100;
/** Backfill scans the entire history of classified streams; we want any two
 * streams that ever shared a hashtag to form an event, regardless of how far
 * apart they were broadcast. 5 years comfortably covers VSpo's archives. */
const BACKFILL_PEER_WINDOW_HOURS = 24 * 365 * 5;

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL passes run exactly as before.
 */
export async function runDetectEvents({ signal, store }: { signal: AbortSignal; store?: EventBackfillStore }) {
  const argv = process.argv.slice(3); // skip [node, script, command]
  // `--hashtag-only` is accepted as an alias of the default (hashtag/bracket
  // backfill). Overlap is live+scheduled and already runs in classify tick.
  const overlapOnly = argv.includes('--overlap-only');
  if (store) assertEventBackfillStore(store);

  if (!overlapOnly) {
    log.info('events: starting hashtag backfill');
    if (store) await runNativeHashtagBackfill(store, signal, BACKFILL_PEER_WINDOW_HOURS);
    else await runHashtagBackfill(signal);
  }
  if (overlapOnly) {
    log.info('events: starting collab-overlap sweep');
    const grouped = store ? await store.sweepCollabOverlapEvents() : await sweepCollabOverlapEvents(db());
    log.info('events: collab-overlap sweep complete', { grouped });
  }
}

async function runHashtagBackfill(signal: AbortSignal) {
  const dbi = db();
  let totalCreated = 0;
  let totalJoined = 0;
  let totalScanned = 0;

  // Iterate in batches of HASHTAG_BATCH, keyset-paginated on the compound
  // (created_at, id) cursor (see StreamCursor) with an "until empty" loop.
  // Streams that fail grouping (no peers, no tag) are permanently skipped on
  // this run — they'll be re-checked next backfill or when a peer arrives
  // later (at which point classifyStreamsTick promotes them via
  // tryGroupStreamByHashtag from the OTHER side).
  //
  // Hashtag detection is purely title-based; we deliberately do NOT gate on
  // stream_classification here. A scheduled tournament with 30 participants
  // shouldn't have to wait for Gemini to classify every one of them before
  // they can group — and the LLM's daily-quota cap could leave half a roster
  // permanently ungrouped if we tied them together.
  let cursor: StreamCursor | null = null;
  while (!signal.aborted) {
    const candidates = await pickUngroupedStreams(dbi, HASHTAG_BATCH, cursor);
    if (candidates.length === 0) break;

    for (const c of candidates) {
      if (signal.aborted) break;
      try {
        // Raw SQL execute returns timestamps as ISO strings, not Date — coerce
        // before passing into the grouping helpers (which expect Date).
        const groupingRow = {
          id: c.id,
          channelId: c.channelId,
          title: c.title,
          scheduledStartAt: c.scheduledStartAt ? new Date(c.scheduledStartAt) : null,
          actualStartAt: c.actualStartAt ? new Date(c.actualStartAt) : null,
          actualEndAt: c.actualEndAt ? new Date(c.actualEndAt) : null,
          status: c.status,
          createdAt: new Date(c.createdAt),
        };
        let grouped = await tryGroupStreamByHashtag(
          dbi,
          groupingRow,
          BACKFILL_PEER_WINDOW_HOURS,
        );
        // Bracket-anchored events (【VCR RUST】 etc.) — same backfill pass,
        // keyed on the label with this stream's classified game stripped.
        if (!grouped) {
          grouped = await tryGroupStreamByBracketLabel(
            dbi,
            groupingRow,
            c.gameCanonical ?? null,
            BACKFILL_PEER_WINDOW_HOURS,
          );
        }
        if (grouped) {
          if (grouped.created) totalCreated += 1;
          else totalJoined += 1;
        }
      } catch (err) {
        log.error('events: hashtag-backfill row failed', err, { streamId: c.id });
      }
      totalScanned += 1;
    }
    cursor = nextStreamCursor(candidates);
  }

  log.info('events: hashtag backfill done', {
    scanned: totalScanned,
    created: totalCreated,
    joined: totalJoined,
  });
}

/**
 * Keyset cursor for the backfill scan: the (created_at, id) of the last row of
 * the previous batch. `created_at` alone is NOT unique enough — stream.created_at
 * defaults to now(), which is TRANSACTION start time, and ingest upserts a whole
 * poll snapshot in one multi-VALUES statement (backfill-archives feeds it up to
 * 10k rows at a time). Byte-identical created_at across dozens of rows is normal,
 * so a batch boundary routinely lands in the middle of such a group.
 *
 * Both halves stay as the STRINGS raw `db.execute` handed back. Do not round-trip
 * them through `Date`: besides the well-known bind hazard (a JS Date interpolated
 * into raw execute throws ERR_INVALID_ARG_TYPE in postgres-js), Date is
 * millisecond-precision while timestamptz is microsecond-precision — truncating
 * the cursor down to whole ms would re-introduce the very skip this type exists
 * to prevent, for rows landing inside the truncated sub-millisecond window.
 */
export type StreamCursor = { createdAt: string; id: string };

export function nextStreamCursor(
  rows: ReadonlyArray<{ id: string; createdAt: string }>,
): StreamCursor | null {
  const last = rows[rows.length - 1];
  if (!last) return null;
  return { createdAt: last.createdAt, id: last.id };
}

/**
 * `AND (created_at, id) < (cursor)` — Postgres row-value comparison, which is
 * exactly the "strictly after this row in (created_at DESC, id DESC) order"
 * predicate. Must be paired with that same ORDER BY or it silently skips rows.
 * Empty fragment on the first batch.
 */
export function buildStreamCursorClause(cursor: StreamCursor | null) {
  return cursor
    ? sql`AND (s.created_at, s.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
    : sql``;
}

async function pickUngroupedStreams(
  dbi: WorkerDb,
  batch: number,
  cursor: StreamCursor | null,
) {
  // Pass the cursor halves as parameterized strings with explicit casts. Some
  // versions of postgres-js + drizzle's sql template don't auto-bind Date
  // objects when interpolated through nested sql`` fragments — going through
  // string + explicit cast sidesteps the binding-type mismatch.
  const cursorClause = buildStreamCursorClause(cursor);
  return (await dbi.execute(sql`
    SELECT
      s.id,
      s.channel_id      AS "channelId",
      s.title,
      s.scheduled_start_at AS "scheduledStartAt",
      s.actual_start_at AS "actualStartAt",
      s.actual_end_at   AS "actualEndAt",
      s.status,
      s.created_at      AS "createdAt",
      sc.game_canonical AS "gameCanonical"
    FROM stream s
    LEFT JOIN stream_event_stream ses ON ses.stream_id = s.id
    LEFT JOIN stream_classification sc ON sc.stream_id = s.id
    WHERE ses.stream_id IS NULL
      AND s.is_hidden = false
      ${cursorClause}
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT ${batch}
  `)) as Array<{
    id: string;
    channelId: string;
    title: string;
    scheduledStartAt: string | null;
    actualStartAt: string | null;
    actualEndAt: string | null;
    status: 'scheduled' | 'live' | 'ended';
    createdAt: string;
    gameCanonical: string | null;
  }>;
}
