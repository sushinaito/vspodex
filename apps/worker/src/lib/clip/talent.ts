/**
 * Roster title matching and clip talent attribution.
 *
 * Title matching uses the same host-token machinery as the collaborator
 * linker (`loadHostTokens`) so the two agree on what counts as a usable
 * name.
 */
import {
  clipVideo,
  clipVideoTalent,
  channel,
  channelPlatformLink,
  stream,
  getApprovedCollabChannelIds,
  eq,
  and,
  sql,
} from '@tsukimi/db';
import { youtubeAdapter, PlatformError } from '@tsukimi/platform';
import { db, type WorkerDb } from '../db';
import type { ClipJobsStore } from './jobs-store';
import type { ClipIngestStore } from './store';
import type { ClipSource } from '../clip-license';
import { log } from '../log';
import { ClipQuotaDeferred, createClipQuotaBudget, type ClipQuotaBudget } from './quota';
import { loadHostTokens, tokenMatches, type HostTokens } from '../link-reverse-mentions';
import {
  YOUTUBE_LINK_LIMIT,
  rosterRevision,
  youtubeLinkSnapshot,
  type ClipIngestMemory,
  type ClipMemoryContext,
  type YouTubeLinkSnapshot,
} from './ingest-memory';

/**
 * How the source was settled. Only 'not-on-roster' is remembered: YouTube
 * answered with an item whose owner is not linked, and a video's owner never
 * changes while the link set is part of the revision. 'remembered' is a hit on
 * such an answer. 'no-item' (deleted, private or not yet available) may resolve
 * later, so it is never remembered; nor are Twitch misses, failed lookups or deferrals.
 */
export type ClipSourceVerdict =
  | 'none' | 'stream' | 'linked' | 'not-on-roster' | 'no-item' | 'remembered' | 'twitch-miss' | 'indeterminate' | 'deferred';

interface ClipAttribution {
  streamId: string | null;
  channelId: string | null;
  /** Roster channels to link in clip_video_talent — host plus collaborators. */
  talentIds: Array<{ channelId: string; isPrimary: boolean }>;
  /** No API answer was obtained; this is not evidence of a non-roster source. */
  deferredQuota?: true;
  verdict: ClipSourceVerdict;
  /** Expiry of the remembered verdict this answer rests on: the hit, or the one just recorded. */
  verdictExpiresAt?: number;
  /**
   * The source owner's YouTube channel id when its link answer came from the
   * clip memory: a remembered "not linked" verdict, or the link snapshot,
   * linked or not. Either can predate a link made, removed or changed since.
   * `recheckCachedOwner` confirms it before a clip is stored.
   */
  unconfirmedOwner?: string;
}

/** The sweep's exact link snapshot and the memory valid for its revision. */
export interface ClipAttributionContext {
  links: ReadonlyMap<string, string>;
  memory: ClipIngestMemory;
  linkRevision: string;
}

/**
 * Resolve a source video id to a stream and the talents in it.
 *
 * Free path first: the id is almost always a stream we already have (30k+
 * rows). Only on a miss do we spend a quota unit asking YouTube whose channel
 * that video belongs to, and even then we only keep the answer if it maps to
 * a roster channel.
 */
export async function attributeClip(
  sourceVideoId: string | null,
  signal?: AbortSignal,
  budget: ClipQuotaBudget | undefined = undefined,
  sourcePlatform: ClipSource['platform'] = 'youtube',
  store?: ClipIngestStore,
  context?: ClipAttributionContext,
): Promise<ClipAttribution> {
  const quotaBudget = budget ?? store?.createBudget() ?? createClipQuotaBudget();
  const empty = (verdict: ClipSourceVerdict): ClipAttribution => ({ streamId: null, channelId: null, talentIds: [], verdict });
  if (!sourceVideoId) return empty('none');
  signal?.throwIfAborted();
  // A remembered answer stands in for the stream read, the admitted
  // videos.list and the owner lookup together: none of them is sent.
  const remembered = sourcePlatform === 'youtube' ? context?.memory.verdict(sourceVideoId, context.linkRevision) : undefined;
  if (remembered !== undefined) {
    return { ...empty('remembered'), verdictExpiresAt: remembered.expiresAt, unconfirmedOwner: remembered.ownerChannelId };
  }
  // Only for an item whose owner is not linked. Answered from the snapshot, it is unconfirmed.
  const notOnRoster = (ownerChannelId: string): ClipAttribution => {
    if (!context) return empty('not-on-roster');
    const verdictExpiresAt = context.memory.recordVerdict(sourceVideoId, context.linkRevision, ownerChannelId);
    return { ...empty('not-on-roster'), verdictExpiresAt, unconfirmedOwner: ownerChannelId };
  };
  const dbi = store ? undefined : db();

  const streamRows = store ? [] : await dbi!
    .select({ id: stream.id, channelId: stream.channelId })
    .from(stream)
    .where(and(eq(stream.platform, sourcePlatform), eq(stream.platformVideoId, sourceVideoId)))
    .limit(1);

  const found = store ? await store.findSource(sourcePlatform, sourceVideoId, signal) : streamRows[0];
  if (found) {
    // Collaborators make a collab clip appear on every participant's tab, not
    // just the host's. Only approved matches — pending ones are unreviewed
    // LLM output and the classifier is known to hallucinate collaborators.
    const collaborators = store ? await store.approvedTalentIds(found.id, signal) : await getApprovedCollabChannelIds(dbi!, found.id);

    const talentIds: ClipAttribution['talentIds'] = [
      { channelId: found.channelId, isPrimary: true },
    ];
    for (const channelId of collaborators) {
      if (channelId !== found.channelId) {
        talentIds.push({ channelId, isPrimary: false });
      }
    }
    return { streamId: found.id, channelId: found.channelId, talentIds, verdict: 'stream' };
  }

  // Twitch is database-only: never send VOD IDs to YouTube or add external
  // calls. The caller can retain a roster-named clip for later local relinking.
  if (sourcePlatform === 'twitch') return empty('twitch-miss');

  // Miss: the clip references a stream older than our archive window. One
  // videos.list tells us whose channel it was.
  let nativeLookupStarted = false;
  try {
    const details = await youtubeAdapter.fetchVideosByIds([sourceVideoId], {
      signal,
      beforeRequest: quotaBudget.beforeRequest,
    });
    const sourceChannelId = details.get(sourceVideoId)?.channelId;
    // No item (deleted, private or not yet available): rejected for now, never
    // remembered, so a source that becomes available is attributed on its next lookup.
    if (!sourceChannelId) return empty('no-item');

    // The snapshot holds the same rows this lookup reads, so it replaces it.
    let rosterChannelId: string | null;
    if (context) {
      rosterChannelId = context.links.get(sourceChannelId) ?? null;
    } else {
      nativeLookupStarted = Boolean(store);
      rosterChannelId = await findLinkedYouTubeChannel(sourceChannelId, store, signal, dbi);
    }
    if (!rosterChannelId) return notOnRoster(sourceChannelId);
    // A link answered from the snapshot is unconfirmed too: it may have been removed or changed since.
    return context ? { ...linkedAttribution(rosterChannelId), unconfirmedOwner: sourceChannelId } : linkedAttribution(rosterChannelId);
  } catch (err) {
    // Missing database evidence is not a non-roster answer. Keep the job
    // pending instead of letting the caller settle a skipped clip.
    if (nativeLookupStarted || signal?.aborted) throw err;
    if (err instanceof ClipQuotaDeferred) return { ...empty('deferred'), deferredQuota: true };
    if (err instanceof PlatformError && err.code === 'quota_exceeded') throw err;
    log.warn('clip-ingest: source lookup failed', {
      sourceVideoId,
      error: err instanceof Error ? err.message : String(err),
    });
    return empty('indeterminate');
  }
}

function linkedAttribution(rosterChannelId: string): ClipAttribution {
  return {
    streamId: null,
    channelId: rosterChannelId,
    talentIds: [{ channelId: rosterChannelId, isPrimary: true }],
    verdict: 'linked',
  };
}

/** The owner lookup the memory-off path makes: one link row, read now. */
async function findLinkedYouTubeChannel(
  platformChannelId: string,
  store?: ClipIngestStore,
  signal?: AbortSignal,
  dbi?: WorkerDb,
): Promise<string | null> {
  if (store) return store.findYouTubeChannel(platformChannelId, signal);
  const linkRows = await (dbi ?? db())
    .select({ channelId: channelPlatformLink.channelId })
    .from(channelPlatformLink)
    .where(
      and(
        eq(channelPlatformLink.platform, 'youtube'),
        eq(channelPlatformLink.platformChannelId, platformChannelId),
      ),
    )
    .limit(1);
  return linkRows[0]?.channelId ?? null;
}

/**
 * Confirm an owner answered from the clip memory before a clip is stored on it.
 *
 * A remembered verdict or the link snapshot can predate a link made, removed
 * or changed since (the push drain reuses its snapshot for 5 min; a sweep reads
 * it once at its start), and a stored clip is never attributed again: stored
 * rows do not re-run source attribution and the daily repair needs a local
 * stream row. So ingest calls this only for a clip it is about to store, and it
 * makes the memory-off owner lookup once. A linked owner gets the attribution
 * the memory-off path gives it (and a verdict for the source is dropped); an
 * owner no longer linked gets that path's "not on roster" answer, which the
 * title rule then decides. No YouTube call is made and no verdict is recorded;
 * a failed lookup throws rather than count as an answer.
 */
export async function recheckCachedOwner(
  sourceVideoId: string,
  attribution: ClipAttribution,
  options: { store?: ClipIngestStore; signal?: AbortSignal; context?: ClipAttributionContext } = {},
): Promise<ClipAttribution> {
  const owner = attribution.unconfirmedOwner;
  if (!owner) return attribution;
  const rosterChannelId = await findLinkedYouTubeChannel(owner, options.store, options.signal);
  if (rosterChannelId) {
    options.context?.memory.forgetVerdict(sourceVideoId);
    return linkedAttribution(rosterChannelId);
  }
  // Still not linked: a cached "not on roster" answer stands. A cached link is gone.
  return attribution.channelId ? { streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' } : attribution;
}

export async function linkClipTalents(
  clipVideoId: string,
  attribution: ClipAttribution,
  publishedAt: Date | null,
  dbi: WorkerDb = db(),
): Promise<void> {
  if (attribution.talentIds.length === 0) return;
  await dbi
    .insert(clipVideoTalent)
    .values(
      attribution.talentIds.map((t) => ({
        clipVideoId,
        channelId: t.channelId,
        isPrimary: t.isPrimary,
        publishedAt,
      })),
    )
    .onConflictDoNothing();
}

/**
 * Talent names to strip before language scoring. Without these, the JP name
 * inside a Chinese clip title reads as Japanese — see clip-language.ts.
 *
 * Cached for the lifetime of a poll run: the roster is ~33 rows and does not
 * change mid-sweep.
 */
let aliasCache: string[] | null = null;
export async function loadTalentAliases(store?: ClipIngestStore, signal?: AbortSignal): Promise<string[]> {
  if (store) return store.aliases(signal);
  if (aliasCache) return aliasCache;
  const rows = await db()
    .select({ displayName: channel.displayName, aliases: channel.aliases })
    .from(channel);
  const out = new Set<string>();
  for (const r of rows) {
    if (r.displayName) out.add(r.displayName);
    for (const a of r.aliases ?? []) if (a) out.add(a);
  }
  aliasCache = [...out];
  return aliasCache;
}

/**
 * Roster name tokens for title matching, built by the SAME machinery the
 * collaborator linker uses (`loadHostTokens`) so the two agree on what counts
 * as a usable name. That matters: `isCollabAliasTokenEligible` encodes the
 * hard-won rule that a bare two-character Japanese nickname (もか, るな) is
 * too common in prose to match on, with a tiny reviewed allowlist.
 */
let rosterTokenCache: HostTokens[] | null = null;
async function loadRosterTokens(): Promise<HostTokens[]> {
  if (rosterTokenCache) return rosterTokenCache;
  rosterTokenCache = await loadHostTokens(db());
  return rosterTokenCache;
}

/** The roster tokens title matching uses, from the store or the PostgreSQL cache. */
export function loadClipRosterTokens(store?: ClipIngestStore, signal?: AbortSignal): Promise<HostTokens[]> {
  return store ? store.rosterTokens(signal) : loadRosterTokens();
}

/**
 * PostgreSQL twin of `ClipIngestStore.youtubeLinks`: the rows the owner lookup
 * reads, in one bounded query, kept until the sweep resets the caches or, with
 * `maxAgeMs`, until it is that old.
 */
let linkCache: { at: number; links: Promise<YouTubeLinkSnapshot | null> } | null = null;
export async function loadYouTubeLinks(
  store?: ClipIngestStore,
  signal?: AbortSignal,
  options: { maxAgeMs?: number } = {},
): Promise<YouTubeLinkSnapshot | null> {
  if (store) return store.youtubeLinks(signal, options);
  const now = Date.now(), age = linkCache ? now - linkCache.at : NaN;
  if (!linkCache || (options.maxAgeMs !== undefined && !(age >= 0 && age < options.maxAgeMs))) {
    const entry = {
      at: now,
      links: db()
        .select({ platformChannelId: channelPlatformLink.platformChannelId, channelId: channelPlatformLink.channelId })
        .from(channelPlatformLink)
        .where(eq(channelPlatformLink.platform, 'youtube'))
        .orderBy(channelPlatformLink.platformChannelId)
        .limit(YOUTUBE_LINK_LIMIT + 1)
        .then(youtubeLinkSnapshot),
    };
    linkCache = entry;
    entry.links.catch(() => { if (linkCache === entry) linkCache = null; });
  }
  return linkCache.links;
}

/**
 * Everything a sweep or drain needs to use the clip memory: aliases and roster
 * tokens (for the roster revision) and the link snapshot. Null when the link
 * set is too large to hold; that run then uses no memory at all.
 */
export async function loadClipMemoryContext(
  memory: ClipIngestMemory,
  options: { store?: ClipIngestStore; signal?: AbortSignal; maxLinkAgeMs?: number } = {},
): Promise<ClipMemoryContext | null> {
  const aliases = await loadTalentAliases(options.store, options.signal);
  const tokens = await loadClipRosterTokens(options.store, options.signal);
  const links = await loadYouTubeLinks(options.store, options.signal, { maxAgeMs: options.maxLinkAgeMs });
  return links ? { memory, links, rosterRevision: rosterRevision(aliases, tokens) } : null;
}

/** Roster channel ids whose name appears in `title`. Case-insensitive. */
export async function matchRosterInTitle(title: string, store?: ClipIngestStore, signal?: AbortSignal): Promise<string[]> {
  if (!title) return [];
  const hay = title.toLowerCase();
  const tokens = await loadClipRosterTokens(store, signal);
  const hits: string[] = [];
  for (const t of tokens) {
    if (t.chipTokens.some((tok) => tokenMatches(hay, tok))) hits.push(t.channelId);
  }
  return hits;
}

/** Test seam / long-running-process hygiene. */
export function resetClipAliasCache(store?: ClipIngestStore): void {
  store?.resetCaches();
  aliasCache = null;
  rosterTokenCache = null;
  linkCache = null;
}

/**
 * Re-attribute clips whose source stream arrived AFTER the clip was ingested.
 *
 * Happens whenever a backfill lands: the clip was stored with
 * `source_stream_id = NULL` but a real `source_platform_video_id`, and now
 * the stream exists. Pure SQL, zero quota.
 */
export async function reattributeOrphanClips(limit = 500, options: { store?: ClipJobsStore; signal?: AbortSignal } = {}): Promise<number> {
  options.signal?.throwIfAborted();
  if (options.store) return options.store.repairOrphans(limit, options.signal);
  const dbi = db();
  const cap = Number.isFinite(limit) ? Math.max(0, Math.min(500, Math.floor(limit))) : 0;
  if (cap === 0) return 0;
  // One atomic statement: only locally repairable sources enter LIMIT, and a
  // failed talent write rolls the source update back. No network-capable helper.
  const rows = await dbi.execute<{ fixed: number }>(sql`
    WITH candidates AS (
      SELECT cv.id, cv.source_platform, cv.source_platform_video_id, s.id AS stream_id, s.channel_id
      FROM clip_video cv
      JOIN stream s ON s.platform = cv.source_platform
        AND s.platform_video_id = cv.source_platform_video_id
      WHERE cv.source_stream_id IS NULL
      ORDER BY cv.created_at, cv.id
      LIMIT ${cap}
    ), repaired AS (
      UPDATE clip_video cv
      SET source_stream_id = c.stream_id, source_channel_id = c.channel_id,
          attribution_method = 'description-link', updated_at = now()
      FROM candidates c
      WHERE cv.id = c.id AND cv.source_stream_id IS NULL
        AND cv.source_platform_video_id = c.source_platform_video_id
        AND cv.source_platform = c.source_platform
      RETURNING cv.id, cv.source_stream_id, cv.source_channel_id, cv.published_at
    ), talents AS (
      SELECT r.id, r.source_channel_id AS channel_id, true AS is_primary, r.published_at
      FROM repaired r
      UNION
      SELECT r.id, sc.matched_channel_id, false, r.published_at
      FROM repaired r
      JOIN stream_collaborator sc ON sc.stream_id = r.source_stream_id
      WHERE sc.review_status = 'approved' AND sc.matched_channel_id IS NOT NULL
        AND sc.matched_channel_id <> r.source_channel_id
    ), linked AS (
      INSERT INTO clip_video_talent (clip_video_id, channel_id, is_primary, published_at)
      SELECT id, channel_id, is_primary, published_at FROM talents
      ON CONFLICT DO NOTHING
      RETURNING clip_video_id
    )
    SELECT count(*)::int AS fixed FROM repaired
  `);
  return rows[0]?.fixed ?? 0;
}

/**
 * Re-evaluate non-roster clips against the title rule and un-hide the ones
 * that name a member.
 *
 * Exists as a reusable pass rather than a one-off migration because the input
 * changes over time: `channel.aliases` gets curated, new members debut, and
 * `isCollabAliasTokenEligible`'s allowlist grows. A clip hidden today because
 * nobody recognised 「つむ」 should come back when that alias is reviewed,
 * without anyone remembering to re-run a script.
 *
 * Only touches rows we hid for this reason — a clip with no source link at
 * all, or one an admin hid by hand, is left alone. That precision is why the
 * WHERE clause checks `source_platform_video_id IS NOT NULL` too.
 */
export async function revisitNonRosterClips(
  options: { limit?: number; dryRun?: boolean; store?: ClipJobsStore; signal?: AbortSignal } = {},
): Promise<{ examined: number; restored: number }> {
  options.signal?.throwIfAborted();
  if (options.store) return options.store.revisitHidden(options);
  const dbi = db();
  const rows = await dbi
    .select({
      id: clipVideo.id,
      title: clipVideo.title,
      publishedAt: clipVideo.publishedAt,
    })
    .from(clipVideo)
    .where(
      and(
        eq(clipVideo.status, 'hidden'),
        sql`${clipVideo.sourceChannelId} IS NULL`,
        sql`${clipVideo.sourcePlatformVideoId} IS NOT NULL`,
      ),
    )
    .limit(options.limit ?? 20_000);

  let restored = 0;
  for (const row of rows) {
    const talents = await matchRosterInTitle(row.title);
    if (talents.length === 0) continue;
    restored += 1;
    if (options.dryRun) continue;

    await dbi
      .update(clipVideo)
      .set({ status: 'visible', updatedAt: new Date() })
      .where(eq(clipVideo.id, row.id));
    await dbi
      .insert(clipVideoTalent)
      .values(
        talents.map((channelId, i) => ({
          clipVideoId: row.id,
          channelId,
          isPrimary: i === 0,
          publishedAt: row.publishedAt,
        })),
      )
      .onConflictDoNothing();
  }

  return { examined: rows.length, restored };
}
