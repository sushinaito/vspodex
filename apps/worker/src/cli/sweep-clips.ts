/**
 * The 30-minute clip freshness sweep. RSS reads cost zero YouTube API units;
 * optional enrichment and source attribution require per-request admission.
 *
 * Reads every approved clip channel's Atom upload feed
 * (`/feeds/videos.xml?channel_id=…`), which carries the full
 * `<media:description>` — everything the 許諾番号 parser needs. Only
 * previously-unseen video ids cost anything, and then only a batched
 * `videos.list` (1 unit per 50) for duration and separate language metadata.
 *
 * Why this exists alongside WebSub: push is primary and near-instant, but
 * Google publishes no delivery SLA and notifications do get dropped. This
 * sweep is the guarantee layer — it bounds worst-case latency to ~30 minutes
 * regardless of what the hub does, and because it is free there is no reason
 * not to run it.
 *
 * Compare the alternative that was on the table: the same 30-minute cadence
 * through `playlistItems.list` costs 24,000 units/day at 500 channels (40% of
 * the ceiling) and collides with backfill days, at which point
 * `getQuotaSnapshot()` halts it and freshness silently drops to zero.
 *
 * Unlike `poll-clips`, this job keeps reading RSS under quota pressure.
 * Non-normal quota mode defers API-dependent work; local attribution works.
 *
 * Clip memory (worker request cadence R3): a channel whose RSS feed, YouTube
 * link set, roster names, classifier version and language state match a
 * settled pass is skipped, and last_rss_polled_at is stamped in groups of 90.
 * API fallback entries never use the memory. The daily deep sweep
 * (`poll-clips`) uses none of it and backstops anything outside the key.
 *
 * Tunables (env):
 *   CLIP_SWEEP_MAX_CHANNELS  — channels per run (default 600)
 *   CLIP_SWEEP_CONCURRENCY   — parallel feed fetches (default 8)
 *   CLIP_FEED_MEMORY=off     — one full pass and one stamp per channel, as before
 */
import { clipChannel, eq, inArray, sql, withQueryDeadline, type ClipLanguage } from '@tsukimi/db';
import { db } from '../lib/db';
import type { ClipJobsStore } from '../lib/clip/jobs-store';
import { log, sleep } from '../lib/log';
import { getQuotaSnapshot } from '../lib/quota';
import { createClipQuotaBudget } from '../lib/clip/quota';
import { pushRevalidate } from '../lib/revalidate';
import { fetchClipRss } from '../lib/clip-rss';
import { ingestClipEntries } from '../lib/clip/ingest';
import { loadClipMemoryContext, resetClipAliasCache } from '../lib/clip/talent';
import {
  clipFeedKey,
  clipFeedMemoryEnabled,
  clipIngestMemoryFor,
  type ClipIngestMemory,
  type ClipMemoryContext,
} from '../lib/clip/ingest-memory';
import { fetchClipRssFallback, CLIP_RSS_FALLBACK_CHANNELS_PER_SWEEP } from '../lib/clip/rss-fallback';

const MAX_CHANNELS = parseInt(process.env.CLIP_SWEEP_MAX_CHANNELS ?? '600', 10);
/**
 * Deliberately ~1 request/second. The SPACING matters more than the
 * concurrency: YouTube's throttle tracks aggregate rate and answers with 404
 * (not 429), so an over-eager sweep looks like a pile of deleted channels.
 *
 * Measured, 163 channels:
 *   8-way, no spacing → ~6 req/s → 114 shed
 *   3-way, 250ms      → ~6 req/s →  55 shed
 *   2-way, 750ms      → ~2 req/s →  42 shed
 *
 * Those numbers are an upper bound on the damage rather than a clean
 * characterisation — they were taken across five sweeps inside fifteen
 * minutes, and the throttle proved cumulative per-IP (a feed that answered
 * 200 at the start of the session answered 500 by the end). The daemon's real
 * profile is one sweep every 30 minutes, which is far gentler than that test.
 *
 * At 1 req/s a 163-channel sweep takes ~3 minutes, which is irrelevant
 * against a 30-minute cadence, and WebSub push covers the gap regardless.
 * Raise CLIP_SWEEP_CONCURRENCY only with evidence. See clip-rss.ts.
 */
const CONCURRENCY = Math.max(1, parseInt(process.env.CLIP_SWEEP_CONCURRENCY ?? '1', 10));
const REQUEST_SPACING_MS = parseInt(process.env.CLIP_SWEEP_SPACING_MS ?? '1000', 10);
/** Channels per grouped last_rss_polled_at stamp. */
const STAMP_GROUP = 90;
/** The last group is sent even after shutdown begins, under its own deadline. */
const FINAL_STAMP_DEADLINE_MS = 5_000;

export async function runSweepClips({ signal, store, memory: injectedMemory }: {
  signal: AbortSignal;
  store?: ClipJobsStore;
  /** Test seam; the runtime uses one memory per store (one for PostgreSQL). */
  memory?: ClipIngestMemory;
}) {
  signal.throwIfAborted();
  resetClipAliasCache(store);
  const dbi = store ? undefined : db();

  // Only relevant to the enrichment call; the feed reads themselves are free.
  const quota = await (store?.quotaSnapshot() ?? getQuotaSnapshot());
  const skipEnrichment = quota.mode !== 'normal';
  const budget = store?.createBudget(MAX_CHANNELS * 16) ?? createClipQuotaBudget(MAX_CHANNELS * 16);
  if (skipEnrichment) {
    log.warn('sweep-clips: quota exhausted, ingesting without enrichment', {
      unitsUsed: quota.unitsUsed,
      limit: quota.limit,
    });
  }

  const channels = store ? await store.selectChannels('rss', MAX_CHANNELS, signal) : await dbi!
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
    .orderBy(sql`${clipChannel.lastRssPolledAt} ASC NULLS FIRST`)
    .limit(MAX_CHANNELS);

  const memory = clipFeedMemoryEnabled() ? injectedMemory ?? clipIngestMemoryFor(store) : null;
  let context: ClipMemoryContext | null = null;
  let linkSnapshotFallback = false;
  if (memory && channels.length > 0) {
    try {
      // Read once per sweep: aliases, roster tokens and the YouTube link set.
      context = await loadClipMemoryContext(memory, { store, signal });
      linkSnapshotFallback = context === null;
    } catch (err) {
      signal.throwIfAborted();
      // No memory for this sweep: per-entry lookups as before.
      linkSnapshotFallback = true;
      log.warn('sweep-clips: clip memory unavailable for this sweep', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  log.info('sweep-clips: starting', { channels: channels.length, skipEnrichment });

  let inserted = 0;
  let updated = 0;
  let fetched = 0;
  let failed = 0;
  let skippedNoSource = 0;
  let skippedNotRoster = 0;
  const sweepSlots = { remaining: CLIP_RSS_FALLBACK_CHANNELS_PER_SWEEP };
  let recovered = 0;
  let settledSkips = 0;
  let verdictHits = 0;

  // last_rss_polled_at only orders the sweep. With the memory on, stamps go out
  // in one statement per 90 channels; an unknown outcome is logged, not retried.
  const pendingStamps: string[] = [];
  const stampGroup = async (ids: string[], stampSignal: AbortSignal | undefined, final: boolean) => {
    const at = new Date();
    try {
      if (store) await store.stampRssMany(ids, at, stampSignal);
      else if (final) {
        await withQueryDeadline(FINAL_STAMP_DEADLINE_MS,
          () => dbi!.update(clipChannel).set({ lastRssPolledAt: at }).where(inArray(clipChannel.id, ids)), { detached: true });
      } else await dbi!.update(clipChannel).set({ lastRssPolledAt: at }).where(inArray(clipChannel.id, ids));
    } catch (err) {
      log.error('sweep-clips: rss stamp failed', err, { channels: ids.length });
    }
  };
  async function stamp(id: string, now: Date) {
    if (!memory) {
      if (store) await store.stampRss(id, now, signal);
      else await dbi!
        .update(clipChannel)
        .set({ lastRssPolledAt: now })
        .where(eq(clipChannel.id, id));
      return;
    }
    pendingStamps.push(id);
    // After shutdown begins, the group waits for the final flush below.
    if (pendingStamps.length >= STAMP_GROUP && !signal.aborted) await stampGroup(pendingStamps.splice(0, STAMP_GROUP), signal, false);
  }

  // Bounded parallelism: these are plain HTTPS reads against YouTube's CDN,
  // not API calls, so a handful at a time keeps a 500-channel sweep to well
  // under a minute without looking like a scrape.
  let cursor = 0;
  async function worker() {
    while (cursor < channels.length && !signal.aborted) {
      const row = channels[cursor++];
      if (!row) break;
      if (REQUEST_SPACING_MS > 0) {
        await sleep(REQUEST_SPACING_MS);
      }
      try {
        const feed = await fetchClipRss(row.platformChannelId, { signal });
        const fallback = feed.entries === null && !skipEnrichment
          ? await fetchClipRssFallback(row.platformChannelId, { signal, budget, sweepSlots, recovery: store?.recovery }) : null;
        const entries = feed.entries ?? fallback?.entries;

        const now = new Date();
        if (!entries) {
          failed += 1;
          // Still stamp the sweep time so one persistently broken channel
          // doesn't monopolise the least-recently-swept ordering.
          await stamp(row.id, now);
          continue;
        }

        fetched += 1;
        if (fallback) recovered += 1;
        const language = row.language as ClipLanguage | null;
        // RSS entries only: the API fallback never uses the memory.
        const key = context && feed.entries ? clipFeedKey({
          linkRevision: context.links.revision, rosterRevision: context.rosterRevision,
          language, languageSource: row.languageSource, entries: feed.entries,
        }) : null;
        if (key && context!.memory.isSettled(row.id, key)) {
          settledSkips += 1;
          await stamp(row.id, now);
          continue;
        }
        const res = await ingestClipEntries(
          {
            id: row.id,
            platformChannelId: row.platformChannelId,
            uploadsPlaylistId: row.uploadsPlaylistId,
            language,
            languageSource: row.languageSource,
          },
          entries,
          { signal, skipEnrichment, budget: fallback?.budget ?? budget, store, memory: key ? context! : undefined },
        );
        inserted += res.inserted;
        updated += res.updated;
        skippedNoSource += res.skippedNoSource;
        skippedNotRoster += res.skippedNotRoster;
        verdictHits += res.verdictHits;
        if (key && res.settled) {
          context!.memory.recordSettled(row.id, key, {
            twitchMiss: res.twitchMiss, noItem: res.noItem, verdictsExpireAt: res.verdictsExpireAt,
          });
        }

        await stamp(row.id, now);
      } catch (err) {
        failed += 1;
        log.error('sweep-clips: channel failed', err, {
          clipChannelId: row.id,
          displayName: row.displayName,
        });
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, channels.length) }, worker));
  } finally {
    while (pendingStamps.length > 0) {
      await stampGroup(pendingStamps.splice(0, STAMP_GROUP), AbortSignal.timeout(FINAL_STAMP_DEADLINE_MS), true);
    }
  }

  log.info('sweep-clips: done', {
    channels: channels.length,
    fetched,
    failed,
    recoveredViaApi: recovered,
    inserted,
    updated,
    skippedNoSource,
    skippedNotRoster,
    ...(memory ? { settledSkips, verdictHits, linkSnapshotFallback } : {}),
  });

  // Classifier-version backfills mostly update existing rows. Those language
  // changes are just as visible as inserts and must invalidate the clips
  // cache or the wrong-language cards can remain until a later deployment.
  if (inserted > 0 || updated > 0) await pushRevalidate(['clips']);
}
