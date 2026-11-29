/**
 * Drain WebSub push notifications for clip channels.
 *
 * The web callback is an inbox; this worker path does the ingest.
 */
import {
  channelPlatformLink,
  clipChannel,
  websubEvent,
  eq,
  and,
  inArray,
  sql,
} from '@tsukimi/db';
import { db, type WorkerDb } from '../db';
import type { ClipJobsStore } from './jobs-store';
import { log } from '../log';
import { fetchClipRss } from '../clip-rss';
import { pushRevalidate } from '../revalidate';
import {
  loadStreamWebsubChannelKeys,
  partitionWebsubEventsByOwner,
  planClipWebsubDrain,
  websubChannelKey,
} from '../websub-routing';
import { ingestClipEntries } from './ingest';
import {
  clipFeedKey,
  clipFeedMemoryEnabled,
  clipIngestMemoryFor,
  type ClipIngestMemory,
  type ClipMemoryContext,
} from './ingest-memory';
import { createClipQuotaBudget } from './quota';
import { fetchClipRssFallback } from './rss-fallback';
import { loadClipMemoryContext } from './talent';

/**
 * How long to keep retrying a push whose video has not surfaced in the feed.
 *
 * `bustCache` should make the first read enough, but origin propagation is not
 * instant either, so a short retry window covers the gap. It ends well inside
 * the 30-minute sweep that backstops this path, which is what stops a
 * notification for a video that will never appear — a deletion push, or one
 * that rolled past the newest 15 before we got to it — from recirculating.
 */
const PUSH_RETRY_WINDOW_MS = 20 * 60_000;

/**
 * Channels one drain will read feeds for.
 *
 * The drain fires every 30 seconds and `bustCache` sends each of those reads
 * to origin, so this bounds the push path's request rate the way
 * CLIP_SWEEP_CONCURRENCY bounds the sweep's. It earns its keep when a popular
 * stream ends and thirty clippers publish within minutes: ten channels a tick
 * clears that backlog in 90 seconds while keeping the aggregate far below the
 * ~2 req/s at which YouTube starts answering with 404s (see clip-rss.ts).
 */
const PUSH_DRAIN_MAX_CHANNELS = parseInt(process.env.CLIP_PUSH_DRAIN_MAX_CHANNELS ?? '10', 10);

/**
 * The drain reuses the sweep's YouTube link snapshot while it is this fresh. A
 * link made, removed or changed in the meantime cannot leave a clip with the
 * wrong attribution: ingest looks the owner up again before storing a clip on
 * any owner answer from the snapshot or a remembered verdict (`recheckCachedOwner`).
 */
const LINK_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

/**
 * Decide what a feed read settles. Exported for tests — pure, no network.
 *
 * `seen` holds the video ids the feed actually returned (empty when the fetch
 * failed). An event settles when its id is in there, expires once it has
 * outlived the retry window, and otherwise waits for the next drain.
 */
export function partitionPushEvents(
  events: ReadonlyArray<{ id: string; platformVideoId: string; receivedAt: Date }>,
  seen: ReadonlySet<string>,
  now: number,
  windowMs: number = PUSH_RETRY_WINDOW_MS,
  awaitingAttribution: ReadonlySet<string> = new Set(),
): { settled: string[]; expired: string[]; deferred: string[] } {
  const settled: string[] = [];
  const expired: string[] = [];
  const deferred: string[] = [];
  for (const ev of events) {
    if (seen.has(ev.platformVideoId) && !awaitingAttribution.has(ev.platformVideoId))
      settled.push(ev.id);
    else if (now - ev.receivedAt.getTime() > windowMs) expired.push(ev.id);
    else deferred.push(ev.id);
  }
  return { settled, expired, deferred };
}

/**
 * Drain WebSub push notifications for clip channels.
 *
 * The web callback (`/api/websub/clips/[channelId]`) is an inbox: it verifies
 * the HMAC, writes an unprocessed `websub_event` row and returns 204. It
 * cannot do the ingest itself because the licence parser and attribution live
 * here in the worker and `apps/web` must not import from it.
 *
 * This drain runs every 30 seconds in the daemon and does the actual work. It
 * resolves each pushed video by re-reading the channel's **RSS feed**, not the
 * API — the feed carries the full description, so a push storm costs zero
 * quota no matter how many notifications arrive. Only genuinely new video ids
 * cost anything, and then only the batched enrichment call.
 *
 * ─── Why the feed read is cache-busted, and why a push isn't just consumed ──
 *
 * This used to read the feed normally and mark every event processed whatever
 * came back. Both halves were wrong, and together they threw the push path
 * away for most clips. Measured over 1,096 clips / 14 days: YouTube's hub
 * delivered in ~7 seconds (p50 0.12 min, max 1.1), but only 39% of clips were
 * stored within a minute — p50 was 11.2 minutes and p90 31.2, the shape of the
 * 30-minute sweep rather than of a push.
 *
 * The cause is the feed's 15-minute edge TTL: at ~7 seconds old the pushed
 * video is almost never in the cached copy yet, so the drain ingested nothing,
 * burned the notification, and left the clip to a later sweep. Hence
 *   - `bustCache`, so the read reaches origin, and
 *   - settling an event only once its video actually appears in the entries.
 *
 * "Appears in the entries" is the right test rather than "was inserted":
 * ingest legitimately rejects uploads with no source link and non-roster
 * clips, and those decisions are final. Seeing the id proves we read a feed
 * new enough to judge it; not seeing it proves only that we read a stale one.
 *
 * The owner join is equally load-bearing. `websub_event` is also the stream
 * poller's inbox; that generic drain used to win the 5s-vs-30s race and mark
 * clip-only pushes processed before this function saw them. Each drain now
 * selects only its owners, while shared owners remain unsettled until this
 * clip path has made the feed-based decision above.
 */
export async function drainClipPushes(
  options: { signal?: AbortSignal; limit?: number; store?: ClipJobsStore; memory?: ClipIngestMemory } = {},
): Promise<{ events: number; channels: number; inserted: number; deferred: number }> {
  options.signal?.throwIfAborted();
  const dbi = options.store ? undefined : db();
  const quotaBudget = options.store?.createBudget(PUSH_DRAIN_MAX_CHANNELS * 16) ?? createClipQuotaBudget(PUSH_DRAIN_MAX_CHANNELS * 16);
  const rows = options.store ? await options.store.selectPush(options.limit ?? 200, options.signal) : await selectPostgresClipPushWork(dbi!, options);
  if (!rows.length) return { events: 0, channels: 0, inserted: 0, deferred: 0 };

  // Collapse to one ingest per channel: YouTube pushes per video, and a
  // clipper uploading three at once should cost one feed read, not three.
  const byChannel = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = websubChannelKey(r.platform, r.platformChannelId);
    const list = byChannel.get(key) ?? [];
    list.push(r);
    byChannel.set(key, list);
  }

  const settle = (ids: string[]) =>
    options.store ? options.store.settlePush(ids, options.signal) : dbi!.update(websubEvent).set({ processedAt: new Date() }).where(inArray(websubEvent.id, ids));

  // Oldest push first: `rows` is ordered by receivedAt, so the Map's insertion
  // order already puts the longest-waiting channels at the front of the queue.
  const budget: Array<[string, typeof rows]> = [];
  // Everything past the budget waits for the next tick 30 seconds from now.
  let deferred = 0;
  for (const entry of byChannel) {
    if (budget.length < PUSH_DRAIN_MAX_CHANNELS) budget.push(entry);
    else deferred += entry[1].length;
  }

  let inserted = 0;
  let channelsTouched = 0;

  // Clip memory (worker request cadence R3), as in the sweep: an RSS feed that
  // matches a settled pass is not ingested again. A settled pass had no
  // deferred ids, so settlement below still waits for every awaited attribution.
  const memory = clipFeedMemoryEnabled() ? options.memory ?? clipIngestMemoryFor(options.store) : null;
  let context: ClipMemoryContext | null | undefined;
  const memoryContext = async (): Promise<ClipMemoryContext | null> => {
    if (context !== undefined) return context;
    try {
      context = await loadClipMemoryContext(memory!, { store: options.store, signal: options.signal, maxLinkAgeMs: LINK_SNAPSHOT_MAX_AGE_MS });
    } catch (err) {
      options.signal?.throwIfAborted();
      context = null;
      log.warn('clip-ingest: clip memory unavailable for this drain', { error: err instanceof Error ? err.message : String(err) });
    }
    return context;
  };

  for (const [, events] of budget) {
    if (options.signal?.aborted) break;
    const channelRow = events[0]!;
    const { platformChannelId } = channelRow;
    const awaitingAttribution = new Set<string>();
    try {
      const feed = await fetchClipRss(platformChannelId, {
        signal: options.signal,
        bustCache: true,
      });
      const fallback = feed.entries === null ? await fetchClipRssFallback(platformChannelId, {
        signal: options.signal,
        videoIds: events.map(e => e.platformVideoId),
        budget: quotaBudget,
        recovery: options.store?.recovery,
      }) : null;
      const entries = feed.entries ?? fallback?.entries ?? null;

      if (entries && entries.length > 0) {
        const ctx = memory && feed.entries ? await memoryContext() : null;
        const key = ctx && feed.entries ? clipFeedKey({
          linkRevision: ctx.links.revision, rosterRevision: ctx.rosterRevision,
          language: channelRow.language, languageSource: channelRow.languageSource, entries: feed.entries,
        }) : null;
        if (!key || !ctx!.memory.isSettled(channelRow.clipChannelId, key)) {
          const res = await ingestClipEntries(
            {
              id: channelRow.clipChannelId,
              platformChannelId: channelRow.platformChannelId,
              uploadsPlaylistId: channelRow.uploadsPlaylistId,
              language: channelRow.language,
              languageSource: channelRow.languageSource,
            },
            entries,
            {
              signal: options.signal, budget: fallback?.budget ?? quotaBudget,
              videoDetails: fallback?.videoDetails, store: options.store,
              memory: key ? ctx! : undefined,
            },
          );
          inserted += res.inserted;
          for (const id of res.deferredVideoIds) awaitingAttribution.add(id);
          if (key && res.settled) {
            ctx!.memory.recordSettled(channelRow.clipChannelId, key, {
              twitchMiss: res.twitchMiss, noItem: res.noItem, verdictsExpireAt: res.verdictsExpireAt,
            });
          }
        }
        channelsTouched += 1;
      }

      // Settle only the pushes whose video we actually saw. A failed or stale
      // read leaves the rest for the next drain 30 seconds from now, up to the
      // retry window — burning them here is what used to drop the clip back
      // onto the 30-minute sweep.
      const seen = new Set((entries ?? []).map((e) => e.videoId));
      const {
        settled,
        expired,
        deferred: waiting,
      } = partitionPushEvents(events, seen, Date.now(), PUSH_RETRY_WINDOW_MS, awaitingAttribution);
      const done = [...settled];
      deferred += waiting.length;

      if (expired.length > 0) {
        // Not an error: a deletion push, or a video that rolled past the
        // newest 15. Worth seeing, because a channel that does this steadily
        // means the feed read is failing rather than the video being absent.
        log.warn('clip-ingest: push never surfaced in feed, leaving it to the sweep', {
          platformChannelId,
          events: expired.length,
          videoIds: events.filter((e) => expired.includes(e.id)).map((e) => e.platformVideoId),
        });
        done.push(...expired);
      }

      if (done.length > 0) await settle(done);
    } catch (err) {
      // Leave the rows unprocessed so the next drain retries them.
      log.error('clip-ingest: push drain failed', err, { platformChannelId });
    }
  }

  // The sweep revalidates and this path did not, so a clip the push caught
  // within seconds still sat behind the clips cache's 300s TTL.
  if (inserted > 0) await pushRevalidate(['clips']);

  return { events: rows.length, channels: channelsTouched, inserted, deferred };
}

/** Existing source policy: native storage replaces this whole read/nudge unit. */
async function selectPostgresClipPushWork(dbi: WorkerDb, options: { limit?: number }) {
  const rows = await dbi
    .select({
      id: websubEvent.id,
      platform: websubEvent.platform,
      platformChannelId: websubEvent.platformChannelId,
      platformVideoId: websubEvent.platformVideoId,
      receivedAt: websubEvent.receivedAt,
      clipChannelId: clipChannel.id,
      uploadsPlaylistId: clipChannel.uploadsPlaylistId,
      language: clipChannel.language,
      languageSource: clipChannel.languageSource,
    })
    .from(websubEvent)
    .innerJoin(
      clipChannel,
      and(
        eq(clipChannel.platform, websubEvent.platform),
        eq(clipChannel.platformChannelId, websubEvent.platformChannelId),
        eq(clipChannel.reviewStatus, 'approved'),
      ),
    )
    .where(sql`${websubEvent.processedAt} IS NULL`)
    .orderBy(websubEvent.receivedAt)
    .limit(options.limit ?? 200);

  if (rows.length === 0) return [];

  const streamChannels = await loadStreamWebsubChannelKeys(dbi, rows);
  const clipChannels = new Set(
    rows.map((row) => websubChannelKey(row.platform, row.platformChannelId)),
  );
  const plan = planClipWebsubDrain(
    partitionWebsubEventsByOwner(rows, streamChannels, clipChannels),
  );

  // Discovery excludes roster channels today, but keep dual-owned channels
  // correct: whichever drain wins still nudges the normal stream poll before
  // the clip side eventually settles the shared inbox row.
  for (const event of plan.nudge) {
    await dbi
      .update(channelPlatformLink)
      .set({ lastPolledAt: null })
      .where(
        and(
          eq(channelPlatformLink.platform, event.platform),
          eq(channelPlatformLink.platformChannelId, event.platformChannelId),
        ),
      );
  }

  return plan.process;
}
