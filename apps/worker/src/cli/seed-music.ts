/**
 * Backfill the music catalog from existing livestream/premiere archives.
 *
 * Strategy: scan `stream` rows in status='ended' that don't yet have a
 * matching row in `performance` (joined by platform + platform_video_id),
 * apply the title classifier, and stage the matches as pending performance
 * rows. Admins resolve `song_id` later in the review queue.
 *
 * Idempotent: re-running only inserts new candidates; the unique index on
 * (platform, platform_video_id) prevents duplicates.
 *
 * Usage:
 *   tsukimi-worker seed-music                 # apply, scan up to 1000 streams
 *   tsukimi-worker seed-music --dry-run       # log only, no inserts
 *   tsukimi-worker seed-music --limit 5000    # scan more in one pass
 *   tsukimi-worker seed-music --dry-run --limit 200
 *   tsukimi-worker seed-music --reclassify    # re-run classifier on pending rows
 */
import { db } from '../lib/db';
import { log } from '../lib/log';
import {
  performance,
  stream,
  eq,
  and,
  isNull,
  desc,
  type Platform,
} from '@tsukimi/db';
import { classifyMusicTitle } from '../lib/classify-music';
import { assertMusicSeedStore, type MusicSeedStore } from '../lib/commands/music-seed-store';

interface Args {
  limit: number;
  dryRun: boolean;
  reclassify: boolean;
}

function parseArgs(argv: string[]): Args {
  let limit = 1000;
  let dryRun = false;
  let reclassify = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--reclassify') {
      reclassify = true;
    } else if (arg === '--limit') {
      const next = argv[i + 1];
      const n = next ? Number(next) : NaN;
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid --limit value: ${next}`);
      }
      limit = n;
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { limit, dryRun, reclassify };
}

interface Candidate {
  streamId: string;
  channelId: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  startAt: Date | null;
  endAt: Date | null;
}

interface PendingPerformance {
  id: string;
  titleRaw: string;
  performanceType: string;
  classifierScore: number | null;
  classifierReason: string | null;
}

/**
 * `store` selects the native (D1) path and is supplied only by the native
 * worker runtime; without it the PostgreSQL queries run exactly as before.
 * Classification, counting and logging are the same code on both paths.
 */
export async function runSeedMusic({ signal, store }: { signal: AbortSignal; store?: MusicSeedStore }): Promise<void> {
  const args = parseArgs(process.argv.slice(3));
  if (store) assertMusicSeedStore(store);
  log.info('seed-music: starting', {
    limit: args.limit,
    dryRun: args.dryRun,
    reclassify: args.reclassify,
  });

  const dbi = store ? undefined : db();
  if (args.reclassify) {
    await reclassifyPending({ dbi, store, args, signal });
    return;
  }

  // Ended streams not yet seeded as a performance row.
  // The LEFT JOIN + IS NULL pattern is cheaper than NOT EXISTS at the row
  // counts we expect (10s of thousands of streams, growing slowly).
  const candidates: Candidate[] = store ? await store.candidates(args.limit) : await dbi!
    .select({
      streamId: stream.id,
      channelId: stream.channelId,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      startAt: stream.actualStartAt,
      endAt: stream.actualEndAt,
    })
    .from(stream)
    .leftJoin(
      performance,
      and(
        eq(performance.platform, stream.platform),
        eq(performance.platformVideoId, stream.platformVideoId),
      ),
    )
    .where(
      and(
        eq(stream.status, 'ended'),
        eq(stream.isHidden, false),
        isNull(performance.id),
      ),
    )
    .orderBy(desc(stream.actualEndAt))
    .limit(args.limit);

  log.info('seed-music: scanned', { candidates: candidates.length });

  let classified = 0;
  let skipped = 0;
  let inserted = 0;
  const reasons = new Map<string, number>();

  for (const c of candidates) {
    if (signal.aborted) {
      log.warn('seed-music: aborted', { processed: classified + skipped });
      break;
    }

    const verdict = classifyMusicTitle(c.title);
    if (!verdict) {
      skipped++;
      continue;
    }
    classified++;
    reasons.set(verdict.reason, (reasons.get(verdict.reason) ?? 0) + 1);

    log.debug('seed-music: match', {
      streamId: c.streamId,
      title: c.title,
      type: verdict.type,
      score: verdict.score,
      reason: verdict.reason,
    });

    if (args.dryRun) continue;

    const durationSeconds =
      c.startAt && c.endAt
        ? Math.max(0, Math.floor((c.endAt.getTime() - c.startAt.getTime()) / 1000))
        : null;

    try {
      if (store) {
        const added = await store.insertPerformance({
          primaryChannelId: c.channelId,
          platform: c.platform,
          platformVideoId: c.platformVideoId,
          performanceType: verdict.type,
          titleRaw: c.title,
          releasedAt: c.startAt,
          durationSeconds,
          thumbnailUrl: c.thumbnailUrl,
          sourceStreamId: c.streamId,
          classifierScore: verdict.score,
          classifierReason: verdict.reason,
        });
        if (added) inserted++;
        continue;
      }
      const result = await dbi!
        .insert(performance)
        .values({
          songId: null,
          primaryChannelId: c.channelId,
          platform: c.platform,
          platformVideoId: c.platformVideoId,
          performanceType: verdict.type,
          titleRaw: c.title,
          releasedAt: c.startAt,
          durationSeconds,
          thumbnailUrl: c.thumbnailUrl,
          isArchivedStream: true,
          sourceStreamId: c.streamId,
          isActive: true,
          reviewStatus: 'pending',
          classifierScore: verdict.score,
          classifierReason: verdict.reason,
        })
        .onConflictDoNothing({
          target: [performance.platform, performance.platformVideoId],
        })
        .returning({ id: performance.id });
      if (result[0]) inserted++;
    } catch (err) {
      log.error('seed-music: insert failed', err, {
        streamId: c.streamId,
        platformVideoId: c.platformVideoId,
      });
    }
  }

  log.info('seed-music: complete', {
    scanned: candidates.length,
    classified,
    skipped,
    inserted,
    dryRun: args.dryRun,
    reasons: Object.fromEntries(reasons),
  });
}

async function reclassifyPending({
  dbi,
  store,
  args,
  signal,
}: {
  dbi: ReturnType<typeof db> | undefined;
  store?: MusicSeedStore;
  args: Args;
  signal: AbortSignal;
}): Promise<void> {
  const rows: PendingPerformance[] = store ? await store.pending(args.limit) : await dbi!
    .select({
      id: performance.id,
      titleRaw: performance.titleRaw,
      performanceType: performance.performanceType,
      classifierScore: performance.classifierScore,
      classifierReason: performance.classifierReason,
    })
    .from(performance)
    .where(eq(performance.reviewStatus, 'pending'))
    .orderBy(desc(performance.createdAt))
    .limit(args.limit);

  let kept = 0;
  let changed = 0;
  let rejected = 0;
  const reasons = new Map<string, number>();

  for (const row of rows) {
    if (signal.aborted) {
      log.warn('seed-music: reclassify aborted', { processed: kept + changed + rejected });
      break;
    }

    const verdict = classifyMusicTitle(row.titleRaw);
    if (!verdict) {
      rejected++;
      if (!args.dryRun && store) {
        await store.rejectPending(row.id, new Date());
      } else if (!args.dryRun) {
        await dbi!
          .update(performance)
          .set({
            reviewStatus: 'rejected',
            isActive: false,
            classifierScore: null,
            classifierReason: 'reclassified-negative',
            updatedAt: new Date(),
          })
          .where(eq(performance.id, row.id));
      }
      continue;
    }

    reasons.set(verdict.reason, (reasons.get(verdict.reason) ?? 0) + 1);
    const same =
      row.performanceType === verdict.type &&
      row.classifierScore === verdict.score &&
      row.classifierReason === verdict.reason;
    if (same) {
      kept++;
      continue;
    }

    changed++;
    if (!args.dryRun && store) {
      await store.reclassifyPending(row.id, { type: verdict.type, score: verdict.score, reason: verdict.reason }, new Date());
    } else if (!args.dryRun) {
      await dbi!
        .update(performance)
        .set({
          performanceType: verdict.type,
          classifierScore: verdict.score,
          classifierReason: verdict.reason,
          updatedAt: new Date(),
        })
        .where(eq(performance.id, row.id));
    }
  }

  log.info('seed-music: reclassify complete', {
    scanned: rows.length,
    kept,
    changed,
    rejected,
    dryRun: args.dryRun,
    reasons: Object.fromEntries(reasons),
  });
}
