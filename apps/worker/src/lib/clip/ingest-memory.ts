/**
 * Clip memory for the RSS sweep and the push drain (worker request cadence R3).
 *
 * It only ever makes the worker send less:
 *   - a settled record lets a channel whose feed and attribution inputs are
 *     unchanged skip its whole pass (existing read, lookups, channel update);
 *   - a "not on roster" verdict answers a repeated clip-source question without
 *     another videos.list admission or owner lookup. It is recorded only when
 *     YouTube answered with an item whose owner is not linked: a video's owner
 *     never changes and the link set is part of the revision. "No item" is
 *     never recorded, since the video may become available later. It keeps the
 *     owner's channel id: a revision can be stale (the push drain reuses its
 *     snapshot for 5 min), so ingest looks the owner up again before it stores
 *     a clip on a cached owner answer, from a verdict or the snapshot, linked
 *     or not.
 *
 * A settled record never outlives a remembered verdict its pass used.
 *
 * Everything that can change a pass's decisions is in its key: the feed text,
 * the full YouTube link set (the rows the owner lookup reads), the roster
 * names, the classifier version and the channel's language state. Changes
 * outside the key are caught by the record lifetime, daemon restarts and the
 * memory-free daily deep sweep. One memory per runtime store (and one for the
 * PostgreSQL process); `resetCaches()` never clears it.
 */
import { createHash } from 'node:crypto';
import type { ClipLanguage, ClipLanguageSource } from '@tsukimi/db';
import { CLIP_LANGUAGE_CLASSIFIER_VERSION } from '../clip-language';
import type { HostTokens } from '../link-reverse-mentions';
import type { ClipEntryInput } from './ingest';

const H = 3_600_000;
const MEMORY_VERSION = 1;
const SETTLED_TTL_MS = 24 * H;
/**
 * A pass that met a source which may still resolve (a Twitch VOD missing from
 * the stream table, or a YouTube video with no item) settles for at most 2 h:
 * the memory-off path rechecks such a source every 30 min.
 */
const UNRESOLVED_SOURCE_TTL_MS = 2 * H;
const RECORDS_PER_CHANNEL = 4;
const CHANNEL_LIMIT = 2_000;
const VERDICT_TTL_MS = 24 * H;
const VERDICT_LIMIT = 20_000;
export const YOUTUBE_LINK_LIMIT = 2_000;
const YOUTUBE_LINK_BYTES = 262_144;
const bytes = new TextEncoder();

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `CLIP_FEED_MEMORY=off` disables every lookup and restores today's sweep. */
export function clipFeedMemoryEnabled(value = process.env.CLIP_FEED_MEMORY): boolean {
  return value?.trim().toLowerCase() !== 'off';
}

export interface YouTubeLinkSnapshot {
  /** sha256 of the sorted (platform_channel_id, channel_id) pairs. */
  revision: string;
  map: ReadonlyMap<string, string>;
}

/** Exact owner map for clip attribution; null when the set is too large to hold. */
export function youtubeLinkSnapshot(
  rows: ReadonlyArray<{ platformChannelId: string; channelId: string }>,
): YouTubeLinkSnapshot | null {
  if (rows.length > YOUTUBE_LINK_LIMIT || bytes.encode(JSON.stringify(rows)).byteLength > YOUTUBE_LINK_BYTES) return null;
  const pairs = rows.map((r) => [r.platformChannelId, r.channelId] as const)
    .sort((a, b) => byText(a[0], b[0]) || byText(a[1], b[1]));
  return { revision: digest(pairs), map: new Map(pairs) };
}

/** Order-insensitive digest of everything title matching and language scoring read. */
export function rosterRevision(aliases: readonly string[], tokens: readonly HostTokens[]): string {
  const rows = tokens.map((t) => JSON.stringify([t.channelId, t.slug, t.displayName, [...t.chipTokens].sort(byText)])).sort(byText);
  return digest([[...aliases].sort(byText), rows]);
}

export function clipFeedKey(input: {
  linkRevision: string;
  rosterRevision: string;
  language: ClipLanguage | null;
  languageSource: ClipLanguageSource | null;
  entries: ReadonlyArray<ClipEntryInput>;
}): string {
  return digest([
    MEMORY_VERSION,
    CLIP_LANGUAGE_CLASSIFIER_VERSION,
    input.linkRevision,
    input.rosterRevision,
    input.language,
    input.languageSource,
    input.entries.map((e) => [e.videoId, e.title, e.description, e.isShortLink ?? null, e.publishedAt]),
  ]);
}

export interface ClipIngestMemory {
  isSettled(clipChannelId: string, key: string, now?: number): boolean;
  /**
   * Lives 24 h, or 2 h after a Twitch-source miss or a no-item source, and never
   * past `verdictsExpireAt`: the earliest expiry of a remembered verdict the pass used.
   */
  recordSettled(
    clipChannelId: string, key: string,
    pass: { twitchMiss: boolean; noItem?: boolean; verdictsExpireAt?: number | null }, now?: number,
  ): void;
  hasVerdict(sourceVideoId: string, linkRevision: string, now?: number): boolean;
  /** When the verdict for this link revision stops being used; undefined when there is none. */
  verdictExpiresAt(sourceVideoId: string, linkRevision: string, now?: number): number | undefined;
  /** The live verdict for this link revision and the YouTube owner it was recorded for. */
  verdict(sourceVideoId: string, linkRevision: string, now?: number): { expiresAt: number; ownerChannelId: string } | undefined;
  /**
   * Only when YouTube answered with an item whose owner (`ownerChannelId`, its
   * YouTube channel id) is not linked. Returns the verdict's expiry.
   */
  recordVerdict(sourceVideoId: string, linkRevision: string, ownerChannelId: string, now?: number): number;
  /** Drop a verdict found stale: its owner has been linked since. */
  forgetVerdict(sourceVideoId: string): void;
  readonly size: { channels: number; verdicts: number };
}

/** What a sweep or drain hands to ingest: the memory and the revisions it is valid for. */
export interface ClipMemoryContext {
  memory: ClipIngestMemory;
  links: YouTubeLinkSnapshot;
  rosterRevision: string;
}

export function createClipIngestMemory(): ClipIngestMemory {
  // Map insertion order is the eviction order: re-recording moves an entry last.
  const settled = new Map<string, Array<{ key: string; expiresAt: number }>>();
  const verdicts = new Map<string, { linkRevision: string; expiresAt: number; ownerChannelId: string }>();
  const live = (expiresAt: number, now: number) => now < expiresAt;
  const verdict = (sourceVideoId: string, linkRevision: string, now = Date.now()) => {
    const found = verdicts.get('youtube:' + sourceVideoId);
    return found !== undefined && found.linkRevision === linkRevision && live(found.expiresAt, now)
      ? { expiresAt: found.expiresAt, ownerChannelId: found.ownerChannelId } : undefined;
  };
  return {
    isSettled(clipChannelId, key, now = Date.now()) {
      return settled.get(clipChannelId)?.some((r) => r.key === key && live(r.expiresAt, now)) ?? false;
    },
    recordSettled(clipChannelId, key, pass, now = Date.now()) {
      const lifetime = pass.twitchMiss || pass.noItem ? UNRESOLVED_SOURCE_TTL_MS : SETTLED_TTL_MS;
      const expiresAt = Math.min(now + lifetime, pass.verdictsExpireAt ?? Infinity);
      if (!live(expiresAt, now)) return; // a verdict the pass used has already expired
      const records = (settled.get(clipChannelId) ?? []).filter((r) => r.key !== key && live(r.expiresAt, now));
      records.unshift({ key, expiresAt });
      settled.delete(clipChannelId);
      settled.set(clipChannelId, records.slice(0, RECORDS_PER_CHANNEL));
      while (settled.size > CHANNEL_LIMIT) settled.delete(settled.keys().next().value!);
    },
    hasVerdict(sourceVideoId, linkRevision, now) {
      return verdict(sourceVideoId, linkRevision, now) !== undefined;
    },
    verdictExpiresAt(sourceVideoId, linkRevision, now) {
      return verdict(sourceVideoId, linkRevision, now)?.expiresAt;
    },
    verdict,
    recordVerdict(sourceVideoId, linkRevision, ownerChannelId, now = Date.now()) {
      const key = 'youtube:' + sourceVideoId;
      const expiresAt = now + VERDICT_TTL_MS;
      verdicts.delete(key);
      verdicts.set(key, { linkRevision, expiresAt, ownerChannelId });
      while (verdicts.size > VERDICT_LIMIT) verdicts.delete(verdicts.keys().next().value!);
      return expiresAt;
    },
    forgetVerdict(sourceVideoId) {
      verdicts.delete('youtube:' + sourceVideoId);
    },
    get size() { return { channels: settled.size, verdicts: verdicts.size }; },
  };
}

const perStore = new WeakMap<object, ClipIngestMemory>();
let postgresMemory: ClipIngestMemory | undefined;

/** One memory per runtime store, which lives as long as the process; one for the PostgreSQL path. */
export function clipIngestMemoryFor(store?: object): ClipIngestMemory {
  if (!store) return (postgresMemory ??= createClipIngestMemory());
  let memory = perStore.get(store);
  if (!memory) perStore.set(store, (memory = createClipIngestMemory()));
  return memory;
}
