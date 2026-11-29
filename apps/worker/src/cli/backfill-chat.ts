/**
 * Backfill chat events from archived YouTube streams via masterchat's
 * `get_live_chat_replay` endpoint. Runs each stream serially — replay
 * iteration is bandwidth-bound, not CPU-bound, and we'd rather not blast
 * YouTube with N concurrent walks per a single backfill invocation.
 *
 * Idempotent: chat_event rows have UNIQUE (stream_id, action_id), and we
 * skip streams that already have chat_ingest_state.status = 'completed'
 * unless --redo is passed.
 *
 * Usage:
 *   tsukimi-worker backfill-chat --stream-id=<uuid>      # one stream
 *   tsukimi-worker backfill-chat --since-days=90         # last 90d (default)
 *   tsukimi-worker backfill-chat --since-days=90 --redo  # re-walk completed
 *   tsukimi-worker backfill-chat --limit=20              # cap streams processed
 */
import { sql } from '@tsukimi/db';
import { db } from '../lib/db';
import { log } from '../lib/log';
import { RosterCache } from '../lib/chat/roster-cache';
import { ingestStream } from '../lib/chat/ingest';
import { assertChatStore, type ChatStore, type ChatBackfillArgs as BackfillArgs } from '../lib/chat/store';

type ArchivedStreamRow = {
  id: string;
  platform_video_id: string;
  youtube_channel_id: string;
  actual_start_at: Date | null;
};


export async function runBackfillChat({
  signal,
  store,
}: {
  signal: AbortSignal;
  store?: ChatStore;
}): Promise<void> {
  assertChatStore(store);
  if (store && signal.aborted) return;
  const args = parseArgs(process.argv.slice(3));
  log.info('backfill-chat: starting', { ...args });

  const roster = new RosterCache(undefined, store);
  try {
    await roster.refresh();
  } catch (err) {
    log.error('backfill-chat: initial roster refresh failed; aborting', err);
    return;
  }

  const streams = store ? await store.archived(args, signal) : await fetchTargetStreams(args);
  log.info('backfill-chat: target streams selected', { count: streams.length });

  let done = 0;
  let failed = 0;
  for (const s of streams) {
    if (signal.aborted) {
      log.info('backfill-chat: aborted', { done, failed, remaining: streams.length - done - failed });
      break;
    }

    log.info('backfill-chat: ingesting', {
      streamId: s.id,
      videoId: s.platform_video_id,
      index: done + failed + 1,
      total: streams.length,
    });
    try {
      await ingestStream({
        streamId: s.id,
        videoId: s.platform_video_id,
        youtubeChannelId: s.youtube_channel_id,
        actualStartAt: s.actual_start_at,
        mode: 'replay',
        store,
        rosterCache: roster,
        signal,
      });
      done += 1;
    } catch (err) {
      // ingestStream catches its own terminal errors and writes them to
      // chat_ingest_state. An exception escaping here is unexpected — log
      // and continue with the next stream rather than crashing the run.
      failed += 1;
      log.error('backfill-chat: unexpected error', err, { streamId: s.id });
    }
  }

  log.info('backfill-chat: complete', {
    done,
    failed,
    total: streams.length,
  });
}

function parseArgs(argv: string[]): BackfillArgs {
  const out: BackfillArgs = { sinceDays: 90, redo: false };
  for (const a of argv) {
    if (a.startsWith('--stream-id=')) out.streamId = a.slice('--stream-id='.length);
    else if (a.startsWith('--since-days=')) {
      const n = parseInt(a.slice('--since-days='.length), 10);
      if (Number.isFinite(n) && n > 0) out.sinceDays = n;
    } else if (a.startsWith('--limit=')) {
      const n = parseInt(a.slice('--limit='.length), 10);
      if (Number.isFinite(n) && n > 0) out.limit = n;
    } else if (a === '--redo') {
      out.redo = true;
    }
  }
  return out;
}

async function fetchTargetStreams(args: BackfillArgs): Promise<ArchivedStreamRow[]> {
  if (args.streamId) {
    // Explicit stream id — bypass filters so the operator can re-test a
    // single stream regardless of state.
    return await db().execute<ArchivedStreamRow>(sql`
      SELECT s.id,
             s.platform_video_id,
             cpl.platform_channel_id AS youtube_channel_id,
             s.actual_start_at
      FROM stream s
      JOIN channel_platform_link cpl ON cpl.channel_id = s.channel_id AND cpl.platform = 'youtube'
      WHERE s.id = ${args.streamId}
    `);
  }

  const limitClause = args.limit ? sql`LIMIT ${args.limit}` : sql``;
  // Skip streams we've already completed — unless --redo.
  const completedFilter = args.redo
    ? sql``
    : sql`AND NOT EXISTS (
        SELECT 1 FROM chat_ingest_state cis
        WHERE cis.stream_id = s.id AND cis.status = 'completed'
      )`;

  return await db().execute<ArchivedStreamRow>(sql`
    SELECT s.id,
           s.platform_video_id,
           cpl.platform_channel_id AS youtube_channel_id,
           s.actual_start_at
    FROM stream s
    JOIN channel c ON c.id = s.channel_id
    JOIN channel_platform_link cpl ON cpl.channel_id = c.id AND cpl.platform = 'youtube'
    WHERE s.status = 'ended'
      AND s.platform = 'youtube'
      AND s.is_hidden = false
      AND s.is_members_only = false
      AND s.has_archive = true
      AND c.is_active = true
      AND c.review_status = 'approved'
      AND s.actual_start_at >= now() - (${args.sinceDays}::int * interval '1 day')
      ${completedFilter}
    ORDER BY s.actual_start_at DESC
    ${limitClause}
  `);
}
