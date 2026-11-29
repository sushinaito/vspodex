/**
 * DAILY deep sweep over approved 切り抜き channels.
 *
 * This is NOT the freshness path. New clips reach the site within 30 minutes
 * via `sweep-clips` (RSS, zero quota, runs in the Render daemon). This job
 * exists for the three things the feed cannot do:
 *
 *   - **depth** — the RSS feed exposes only the 15 newest uploads, so a
 *     channel posting more than that between sweeps would drop clips. This
 *     walks 50 via `playlistItems.list`.
 *   - **licence recheck** — re-reads descriptions and demotes any channel
 *     whose uploads stopped carrying a 許諾番号.
 *   - **orphan re-attribution** — clips ingested before their source stream
 *     was archived get joined up (pure SQL, no quota).
 *
 * Cost: 1 upload-page unit/channel + 1 detail unit/50 new videos, plus
 * 1/source-video local miss. Per-request admission bounds the whole run.
 *
 * Like refresh-channel-playlists, this bails the moment the shared quota
 * throttle reports anything but 'normal'. Clips are the lowest-priority work
 * in the suite and must never compete with live-stream polling.
 *
 * Tunables (env):
 *   CLIP_POLL_MAX_CHANNELS — channels per sweep (default 600). Must be ≥ the
 *     approved roster: the least-recently-polled ordering means a cap BELOW
 *     the roster size silently stretches the effective per-channel cadence
 *     (200-cap over 500 channels = every 2.5 days, not daily).
 *   CLIP_POLL_MAX_VIDEOS   — uploads walked per channel (default 50 = 1 unit)
 */
import { clipChannel, eq, sql, type ClipLanguage } from '@tsukimi/db';
import { PlatformError } from '@tsukimi/platform';
import { db } from '../lib/db';
import type { ClipJobsStore } from '../lib/clip/jobs-store';
import { log } from '../lib/log';
import { getQuotaSnapshot } from '../lib/quota';
import { ClipQuotaDeferred, createClipQuotaBudget } from '../lib/clip/quota';
import { pushRevalidate } from '../lib/revalidate';
import { ingestClipChannel, backfillClipChannelProfiles } from '../lib/clip/ingest';
import {
  reattributeOrphanClips,
  resetClipAliasCache,
  revisitNonRosterClips,
} from '../lib/clip/talent';

const MAX_CHANNELS = parseInt(process.env.CLIP_POLL_MAX_CHANNELS ?? '600', 10);
const MAX_VIDEOS = parseInt(process.env.CLIP_POLL_MAX_VIDEOS ?? '50', 10);

export async function runPollClips({ signal, store }: { signal: AbortSignal; store?: ClipJobsStore }) {
  signal.throwIfAborted();
  const quota = await (store?.quotaSnapshot() ?? getQuotaSnapshot());
  if (quota.mode !== 'normal') {
    log.warn('poll-clips: skipping, quota throttle engaged', {
      mode: quota.mode,
      unitsUsed: quota.unitsUsed,
      limit: quota.limit,
    });
    return;
  }

  resetClipAliasCache(store);
  const dbi = store ? undefined : db();
  const budget = store?.createBudget() ?? createClipQuotaBudget();

  // Cheap (~1 unit per 50 channels) and only touches rows still missing an
  // avatar, so it costs nothing once the roster is filled in.
  const profilesFilled = await backfillClipChannelProfiles({
    signal,
    budget, store,
  }).catch((err) => {
    if (err instanceof ClipQuotaDeferred) return 0;
    throw err;
  });
  if (profilesFilled > 0) log.info('poll-clips: filled channel profiles', { profilesFilled });

  // Least-recently-polled first, so a sweep cut short by the abort signal
  // still makes progress across the whole roster over successive runs.
  const channels = store ? await store.selectChannels('deep', MAX_CHANNELS, signal) : await dbi!
    .select({
      id: clipChannel.id,
      platformChannelId: clipChannel.platformChannelId,
      uploadsPlaylistId: clipChannel.uploadsPlaylistId,
      language: clipChannel.language,
      languageSource: clipChannel.languageSource,
      displayName: clipChannel.displayName,
    })
    .from(clipChannel)
    .where(eq(clipChannel.reviewStatus, 'approved'))
    .orderBy(sql`${clipChannel.lastPolledAt} ASC NULLS FIRST`)
    .limit(MAX_CHANNELS);

  log.info('poll-clips: starting', { channels: channels.length });

  let inserted = 0;
  let scanned = 0;
  let unlicensed = 0;
  let skippedNoSource = 0;
  let skippedNotRoster = 0;

  for (const row of channels) {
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
        { signal, maxVideos: MAX_VIDEOS, budget, store },
      );
      inserted += result.inserted;
      scanned += result.scanned;
      skippedNoSource += result.skippedNoSource;
      skippedNotRoster += result.skippedNotRoster;

      // Licence revocation: a channel whose recent uploads no longer carry a
      // 許諾番号 goes back to the review queue. Its clips are hidden by the
      // read paths (which filter on the channel's review status), never
      // deleted — users may have favourited or playlisted them.
      if (result.scanned > 0 && !result.licenseSeen) {
        unlicensed += 1;
        if (store) await store.demoteUnlicensed(row.id, signal);
        else await dbi!
          .update(clipChannel)
          .set({ reviewStatus: 'pending', updatedAt: new Date() })
          .where(eq(clipChannel.id, row.id));
        log.warn('poll-clips: licence no longer visible, sent back to review', {
          clipChannelId: row.id,
          displayName: row.displayName,
        });
      }
    } catch (err) {
      if (
        err instanceof ClipQuotaDeferred ||
        (err instanceof PlatformError && err.code === 'quota_exceeded')
      ) {
        log.warn('poll-clips: quota exhausted mid-sweep, stopping', {
          clipChannelId: row.id,
        });
        break;
      }
      log.error('poll-clips: channel failed', err, { clipChannelId: row.id });
    }
  }

  // Clips ingested before their source stream was archived can now be joined
  // up. Pure SQL, no quota.
  const reattributed = await reattributeOrphanClips(500, { store, signal });

  // Aliases get curated and members debut, so a clip hidden for naming nobody
  // recognisable can become valid later. Zero quota — pure title matching.
  const revisited = await revisitNonRosterClips({ store, signal });

  log.info('poll-clips: done', {
    scanned,
    inserted,
    reattributed,
    unlicensed,
    skippedNoSource,
    skippedNotRoster,
    revisitedExamined: revisited.examined,
    revisitedRestored: revisited.restored,
  });

  if (inserted > 0 || reattributed > 0 || revisited.restored > 0) {
    await pushRevalidate(['clips']);
  }
}
