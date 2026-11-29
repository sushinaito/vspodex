/**
 * Native hashtag/bracket event backfill for `detect-events`.
 *
 * The PostgreSQL command pages ungrouped streams 100 at a time and, for each
 * stream and each tag, runs a title scan over the whole peer window. This
 * module makes the same decisions from one snapshot of the stream table:
 *
 *   - the page loop is replayed over the snapshot, so a stream that an earlier
 *     candidate pulled into an event leaves later pages exactly as it does in
 *     the source (and the `scanned` count matches);
 *   - peers come from the snapshot through the SAME extractors
 *     (`extractEventTags`, `bracketLabelToEventKey`), and the source's
 *     "newest 1,000 rows that pass the SQL prefilter" slice is applied
 *     whenever it could change the outcome;
 *   - whether a tag already has an event, and how host-dominated it is, is
 *     still read fresh for each target, and every attach/create is one atomic
 *     store call.
 *
 * Rows inserted by another writer after the snapshot are not seen as peers in
 * this run; the classifier's own grouping path attaches them later.
 */
import {
  bracketLabelToEventKey,
  buildEventSlug,
  extractBracketLabels,
  extractEventTags,
} from '@tsukimi/db';
import { postgresLower } from '@tsukimi/db/d1';
import { log } from '../log';
import {
  BRACKET_TAG_PREFIX,
  MAX_HOST_DOMINANCE,
  MIN_BRACKET_DISTINCT_CHANNELS,
  MIN_DISTINCT_CHANNELS,
  PEER_SCAN_LIMIT,
  isHostSelfTag,
} from '../group-events';
import type { BackfillPlan, BackfillStream, EventBackfillStore } from './event-backfill-store';

const PAGE = 100;
/** Bracket-open characters of the source's SQL prefilter (`BRACKET_OPEN_CLASS`). */
const BRACKET_OPEN = /[【〖「『［◤]/;
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

interface Row extends BackfillStream {
  folded?: string;
  tags?: string[];
  keys?: string[];
}
type Grouped = { created: boolean } | null;

/** `title ILIKE '%tag%'`: case-insensitive under the pinned PostgreSQL fold,
 * with `_` matching any one character, as LIKE does. */
function ilikeContains(folded: string, tag: string): boolean {
  const needle = postgresLower(tag);
  if (!needle.includes('_')) return folded.includes(needle);
  const pattern = needle.split('_').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]');
  return new RegExp(pattern, 'u').test(folded);
}
/** `title ILIKE '%k%e%y%'`: the key's characters in order, not contiguous. */
function ilikeSubsequence(folded: string, key: string): boolean {
  let at = 0;
  for (const char of postgresLower(key)) {
    const found = folded.indexOf(char, at);
    if (found < 0) return false;
    at = found + char.length;
  }
  return true;
}
/** Source order of a peer scan: created_at DESC (ties pinned by id). */
const newestFirst = (a: Row, b: Row) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export async function runNativeHashtagBackfill(
  store: EventBackfillStore,
  signal: AbortSignal,
  peerWindowHours: number,
): Promise<void> {
  // ── Snapshot ────────────────────────────────────────────────────────────
  const rows: Row[] = [];
  await store.loadStreams((page) => { for (const row of page) rows.push(row); }, signal);

  const folded = (row: Row) => (row.folded ??= postgresLower(row.title));
  const tagsOf = (row: Row) => (row.tags ??= extractEventTags(row.title));
  const keysOf = (row: Row) => (row.keys ??= extractBracketLabels(row.title).flatMap((label) => {
    const key = bracketLabelToEventKey(label, row.gameCanonical ?? null);
    return key ? [key] : [];
  }));
  // Streams that carry a tag / bracket key, built on first use. Hidden streams
  // can be hashtag peers (that scan has no is_hidden filter) but never bracket
  // peers (that one does).
  let tagIndex: Map<string, Row[]> | undefined, keyIndex: Map<string, Row[]> | undefined;
  const index = (kind: 'tag' | 'key') => {
    const out = new Map<string, Row[]>();
    for (const row of rows) {
      if (kind === 'key' && row.hidden) continue;
      for (const value of new Set(kind === 'tag' ? tagsOf(row) : keysOf(row))) {
        const list = out.get(value);
        if (list) list.push(row);
        else out.set(value, [row]);
      }
    }
    return out;
  };

  /**
   * The source's peer scan for one target: streams of OTHER channels inside
   * the window that pass the SQL prefilter, newest PEER_SCAN_LIMIT of them,
   * then the exact JS test. `carriers` already pass the JS test, so the
   * prefilter only matters when more than PEER_SCAN_LIMIT rows pass it;
   * `minChannels` lets a target that cannot reach the threshold skip that.
   */
  const peersOf = (target: Row, carriers: Row[], since: string, minChannels: number, prefilter: (row: Row) => boolean): Row[] | null => {
    const eligible = (row: Row) => row.createdAt > since && row.id !== target.id && row.channelId !== target.channelId;
    const all = carriers.filter(eligible);
    if (new Set([target.channelId, ...all.map((row) => row.channelId)]).size < minChannels) return null;
    const passing = rows.filter((row) => eligible(row) && prefilter(row));
    if (passing.length <= PEER_SCAN_LIMIT) return all.sort(newestFirst);
    const slice = new Set(passing.sort(newestFirst).slice(0, PEER_SCAN_LIMIT));
    return all.filter((row) => slice.has(row)).sort(newestFirst);
  };
  const startTime = (row: Row) => new Date(row.startAt);
  const dominated = (hit: { total: number; fromHost: number }) => hit.total > 0 && (hit.fromHost + 1) / (hit.total + 1) > MAX_HOST_DOMINANCE;

  const grouped = new Set<string>();
  for (const row of rows) if (row.grouped) grouped.add(row.id);

  /** tryGroupStreamByHashtag, then tryGroupStreamByBracketLabel. */
  const group = async (target: Row): Promise<Grouped> => {
    const allTags = tagsOf(target);
    const labels = extractBracketLabels(target.title);
    // No tag and no bracket label: the source returns null from both passes.
    if (allTags.length === 0 && labels.length === 0) return null;
    const labelKeys = labels.map((label) => [label, bracketLabelToEventKey(label, target.gameCanonical ?? null)] as const);
    const plan: BackfillPlan = await store.plan(
      { id: target.id, channelId: target.channelId },
      [...allTags, ...labelKeys.flatMap(([, key]) => (key ? [BRACKET_TAG_PREFIX + key] : []))],
    );
    // Already grouped? Don't override.
    if (plan.memberOf) return null;
    const hostName = plan.host?.displayName ?? null, hostAliases = plan.host?.aliases ?? null;

    const tags = allTags.filter((tag) => !isHostSelfTag(tag, hostName, hostAliases));
    for (const tag of tags) {
      const hit = plan.events.get(tag);
      if (hit) {
        if (dominated(hit)) {
          log.debug('group: skipping host-dominated hashtag attach', { tag, eventId: hit.id, fromHost: hit.fromHost, total: hit.total });
          continue;
        }
        await store.attach(hit.id, target.id, `hashtag:${tag}`);
        grouped.add(target.id);
        return { created: false };
      }
      const since = stamp(Date.now() - peerWindowHours * 3600 * 1000);
      const peers = peersOf(target, (tagIndex ??= index('tag')).get(tag) ?? [], since, MIN_DISTINCT_CHANNELS, (row) => ilikeContains(folded(row), tag));
      if (!peers) continue;
      const channelCounts = new Map<string, number>([[target.channelId, 1]]);
      for (const peer of peers) channelCounts.set(peer.channelId, (channelCounts.get(peer.channelId) ?? 0) + 1);
      if (channelCounts.size < MIN_DISTINCT_CHANNELS) continue;
      if (Math.max(...channelCounts.values()) / (peers.length + 1) > MAX_HOST_DOMINANCE) continue;
      await store.create(
        { id: crypto.randomUUID(), slugBase: buildEventSlug(tag, startTime(target)), fallbackSuffix: Date.now(), title: tag, eventTag: tag, method: 'hashtag', startsAt: startTime(target) },
        [target.id, ...peers.map((peer) => peer.id)],
        `hashtag:${tag}`,
      );
      grouped.add(target.id);
      for (const peer of peers) grouped.add(peer.id);
      return { created: true };
    }

    // Bracket pass. First writer wins per key; the raw label is the title.
    const keyToRaw = new Map<string, string>();
    for (const [label, key] of labelKeys) {
      if (!key) continue;
      if (isHostSelfTag(key, hostName, hostAliases)) continue;
      if (!keyToRaw.has(key)) keyToRaw.set(key, label);
    }
    for (const [key, rawLabel] of keyToRaw) {
      const hit = plan.events.get(BRACKET_TAG_PREFIX + key);
      if (hit) {
        if (dominated(hit)) continue;
        await store.attach(hit.id, target.id, `bracket:${key}`);
        grouped.add(target.id);
        return { created: false };
      }
      const since = stamp(Date.now() - peerWindowHours * 3600 * 1000);
      const peers = peersOf(target, (keyIndex ??= index('key')).get(key) ?? [], since, MIN_BRACKET_DISTINCT_CHANNELS,
        (row) => !row.hidden && BRACKET_OPEN.test(row.title) && ilikeSubsequence(folded(row), key));
      if (!peers) continue;
      if (new Set([target.channelId, ...peers.map((peer) => peer.channelId)]).size < MIN_BRACKET_DISTINCT_CHANNELS) continue;
      await store.create(
        { id: crypto.randomUUID(), slugBase: buildEventSlug(key, startTime(target)), fallbackSuffix: Date.now(), title: rawLabel, eventTag: BRACKET_TAG_PREFIX + key, method: 'bracket', startsAt: startTime(target) },
        [target.id, ...peers.map((peer) => peer.id)],
        `bracket:${key}`,
      );
      grouped.add(target.id);
      for (const peer of peers) grouped.add(peer.id);
      return { created: true };
    }
    return null;
  };

  // ── The source's page loop, replayed over the snapshot ──────────────────
  const candidates = rows.filter((row) => !row.grouped && !row.hidden);
  let totalCreated = 0;
  let totalJoined = 0;
  let totalScanned = 0;
  let next = 0;
  while (!signal.aborted) {
    // "The next 100 streams, after the cursor, that are in no event now."
    const page: Row[] = [];
    while (page.length < PAGE && next < candidates.length) {
      const row = candidates[next++]!;
      if (!grouped.has(row.id)) page.push(row);
    }
    if (page.length === 0) break;
    for (const candidate of page) {
      if (signal.aborted) break;
      try {
        const result = await group(candidate);
        if (result) {
          if (result.created) totalCreated += 1;
          else totalJoined += 1;
        }
      } catch (err) {
        log.error('events: hashtag-backfill row failed', err, { streamId: candidate.id });
      }
      totalScanned += 1;
    }
  }

  log.info('events: hashtag backfill done', {
    scanned: totalScanned,
    created: totalCreated,
    joined: totalJoined,
  });
}
