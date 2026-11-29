/**
 * Walk an approved clip channel's full upload history once, so a
 * newly-approved clipper doesn't start with only its 50 newest videos.
 *
 * Cost: 1 + 2·ceil(N/50) units per channel — one uploads page per 50, plus a
 * videos.list enrichment per 50 new ids. 200 channels × ~300 clips ≈ 2,600
 * units, one-time.
 *
 * Distinct from `poll-clips`, which walks only the newest page on a schedule.
 * Run this once after approving a batch of channels.
 *
 * Usage:
 *   tsukimi-worker backfill-clips [--limit N] [--max-videos N] [--channel <UC…>]
 */
import { clipChannel, eq, and, sql, type ClipLanguage } from '@tsukimi/db';
import { PlatformError } from '@tsukimi/platform';
import { db } from '../lib/db';
import { log } from '../lib/log';
import { getQuotaSnapshot } from '../lib/quota';
import { pushRevalidate } from '../lib/revalidate';
import { ingestClipChannel } from '../lib/clip/ingest';
import { reattributeOrphanClips, resetClipAliasCache } from '../lib/clip/talent';
import { assertClipBackfillStore, type ClipBackfillStore } from '../lib/commands/clip-backfill-store';

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL queries run exactly as before.
 * Ingest, quota admission and orphan repair are the shared clip code on both
 * paths; natively they run on the runtime's clip store.
 */
export async function runBackfillClips({ signal, store }: { signal: AbortSignal; store?: ClipBackfillStore }) {
  const argv = process.argv.slice(3);
  const readNumber = (flag: string, fallback: number) => {
    const i = argv.indexOf(flag);
    if (i === -1) return fallback;
    const n = parseInt(argv[i + 1] ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const ci = argv.indexOf('--channel');
  const onlyChannel = ci === -1 ? null : (argv[ci + 1] ?? null);
  const limit = readNumber('--limit', 50);
  const maxVideos = readNumber('--max-videos', 500);

  if (store) assertClipBackfillStore(store);
  const quota = await (store ? store.jobs.quotaSnapshot() : getQuotaSnapshot());
  if (quota.mode !== 'normal') {
    log.warn('backfill-clips: refusing to start, quota throttle engaged', {
      mode: quota.mode,
      unitsUsed: quota.unitsUsed,
      limit: quota.limit,
    });
    return;
  }

  resetClipAliasCache(store?.ingest);
  const dbi = store ? undefined : db();

  const rows = store ? await store.channels(onlyChannel, limit) : await dbi!
    .select({
      id: clipChannel.id,
      platformChannelId: clipChannel.platformChannelId,
      uploadsPlaylistId: clipChannel.uploadsPlaylistId,
      language: clipChannel.language,
      languageSource: clipChannel.languageSource,
      displayName: clipChannel.displayName,
    })
    .from(clipChannel)
    .where(
      onlyChannel
        ? and(
            eq(clipChannel.reviewStatus, 'approved'),
            eq(clipChannel.platformChannelId, onlyChannel),
          )
        : eq(clipChannel.reviewStatus, 'approved'),
    )
    .orderBy(sql`${clipChannel.createdAt} ASC`)
    .limit(limit);

  log.info('backfill-clips: starting', { channels: rows.length, maxVideos });

  let inserted = 0;
  let skipped = 0;
  let skippedNotRoster = 0;
  for (const row of rows) {
    if (signal.aborted) break;
    try {
      const result = await ingestClipChannel(
        {
          id: row.id,
          platformChannelId: row.platformChannelId,
          uploadsPlaylistId: row.uploadsPlaylistId,
          language: row.language as ClipLanguage | null,
          languageSource: row.languageSource,
        },
        { signal, maxVideos, ...(store ? { store: store.ingest } : {}) },
      );
      inserted += result.inserted;
      skipped += result.skippedNoSource;
      skippedNotRoster += result.skippedNotRoster;
      log.info('backfill-clips: channel done', {
        displayName: row.displayName,
        scanned: result.scanned,
        inserted: result.inserted,
        skippedNoSource: result.skippedNoSource,
        skippedNotRoster: result.skippedNotRoster,
        unresolved: result.unresolved,
      });
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'quota_exceeded') {
        log.warn('backfill-clips: quota exhausted, stopping', { inserted });
        break;
      }
      log.error('backfill-clips: channel failed', err, { clipChannelId: row.id });
    }
  }

  const reattributed = await reattributeOrphanClips(2000, store ? { store: store.jobs, signal } : {});
  log.info('backfill-clips: done', { inserted, skippedNoSource: skipped, skippedNotRoster, reattributed });
  if (inserted > 0) await pushRevalidate(['clips']);
}
