/**
 * One-shot: paginate every active YouTube channel's uploads playlist and
 * upsert all historical livestreams into the `stream` table. The regular
 * poll loop only fetches the most recent ~10 uploads per channel, so
 * anything older than that never gets ingested. Run this once after seeding
 * the roster (and re-run when adding a new channel) to populate the archive.
 *
 * Twitch is intentionally not included — its API doesn't expose a stable
 * "all past broadcasts" endpoint comparable to YouTube's uploads playlist,
 * and Twitch VODs aren't always retained beyond ~14 days for non-affiliates.
 *
 * Quota cost: roughly 1 + 2·ceil(N/50) units per channel for N uploads
 * fetched. The default cap N=10000 is a safety guard rather than a real
 * ceiling — most VTuber channels have well under 5000 lifetime uploads,
 * and the loop exits naturally as soon as the playlist runs out. A typical
 * full roster sweep costs roughly 3,000–5,000 units. Compare that with the
 * remaining project grant before choosing the sweep size.
 *
 * Tunables (env):
 *   ARCHIVE_MAX_VIDEOS    — uploads to walk per channel (default 10000; on
 *                           the native store, default and ceiling are the
 *                           store's atomic bound, 2500, because one channel's
 *                           archive commits in one D1 batch)
 *   ARCHIVE_CHANNEL_SLUG  — restrict to a single channel slug (optional)
 */
import { db } from '../lib/db';
import { log } from '../lib/log';
import {
  channel,
  channelPlatformLink,
  applyChannelSnapshot,
  eq,
  and,
} from '@tsukimi/db';
import { youtubeAdapter, PlatformError } from '@tsukimi/platform';
import { assertArchiveBackfillStore, type ArchiveBackfillStore } from '../lib/commands/archive-backfill-store';

/** Marks a failed native write. The per-channel catch below reports any other
 * error and moves on to the next channel's provider requests; an uncertain
 * database outcome must stop the run instead. */
class ArchiveStoreFailure extends Error {
  constructor(readonly failure: unknown) {
    super('backfill: native store failure');
  }
}

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL queries run exactly as before.
 */
export async function runBackfillArchives({ signal, store }: { signal: AbortSignal; store?: ArchiveBackfillStore }) {
  if (store) assertArchiveBackfillStore(store);
  const maxVideos = parseInt(process.env.ARCHIVE_MAX_VIDEOS ?? String(store?.maxArchiveVideos ?? 10000), 10);
  // A walk past the native bound would spend provider quota on an archive the
  // store must then refuse: stop before any request instead.
  if (store && maxVideos > store.maxArchiveVideos) {
    throw new Error(`ARCHIVE_MAX_VIDEOS must not exceed ${store.maxArchiveVideos} on the native store: one channel's archive commits in one atomic batch`);
  }
  const dbi = store ? undefined : db();
  const onlySlug = process.env.ARCHIVE_CHANNEL_SLUG ?? null;

  // Pull every approved + active YouTube link. Joining on channel lets us
  // filter by review_status / is_active in one query and surface the slug
  // for log lines without a second round-trip.
  const rows = store ? await store.targets() : await dbi!
    .select({
      linkId: channelPlatformLink.id,
      channelId: channelPlatformLink.channelId,
      platformChannelId: channelPlatformLink.platformChannelId,
      slug: channel.slug,
      displayName: channel.displayName,
    })
    .from(channelPlatformLink)
    .innerJoin(channel, eq(channel.id, channelPlatformLink.channelId))
    .where(
      and(
        eq(channelPlatformLink.platform, 'youtube'),
        eq(channel.isActive, true),
        eq(channel.reviewStatus, 'approved'),
      ),
    );

  const targets = onlySlug ? rows.filter((r) => r.slug === onlySlug) : rows;
  if (targets.length === 0) {
    log.warn('backfill: no channels matched', { onlySlug });
    return;
  }
  log.info('backfill: starting', {
    channels: targets.length,
    maxVideos,
    onlySlug: onlySlug ?? '(all)',
  });

  let totalIngested = 0;
  let totalUpdated = 0;
  let totalTransitions = 0;
  let failed = 0;

  for (const row of targets) {
    if (signal.aborted) {
      log.warn('backfill: aborted', { processed: totalIngested + totalUpdated });
      break;
    }
    try {
      const snap = await youtubeAdapter.fetchChannelArchive(row.platformChannelId, {
        maxVideos,
        signal,
      });
      const snapshot = {
        channelId: row.channelId,
        platform: 'youtube' as const,
        channelMeta: snap.channel,
        streams: snap.streams,
        // Critical: the archive snapshot only contains historical entries;
        // a currently-live broadcast may not appear if it's already 11+
        // uploads back. Without this flag the orphan step would mark it ended.
        skipOrphanReconciliation: true,
      };
      const result = store
        ? await store.applyArchive(snapshot).catch((failure: unknown) => {
          throw new ArchiveStoreFailure(failure);
        })
        : await applyChannelSnapshot(dbi!, snapshot);
      totalIngested += result.inserted;
      totalUpdated += result.updated;
      totalTransitions += result.transitions;
      log.info('backfill: ok', {
        slug: row.slug,
        ytChannelId: row.platformChannelId,
        seen: snap.streams.length,
        inserted: result.inserted,
        updated: result.updated,
      });
    } catch (err) {
      if (err instanceof ArchiveStoreFailure) throw err.failure;
      failed += 1;
      if (err instanceof PlatformError && err.code === 'quota_exceeded') {
        log.error('backfill: quota exceeded — stopping', err, { slug: row.slug });
        break;
      }
      log.error('backfill: channel failed', err, {
        slug: row.slug,
        ytChannelId: row.platformChannelId,
      });
    }
  }

  log.info('backfill: done', {
    channels: targets.length,
    inserted: totalIngested,
    updated: totalUpdated,
    transitions: totalTransitions,
    failed,
  });
}
