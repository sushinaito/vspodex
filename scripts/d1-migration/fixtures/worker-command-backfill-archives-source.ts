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
 * full roster sweep lands at ~3-5k units total, comfortable inside the
 * 60k daily YouTube ceiling.
 *
 * Tunables (env):
 *   ARCHIVE_MAX_VIDEOS    — uploads to walk per channel (default 10000)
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

export async function runBackfillArchives({ signal }: { signal: AbortSignal }) {
  const dbi = db();
  const maxVideos = parseInt(process.env.ARCHIVE_MAX_VIDEOS ?? '10000', 10);
  const onlySlug = process.env.ARCHIVE_CHANNEL_SLUG ?? null;

  // Pull every approved + active YouTube link. Joining on channel lets us
  // filter by review_status / is_active in one query and surface the slug
  // for log lines without a second round-trip.
  const rows = await dbi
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
      const result = await applyChannelSnapshot(dbi, {
        channelId: row.channelId,
        platform: 'youtube',
        channelMeta: snap.channel,
        streams: snap.streams,
        // Critical: the archive snapshot only contains historical entries;
        // a currently-live broadcast may not appear if it's already 11+
        // uploads back. Without this flag the orphan step would mark it ended.
        skipOrphanReconciliation: true,
      });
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
