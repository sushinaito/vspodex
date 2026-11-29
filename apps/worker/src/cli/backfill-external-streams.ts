/**
 * One-shot CLI: walk every approved external_streamer row and spawn (or
 * refresh) its temporary external_stream watch page.
 *
 * Used after the agency seed lands — by the time this runs, dozens of
 * external streamers exist as `approved` but have no `external_stream`
 * row yet because the classifier only kicks off the fetch when it
 * RE-encounters them in a host description. Without this backfill the
 * first chip click would 404 until the next host stream mentions the
 * external again.
 *
 * Runs sequentially with a small sleep between calls so we don't spike
 * YouTube quota. fetchAndUpsertExternalStream short-circuits when a
 * fresh row exists, so re-running is cheap.
 *
 * Flags:
 *   --id <uuid>       Only this external_streamer (repeatable). The way to
 *                     replay one talent against prod after a fix.
 *   --refresh-ended   Re-resolve past an unexpired `ended` row, as the
 *                     live-host refresh sweep does.
 */
import { externalLiveEnabled, sql } from '@tsukimi/db';
import { db } from '../lib/db';
import { log, sleep } from '../lib/log';
import { fetchAndUpsertExternalStream } from '../lib/external-stream-fetch';
import { assertExternalBackfillStore, type ExternalBackfillStore } from '../lib/commands/external-backfill-store';

// Between-call delay so we don't burst the YouTube quota allotment.
// fetchChannelSnapshot is 3 units; 250ms = ~12 calls/sec = ~36 units/sec
// which is well inside the per-minute write quotas. Conservative.
const PER_CALL_DELAY_MS = 250;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseBackfillArgs(argv: string[]): { ids: string[]; refreshEnded: boolean } {
  const ids: string[] = [];
  let refreshEnded = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--id') {
      const value = argv[++i];
      if (value) ids.push(value);
    } else if (arg?.startsWith('--id=')) {
      ids.push(arg.slice('--id='.length));
    } else if (arg === '--refresh-ended') {
      refreshEnded = true;
    }
  }
  const bad = ids.filter((id) => !UUID_RE.test(id));
  if (bad.length > 0) throw new Error(`--id expects uuids, got: ${bad.join(', ')}`);
  return { ids, refreshEnded };
}

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL queries run exactly as before.
 * Natively the refresh is demand on the permanent external-live queue, so
 * the command refuses, before any I/O, unless EXTERNAL_LIVE_PAGES_ENABLED=1.
 */
export async function runBackfillExternalStreams({ signal, store }: { signal: AbortSignal; store?: ExternalBackfillStore }) {
  const { ids, refreshEnded } = parseBackfillArgs(process.argv.slice(3));
  if (store) {
    assertExternalBackfillStore(store);
    if (!externalLiveEnabled()) {
      throw new Error('backfill-external-streams on D1 requires EXTERNAL_LIVE_PAGES_ENABLED=1; the direct fetch is PostgreSQL-only');
    }
  }
  const dbi = store ? undefined : db();
  // Per-element `::uuid` binds — an `ANY(::uuid[])` bind throws through this
  // driver (see memory: drizzle_uuid_array_param).
  const idFilter =
    ids.length > 0
      ? sql`AND id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``;
  // Order by created_at ASC so the freshest seeds (probably the ones the
  // user just inserted via the fleet) end up at the tail — most-recent
  // failures will be at the bottom of the log for easy scanning.
  // Either slot may carry the checkable account: a YouTube-primary identity
  // with only a Twitch login in its secondary slot is still fetchable.
  const rows = store ? await store.streamers(ids) : (await dbi!.execute(sql`
    SELECT id, display_name, platform, platform_handle, platform_channel_id
    FROM external_streamer
    WHERE review_status = 'approved'
      AND platform IN ('youtube', 'twitch')
      AND (platform_channel_id IS NOT NULL OR platform_handle IS NOT NULL
        OR secondary_channel_id IS NOT NULL OR secondary_handle IS NOT NULL)
      ${idFilter}
    ORDER BY created_at ASC
  `)) as Array<{
    id: string;
    display_name: string | null;
    platform: string;
    platform_handle: string | null;
    platform_channel_id: string | null;
  }>;

  log.info('backfill-external-streams: starting', { total: rows.length });

  const counts = {
    created: 0,
    updated: 0,
    already_fresh: 0,
    no_recent_stream: 0,
    unsupported_platform: 0,
    no_channel_id: 0,
    quota_throttled: 0,
    error: 0,
  };

  for (let i = 0; i < rows.length; i++) {
    if (signal.aborted) {
      log.warn('backfill-external-streams: aborted', { processed: i, total: rows.length });
      break;
    }
    const r = rows[i];
    if (!r) continue;
    try {
      const result = await fetchAndUpsertExternalStream(r.id, null, {
        signal,
        refreshEnded,
        ...(store ? { liveQueue: store.liveQueue } : {}),
      });
      switch (result.status) {
        case 'created':
          counts.created += 1;
          break;
        case 'updated':
          counts.updated += 1;
          break;
        case 'skipped_already_fresh':
          counts.already_fresh += 1;
          break;
        case 'skipped_no_recent_stream':
          counts.no_recent_stream += 1;
          break;
        case 'skipped_unsupported_platform':
          counts.unsupported_platform += 1;
          break;
        case 'skipped_no_channel_id':
          counts.no_channel_id += 1;
          break;
        case 'skipped_quota':
          // Any throttle mode aborts the walk: at 3 units a row, a roster
          // sweep is exactly the spend the 80% live-only band exists to stop.
          counts.quota_throttled += 1;
          log.warn('backfill-external-streams: YouTube quota throttled, aborting', {
            mode: result.quotaMode,
          });
          break;
        case 'skipped_not_approved':
          // Shouldn't happen given the SELECT — review_status changed mid-pass.
          break;
        case 'error':
          counts.error += 1;
          log.warn('backfill-external-streams: row error', {
            externalStreamerId: r.id,
            displayName: r.display_name,
            error: result.error,
          });
          break;
      }
      if (result.status === 'skipped_quota') break;
    } catch (err) {
      counts.error += 1;
      log.error('backfill-external-streams: row threw', err, {
        externalStreamerId: r.id,
        displayName: r.display_name,
      });
    }
    // Log a progress line every 25 rows so the user can tell the worker
    // is alive on long runs. The cap above means rows×250ms = ~5min for
    // 1000 rows worst case.
    if ((i + 1) % 25 === 0) {
      log.info('backfill-external-streams: progress', { done: i + 1, total: rows.length, ...counts });
    }
    if (i + 1 < rows.length) await sleep(PER_CALL_DELAY_MS, signal);
  }

  log.info('backfill-external-streams: done', { ...counts });
}
