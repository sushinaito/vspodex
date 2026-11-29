/**
 * The 30-minute clip RSS sweep with clip memory (R3).
 *
 * A channel whose RSS feed, link set, roster names, classifier version and
 * language state match a settled pass is skipped; last_rss_polled_at is
 * stamped in groups of 90. CLIP_FEED_MEMORY=off restores the per-channel
 * passes and stamps exactly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { channel, channelPlatformLink, clipChannel } from '@tsukimi/db';
import type { YouTubeVideoDetail } from '@tsukimi/platform';
import type { ClipEntryInput } from '../lib/clip/ingest';
import type { ClipJobChannel, ClipJobsStore } from '../lib/clip/jobs-store';
import type { ExistingClip } from '../lib/clip/store';
import { CLIP_LANGUAGE_CLASSIFIER_VERSION } from '../lib/clip-language';

const fx = vi.hoisted(() => ({
  feeds: new Map<string, unknown[] | null>(),
  fallback: new Map<string, unknown[]>(),
  details: new Map<string, unknown>(),
  videoCalls: [] as string[][],
  failVideos: null as null | ((ids: string[]) => Error | null),
  logs: [] as Array<{ level: string; message: string; fields: unknown }>,
  db: null as unknown,
  writer: null as unknown,
  ingestCalls: 0,
}));
// The real ingest, counted: a skipped (settled) channel makes no call at all.
vi.mock('../lib/clip/ingest', async (original) => {
  const actual = await original<typeof import('../lib/clip/ingest')>();
  return {
    ...actual,
    ingestClipEntries: (...args: Parameters<typeof actual.ingestClipEntries>) => {
      fx.ingestCalls += 1;
      return actual.ingestClipEntries(...args);
    },
  };
});
vi.mock('../lib/clip-rss', () => ({
  fetchClipRss: async (key: string) => ({ entries: fx.feeds.has(key) ? fx.feeds.get(key) : null }),
}));
vi.mock('../lib/clip/rss-fallback', async (original) => ({
  ...(await original<typeof import('../lib/clip/rss-fallback')>()),
  fetchClipRssFallback: async (key: string, options: { budget: unknown }) =>
    fx.fallback.has(key) ? { entries: fx.fallback.get(key), budget: options.budget, videoDetails: undefined } : null,
}));
vi.mock('../lib/log', () => {
  const record = (level: string) => (message: string, ...rest: unknown[]) => { fx.logs.push({ level, message, fields: rest.at(-1) }); };
  return { log: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') }, sleep: async () => undefined };
});
vi.mock('../lib/revalidate', () => ({ pushRevalidate: async () => undefined }));
vi.mock('../lib/clip-language-model', () => ({ predictClipLanguage: async () => [] }));
vi.mock('../lib/db', () => ({ db: () => fx.db }));
vi.mock('../lib/quota', async (original) => ({
  ...(await original<typeof import('../lib/quota')>()),
  getQuotaSnapshot: async () => ({ mode: 'normal', unitsUsed: 0, backgroundUnitsUsed: 0, backgroundLimit: 50_000, limit: 60_000, pct: 0, fetchedAt: Date.now(), usageDate: '2026-10-02' }),
}));
vi.mock('../lib/clip/store', async (original) => ({
  ...(await original<typeof import('../lib/clip/store')>()),
  createPostgresClipIngestWriter: () => fx.writer,
}));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: {
    fetchVideosByIds: async (ids: string[], options?: { beforeRequest?: (units: number) => Promise<void> }) => {
      await options?.beforeRequest?.(1);
      fx.videoCalls.push(ids);
      const failure = fx.failVideos?.(ids);
      if (failure) throw failure;
      return new Map(ids.flatMap((id) => (fx.details.has(id) ? [[id, fx.details.get(id)]] : [])));
    },
  },
}));

import { runSweepClips } from './sweep-clips';
import { createClipIngestMemory, youtubeLinkSnapshot } from '../lib/clip/ingest-memory';
import { resetClipAliasCache } from '../lib/clip/talent';
import { ClipQuotaDeferred } from '../lib/clip/quota';

const ROSTER = '00000000-0000-4000-8000-000000000002';
const STREAM = '00000000-0000-4000-8000-000000000005';
const chId = (n: number) => '00000000-0000-4000-8000-' + String(1000 + n).padStart(12, '0');
const ucKey = (n: number) => 'UC' + String(n).padStart(22, '0');
const LICENSED = 'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=';
/** Licensed, but no source-stream link: rejected before any attribution. */
const NO_SOURCE = 'ぶいすぽっ！許諾番号：12712\n切り抜きです';
const TWITCH_SOURCE = 'ぶいすぽっ！許諾番号：12712\n元配信 https://www.twitch.tv/videos/2870300563';
const H = 3_600_000;
const entry = (ch: number, n: number, over: Partial<ClipEntryInput> & { source?: string } = {}): ClipEntryInput => ({
  videoId: `c${String(ch).padStart(4, '0')}v${String(n).padStart(5, '0')}`,
  title: '切り抜き',
  description: LICENSED + (over.source ?? 'source00123'),
  thumbnailUrl: null,
  publishedAt: '2026-09-12T00:00:00Z',
  ...over,
});
const detailFor = (e: ClipEntryInput, channelId = 'UCclipper'): YouTubeVideoDetail => ({
  videoId: e.videoId, channelId, channelTitle: 'clipper', title: e.title, description: e.description,
  thumbnailUrl: null, publishedAt: e.publishedAt, durationSeconds: 45, defaultLanguage: 'ja', defaultAudioLanguage: 'ja',
  isLivestream: false, aspectRatio: 9 / 16, viewCount: null,
});
const stored = (videoId: string, over: Partial<ExistingClip> = {}): ExistingClip => ({
  platformVideoId: videoId, detectedLanguage: 'ja', detectedLanguageSource: 'metadata', languageConfidence: 0.9,
  languageClassifierVersion: CLIP_LANGUAGE_CLASSIFIER_VERSION, licenseNumber: '12712', durationSeconds: 45, isShort: true, ...over,
});
const jobChannel = (n: number): ClipJobChannel => ({
  id: chId(n), platformChannelId: ucKey(n), uploadsPlaylistId: null, language: 'ja', languageSource: 'model', displayName: `clipper${n}`,
});

/** A counting ClipJobsStore: every method call is one database request. */
function fakeStore(channels: ClipJobChannel[]) {
  const counts: Record<string, number> = {};
  const hit = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
  const clips = new Map<string, ExistingClip>();
  const stamps: string[][] = [];
  const inserts: Array<{ values: Record<string, unknown>; talents: unknown }> = [];
  const state = {
    links: [{ platformChannelId: 'UCroster', channelId: ROSTER }] as Array<{ platformChannelId: string; channelId: string }>,
    overflow: false,
    deferBudget: false,
    /** Defer this many next admissions; the first admission of a pass is its enrichment batch. */
    deferNext: 0,
    quotaMode: 'normal' as 'normal' | 'live-only' | 'stop',
    throwExisting: new Set<string>(),
    failStamps: false,
    streams: new Map<string, { id: string; channelId: string }>([['youtube:source00123', { id: STREAM, channelId: ROSTER }]]),
  };
  const store = {
    recovery: { reserve: async () => { throw new Error('unused'); } },
    quotaSnapshot: async () => ({ mode: state.quotaMode, unitsUsed: 0, backgroundUnitsUsed: 0, backgroundLimit: 50_000, limit: 60_000, pct: 0, fetchedAt: Date.now(), usageDate: '2026-10-02' }),
    createBudget: () => ({ beforeRequest: async () => {
      if (state.deferBudget) throw new ClipQuotaDeferred('quota');
      if (state.deferNext > 0) { state.deferNext -= 1; throw new ClipQuotaDeferred('quota'); }
    } }),
    assertInput: () => undefined,
    async existing(clipChannelId: string, videoIds: readonly string[]) {
      hit('existing');
      if (state.throwExisting.has(clipChannelId)) throw new Error('fixture read failure');
      return videoIds.flatMap((id) => (clips.has(clipChannelId + ':' + id) ? [clips.get(clipChannelId + ':' + id)!] : []));
    },
    async updateVideo() { hit('updateVideo'); },
    async insertVideoWithTalents(values: { clipChannelId: string; platformVideoId: string; languageClassifierVersion?: string | null }, talents: unknown) {
      hit('insert');
      inserts.push({ values, talents });
      clips.set(values.clipChannelId + ':' + values.platformVideoId, stored(values.platformVideoId, { languageClassifierVersion: values.languageClassifierVersion ?? null }));
      return true;
    },
    async updateChannel() { hit('updateChannel'); },
    async missingProfiles() { return []; },
    async findSource(platform: string, id: string) { hit('findSource'); return state.streams.get(platform + ':' + id); },
    async approvedTalentIds() { hit('approvedTalentIds'); return []; },
    async findYouTubeChannel(id: string) { hit('findYouTubeChannel'); return state.links.find((l) => l.platformChannelId === id)?.channelId ?? null; },
    async aliases() { hit('aliases'); return ['夢野あかり']; },
    async rosterTokens() { hit('rosterTokens'); return [{ channelId: ROSTER, slug: 'yumeno-akari', displayName: '夢野あかり', chipTokens: ['夢野あかり'] }]; },
    async youtubeLinks() { hit('youtubeLinks'); return state.overflow ? null : youtubeLinkSnapshot(state.links); },
    resetCaches() { hit('resetCaches'); },
    async selectChannels() { hit('select'); return channels; },
    async stampRss(id: string) { hit('stampRss'); stamps.push([id]); },
    async stampRssMany(ids: readonly string[]) { hit('stampRssMany'); if (state.failStamps) throw new Error('Unknown clip stamp acknowledgement'); stamps.push([...ids]); },
    async demoteUnlicensed() { throw new Error('unused'); },
    async selectPush() { throw new Error('unused'); },
    async settlePush() { throw new Error('unused'); },
    async repairOrphans() { throw new Error('unused'); },
    async revisitHidden() { throw new Error('unused'); },
  };
  const seed = (n: number, entries: ClipEntryInput[], over: Partial<ExistingClip> = {}) => {
    for (const e of entries) clips.set(chId(n) + ':' + e.videoId, stored(e.videoId, over));
  };
  const take = () => { const out = { ...counts }; for (const k of Object.keys(counts)) delete counts[k]; return out; };
  return { store: store as unknown as ClipJobsStore, counts, take, stamps, state, seed, inserts };
}

const doneLog = () => [...fx.logs].reverse().find((l) => l.message === 'sweep-clips: done')?.fields as Record<string, unknown>;
const sweep = (store?: ClipJobsStore, memory = sharedMemory) => runSweepClips({ signal: new AbortController().signal, store, memory });
let sharedMemory = createClipIngestMemory();

beforeEach(() => {
  fx.feeds.clear(); fx.fallback.clear(); fx.details.clear();
  fx.videoCalls = []; fx.failVideos = null; fx.logs = []; fx.db = null; fx.writer = null; fx.ingestCalls = 0;
  sharedMemory = createClipIngestMemory();
  delete process.env.CLIP_FEED_MEMORY;
  resetClipAliasCache();
});
afterEach(() => { delete process.env.CLIP_FEED_MEMORY; });

function settledWorld(n: number) {
  const channels = Array.from({ length: n }, (_, i) => jobChannel(i + 1));
  const harness = fakeStore(channels);
  for (let i = 1; i <= n; i++) {
    const entries = [entry(i, 1), entry(i, 2)];
    fx.feeds.set(ucKey(i), entries);
    harness.seed(i, entries);
  }
  return harness;
}

/**
 * Channel 1's feed: its two stored clips plus two unstored uploads that every
 * pass rejects definitively, one with no source link and one whose source
 * owner is not linked to the roster. Neither is ever stored.
 */
function rejectedWorld() {
  const harness = settledWorld(1);
  const noSource = entry(1, 3, { description: NO_SOURCE });
  const outside = entry(1, 4, { source: 'outside0001', title: 'other group' });
  fx.feeds.set(ucKey(1), [noSource, outside, entry(1, 1), entry(1, 2)]);
  for (const e of [noSource, outside]) fx.details.set(e.videoId, detailFor(e));
  fx.details.set('outside0001', { ...detailFor(outside), videoId: 'outside0001', channelId: 'UCothergroup' });
  return { ...harness, noSource, outside };
}

describe('runSweepClips with clip memory (store path)', () => {
  it('a second sweep over identical feeds makes no ingest call and ceil(n/90) stamp calls', async () => {
    const { store, take, stamps } = settledWorld(100);
    await sweep(store);
    const first = take();
    expect(first.existing).toBe(100);
    expect(first.updateChannel).toBe(100);
    expect([first.youtubeLinks, first.rosterTokens, first.stampRssMany, first.stampRss ?? 0]).toEqual([1, 1, 2, 0]);
    expect(stamps.map((s) => s.length)).toEqual([90, 10]);
    stamps.length = 0;

    await sweep(store);
    const second = take();
    expect(second.existing ?? 0).toBe(0);
    expect(second.updateChannel ?? 0).toBe(0);
    expect(second.stampRssMany).toBe(2);
    expect(stamps.flat().sort()).toEqual(Array.from({ length: 100 }, (_, i) => chId(i + 1)).sort());
    expect(fx.videoCalls).toEqual([]);
    expect(doneLog()).toMatchObject({ channels: 100, fetched: 100, failed: 0, settledSkips: 100, verdictHits: 0, linkSnapshotFallback: false });
  });

  it('a changed feed runs a full pass for that channel only', async () => {
    const { store, take } = settledWorld(3);
    await sweep(store);
    take();
    fx.feeds.set(ucKey(2), [entry(2, 1, { title: '切り抜き (edited)' }), entry(2, 2)]);
    await sweep(store);
    expect(take().existing).toBe(1);
    expect(doneLog()).toMatchObject({ settledSkips: 2 });
  });

  it('a pass with a deferred attribution is not settled', async () => {
    const { store, take, state } = settledWorld(1);
    const fresh = entry(1, 3, { source: 'unknown0001' });
    fx.feeds.set(ucKey(1), [fresh, entry(1, 1), entry(1, 2)]);
    state.deferBudget = true;
    await sweep(store);
    await sweep(store);
    expect(take().existing).toBe(2);
  });

  it('a pass with an indeterminate source lookup is not settled', async () => {
    const { store, take } = settledWorld(1);
    const fresh = entry(1, 3, { source: 'unknown0001' });
    fx.feeds.set(ucKey(1), [fresh, entry(1, 1), entry(1, 2)]);
    fx.details.set(fresh.videoId, detailFor(fresh));
    fx.failVideos = (ids) => (ids.includes('unknown0001') ? new Error('YouTube 500') : null);
    await sweep(store);
    await sweep(store);
    expect(take().existing).toBe(2);
    expect(fx.videoCalls.filter((ids) => ids.includes('unknown0001'))).toHaveLength(2);
  });

  it('pending enrichment work keeps the channel on full passes', async () => {
    const { store, take, state, seed } = settledWorld(1);
    seed(1, [entry(1, 1)], { languageClassifierVersion: 'clip-language-v0' });
    state.deferBudget = true;
    await sweep(store);
    await sweep(store);
    const counts = take();
    expect(counts.existing).toBe(2);
    expect(counts.updateVideo ?? 0).toBe(0);
  });

  // Settled rule (coordinator decision 2026-10-02): a pass whose enrichment
  // completed for every candidate and which attempted no write has rejected
  // every unstored upload definitively, so it settles.
  it('a feed whose unstored uploads are all definitively rejected settles after one full pass', async () => {
    const { store, take, noSource, outside } = rejectedWorld();
    await sweep(store);
    const first = take();
    expect(fx.ingestCalls).toBe(1);
    expect([first.existing, first.insert ?? 0, first.updateVideo ?? 0, first.findSource, first.findYouTubeChannel ?? 0]).toEqual([1, 0, 0, 1, 0]);
    // One enrichment batch for both unstored uploads, then the source owner.
    expect(fx.videoCalls).toEqual([[noSource.videoId, outside.videoId], ['outside0001']]);
    expect(doneLog()).toMatchObject({ skippedNoSource: 1, skippedNotRoster: 1, inserted: 0, settledSkips: 0 });

    fx.videoCalls = [];
    await sweep(store);
    const second = take();
    expect(fx.ingestCalls).toBe(1);
    expect([second.existing ?? 0, second.updateChannel ?? 0, second.findSource ?? 0]).toEqual([0, 0, 0]);
    expect(second.stampRssMany).toBe(1);
    expect(fx.videoCalls).toEqual([]);
    expect(doneLog()).toMatchObject({ settledSkips: 1, verdictHits: 0 });
  });

  it('a pass whose enrichment a quota deferral cut short does not settle; a completed one does', async () => {
    const { store, take, state, noSource } = rejectedWorld();
    for (let i = 0; i < 2; i++) {
      state.deferNext = 1; // the enrichment batch is deferred; the source lookup is admitted
      await sweep(store);
      // The unsettled repeat still answers the source from the remembered verdict.
      expect(doneLog()).toMatchObject({ skippedNoSource: 1, skippedNotRoster: 1, inserted: 0, settledSkips: 0, verdictHits: i });
    }
    expect(fx.ingestCalls).toBe(2);
    expect(fx.videoCalls.filter((ids) => ids.includes(noSource.videoId))).toEqual([]);
    expect(fx.videoCalls.filter((ids) => ids.includes('outside0001'))).toHaveLength(1);
    expect(take().insert ?? 0).toBe(0);

    await sweep(store);
    expect(fx.ingestCalls).toBe(3);
    expect(fx.videoCalls.filter((ids) => ids.includes(noSource.videoId))).toHaveLength(1);
    await sweep(store);
    expect(fx.ingestCalls).toBe(3);
    expect(doneLog()).toMatchObject({ settledSkips: 1 });
  });

  it('a pass with enrichment skipped under quota pressure does not settle; a completed one does', async () => {
    const { store, state, noSource } = rejectedWorld();
    state.quotaMode = 'live-only';
    await sweep(store);
    await sweep(store);
    expect(fx.ingestCalls).toBe(2);
    expect(fx.logs.filter((l) => l.message === 'sweep-clips: starting').map((l) => (l.fields as { skipEnrichment: boolean }).skipEnrichment)).toEqual([true, true]);
    expect(doneLog()).toMatchObject({ skippedNoSource: 1, skippedNotRoster: 1, settledSkips: 0 });
    expect(fx.videoCalls.filter((ids) => ids.includes(noSource.videoId))).toEqual([]);

    state.quotaMode = 'normal';
    await sweep(store);
    await sweep(store);
    expect(fx.ingestCalls).toBe(3);
    expect(doneLog()).toMatchObject({ settledSkips: 1 });
  });

  it('a pass with a Twitch miss settles for 2 h and then re-runs; other settled passes keep 24 h', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.UTC(2026, 9, 2, 0, 0, 0);
      vi.setSystemTime(T0);
      const { store, take } = settledWorld(2);
      const twitch = entry(1, 3, { description: TWITCH_SOURCE, title: 'other group' });
      const noSource = entry(2, 3, { description: NO_SOURCE });
      fx.feeds.set(ucKey(1), [twitch, entry(1, 1), entry(1, 2)]);
      fx.feeds.set(ucKey(2), [noSource, entry(2, 1), entry(2, 2)]);
      for (const e of [twitch, noSource]) fx.details.set(e.videoId, detailFor(e));
      await sweep(store);
      expect(fx.ingestCalls).toBe(2);
      expect(doneLog()).toMatchObject({ skippedNoSource: 1, skippedNotRoster: 1, inserted: 0 });
      take();

      vi.setSystemTime(T0 + 2 * H - 1);
      await sweep(store);
      expect(fx.ingestCalls).toBe(2);
      expect(doneLog()).toMatchObject({ settledSkips: 2 });

      vi.setSystemTime(T0 + 2 * H);
      await sweep(store);
      expect(fx.ingestCalls).toBe(3);
      const counts = take();
      expect([counts.existing, counts.findSource]).toEqual([1, 1]); // only the Twitch-miss channel, asked again
      expect(doneLog()).toMatchObject({ settledSkips: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  // Review round 1, finding 2: hour-0 verdict, hour-23 settle, hour-25 re-run.
  it('a pass settled on a remembered verdict runs again once that verdict expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.UTC(2026, 9, 2, 0, 0, 0);
      vi.setSystemTime(T0);
      const { store, noSource, outside } = rejectedWorld();
      await sweep(store); // hour 0: the "not on roster" verdict for outside0001 is recorded
      expect(fx.ingestCalls).toBe(1);

      vi.setSystemTime(T0 + 23 * H); // a new upload changes the feed; the pass uses the remembered verdict and settles
      const another = entry(1, 5, { description: NO_SOURCE });
      fx.details.set(another.videoId, detailFor(another));
      fx.feeds.set(ucKey(1), [another, noSource, outside, entry(1, 1), entry(1, 2)]);
      await sweep(store);
      expect(fx.ingestCalls).toBe(2);
      expect(doneLog()).toMatchObject({ verdictHits: 1, settledSkips: 0, inserted: 0 });

      fx.videoCalls = [];
      vi.setSystemTime(T0 + 25 * H); // the verdict has expired, so the settled record must have too
      await sweep(store);
      expect(fx.ingestCalls).toBe(3);
      expect(fx.videoCalls).toContainEqual(['outside0001']);
      expect(doneLog()).toMatchObject({ settledSkips: 0, verdictHits: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  // Review round 1, finding 1: a remembered "no item" made a later clip of the
  // now-available source fall back to title attribution, persisted for good.
  it('a source YouTube had no item for is attributed to its linked owner once it resolves, exactly as with the memory off', async () => {
    const TALENT_A = '00000000-0000-4000-8000-000000000003';
    const unnamed = entry(1, 3, { source: 'pending0001', title: '切り抜き' });
    const named = entry(1, 4, { source: 'pending0001', title: '夢野あかり 切り抜き' });
    const run = async (memoryOn: boolean) => {
      if (memoryOn) delete process.env.CLIP_FEED_MEMORY;
      else process.env.CLIP_FEED_MEMORY = 'off';
      fx.details.clear();
      resetClipAliasCache();
      const harness = settledWorld(1);
      harness.state.links = [...harness.state.links, { platformChannelId: 'UCtalentA', channelId: TALENT_A }];
      // Sweep 1: the source has no item and the title names nobody, so the upload is rejected.
      fx.feeds.set(ucKey(1), [unnamed, entry(1, 1), entry(1, 2)]);
      fx.details.set(unnamed.videoId, detailFor(unnamed));
      const memory = createClipIngestMemory();
      await sweep(harness.store, memory);
      const afterFirst = harness.inserts.length;
      // Within 24 h, same link set: the source now resolves to A, and a new clip of it names B in its title.
      fx.details.set('pending0001', { ...detailFor(unnamed), videoId: 'pending0001', channelId: 'UCtalentA' });
      fx.details.set(named.videoId, detailFor(named));
      fx.feeds.set(ucKey(1), [named, unnamed, entry(1, 1), entry(1, 2)]);
      await sweep(harness.store, memory);
      return {
        afterFirst,
        inserts: harness.inserts.map((i) => ({ id: i.values.platformVideoId, source: i.values.sourceChannelId, talents: i.talents })),
      };
    };
    const on = await run(true);
    const off = await run(false);
    expect(on).toEqual(off);
    expect(on.afterFirst).toBe(0);
    expect(on.inserts).toContainEqual({ id: named.videoId, source: TALENT_A, talents: [{ channelId: TALENT_A, isPrimary: true }] });
    expect(on.inserts).toContainEqual({ id: unnamed.videoId, source: TALENT_A, talents: [{ channelId: TALENT_A, isPrimary: true }] });
  });

  // Review round 2 (P2), in a sweep: the link snapshot is read once when the
  // sweep starts, and a sweep runs for minutes at one feed per second. A source
  // owner linked after that read must not leave a later clip of the same sweep
  // with title-only attribution: before storing a clip on a cached "not on
  // roster" answer, ingest looks the owner up once more, as the memory-off path does.
  describe('an owner linked during a sweep', () => {
    const TALENT_A = '00000000-0000-4000-8000-000000000003';
    const rejected = entry(1, 3, { source: 'sourceS0001', title: 'other group' });
    const named = entry(2, 3, { source: 'sourceS0001', title: '夢野あかり 切り抜き' });
    const run = async (memoryOn: boolean, withVerdict: boolean) => {
      if (memoryOn) delete process.env.CLIP_FEED_MEMORY;
      else process.env.CLIP_FEED_MEMORY = 'off';
      fx.details.clear(); fx.videoCalls = [];
      resetClipAliasCache();
      const harness = settledWorld(2);
      // Channel 1: with a verdict, a clip of S naming nobody (rejected; S's owner is not linked yet).
      if (withVerdict) fx.feeds.set(ucKey(1), [rejected, entry(1, 1), entry(1, 2)]);
      fx.details.set(rejected.videoId, detailFor(rejected));
      fx.details.set('sourceS0001', { ...detailFor(rejected), videoId: 'sourceS0001', channelId: 'UCtalentA' });
      // Channel 2: a new clip of S whose title names member B.
      fx.feeds.set(ucKey(2), [named, entry(2, 1), entry(2, 2)]);
      fx.details.set(named.videoId, detailFor(named));
      // S's owner UC_A is linked to member A after channel 1's pass and before channel 2's.
      const existing = harness.store.existing.bind(harness.store);
      harness.store.existing = async (...args) => {
        if (args[0] === chId(2)) harness.state.links = [...harness.state.links, { platformChannelId: 'UCtalentA', channelId: TALENT_A }];
        return existing(...args);
      };
      const memory = createClipIngestMemory();
      await sweep(harness.store, memory);
      return {
        counts: harness.take(),
        inserts: harness.inserts.map((i) => ({ id: i.values.platformVideoId, stream: i.values.sourceStreamId, source: i.values.sourceChannelId, talents: i.talents })),
        sourceLookups: fx.videoCalls.filter((ids) => ids.includes('sourceS0001')).length,
        verdicts: memory.size.verdicts,
      };
    };
    for (const withVerdict of [true, false]) {
      it(withVerdict
        ? 'a verdict recorded earlier in the sweep: attributed exactly as with the memory off, one lookup for the stored clip only'
        : 'a plain miss in the sweep\'s snapshot: attributed exactly as with the memory off, one lookup for the stored clip only', async () => {
        const on = await run(true, withVerdict);
        const off = await run(false, withVerdict);
        expect(on.inserts).toEqual(off.inserts);
        expect(on.inserts).toEqual([{ id: named.videoId, stream: null, source: TALENT_A, talents: [{ channelId: TALENT_A, isPrimary: true }] }]);
        // The rejected clip costs no lookup; the stored one costs exactly one. No YouTube call is added.
        expect(on.counts.findYouTubeChannel).toBe(1);
        expect(on.sourceLookups).toBe(1);
        expect(on.verdicts).toBe(0);
      });
    }
  });

  // Review round 3 (P2), in a sweep: the snapshot read when the sweep starts
  // has UC_X -> member A. A clip of S (owned by UC_X) stored early in the sweep is
  // A's. Then UC_X's link is removed, or corrected to member B, and a later
  // channel has a new clip of S whose title names B. With the memory off it gets
  // no source channel and title attribution to B (removed), or is B's (corrected).
  describe('an owner whose link changed during a sweep', () => {
    const TALENT_A = '00000000-0000-4000-8000-000000000003';
    const outside = entry(1, 3, { source: 'outside0001', title: 'other group' });
    const early = entry(1, 4, { source: 'sourceS0001' });
    const named = entry(2, 3, { source: 'sourceS0001', title: '夢野あかり 切り抜き' });
    const run = async (memoryOn: boolean, change: 'removed' | 'corrected') => {
      if (memoryOn) delete process.env.CLIP_FEED_MEMORY;
      else process.env.CLIP_FEED_MEMORY = 'off';
      fx.details.clear(); fx.videoCalls = [];
      resetClipAliasCache();
      const harness = settledWorld(2);
      harness.state.links = [...harness.state.links, { platformChannelId: 'UCtalentX', channelId: TALENT_A }];
      // Channel 1: a clip of an unlinked source naming nobody (rejected), and a clip of S (stored while UC_X -> A holds).
      fx.feeds.set(ucKey(1), [outside, early, entry(1, 1), entry(1, 2)]);
      for (const e of [outside, early]) fx.details.set(e.videoId, detailFor(e));
      fx.details.set('outside0001', { ...detailFor(outside), videoId: 'outside0001', channelId: 'UCothergroup' });
      fx.details.set('sourceS0001', { ...detailFor(early), videoId: 'sourceS0001', channelId: 'UCtalentX' });
      // Channel 2: a new clip of S whose title names member B.
      fx.feeds.set(ucKey(2), [named, entry(2, 1), entry(2, 2)]);
      fx.details.set(named.videoId, detailFor(named));
      // After channel 1's pass and before channel 2's, UC_X's link is removed or corrected to B.
      const existing = harness.store.existing.bind(harness.store);
      harness.store.existing = async (...args) => {
        if (args[0] === chId(2)) {
          harness.state.links = harness.state.links.filter((l) => l.platformChannelId !== 'UCtalentX');
          if (change === 'corrected') harness.state.links.push({ platformChannelId: 'UCtalentX', channelId: ROSTER });
        }
        return existing(...args);
      };
      const memory = createClipIngestMemory();
      await sweep(harness.store, memory);
      return {
        counts: harness.take(),
        inserts: harness.inserts.map((i) => ({ id: i.values.platformVideoId, stream: i.values.sourceStreamId, source: i.values.sourceChannelId, talents: i.talents })),
        sourceLookups: fx.videoCalls.filter((ids) => ids.includes('sourceS0001') || ids.includes('outside0001')),
      };
    };
    for (const change of ['removed', 'corrected'] as const) {
      it(change === 'removed'
        ? 'a link removed mid-sweep: the later clip gets no source channel and title attribution to B, exactly as with the memory off'
        : 'a link corrected to B mid-sweep: the later clip is B\'s, exactly as with the memory off', async () => {
        const on = await run(true, change);
        const off = await run(false, change);
        expect(on.inserts).toEqual(off.inserts);
        expect(on.inserts).toEqual([
          { id: early.videoId, stream: null, source: TALENT_A, talents: [{ channelId: TALENT_A, isPrimary: true }] },
          { id: named.videoId, stream: null, source: change === 'removed' ? null : ROSTER, talents: [{ channelId: ROSTER, isPrimary: true }] },
        ]);
        // One current-owner read per clip stored on a snapshot answer, none for
        // the rejected upload. No YouTube call is added.
        expect(on.counts.findYouTubeChannel).toBe(2);
        expect(on.sourceLookups).toEqual(off.sourceLookups);
        expect(on.sourceLookups).toEqual([['outside0001'], ['sourceS0001'], ['sourceS0001']]);
      });
    }
  });

  // Coordinator decision 2026-10-02: a pass that got "no item" for a source
  // settles for 2 h, like a Twitch miss; other settled passes keep 24 h.
  it('a pass with a no-item source settles for 2 h and then re-runs; other settled passes keep 24 h', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const T0 = Date.UTC(2026, 9, 2, 0, 0, 0);
      vi.setSystemTime(T0);
      const { store, take } = settledWorld(2);
      const gone = entry(1, 3, { source: 'gone0000001', title: 'other group' }); // no detail: YouTube returns no item
      const noSource = entry(2, 3, { description: NO_SOURCE });
      fx.feeds.set(ucKey(1), [gone, entry(1, 1), entry(1, 2)]);
      fx.feeds.set(ucKey(2), [noSource, entry(2, 1), entry(2, 2)]);
      for (const e of [gone, noSource]) fx.details.set(e.videoId, detailFor(e));
      await sweep(store);
      expect(fx.ingestCalls).toBe(2);
      expect(doneLog()).toMatchObject({ skippedNoSource: 1, skippedNotRoster: 1, inserted: 0 });
      take();

      vi.setSystemTime(T0 + 2 * H - 1);
      await sweep(store);
      expect(fx.ingestCalls).toBe(2);
      expect(doneLog()).toMatchObject({ settledSkips: 2 });

      fx.videoCalls = [];
      vi.setSystemTime(T0 + 2 * H);
      await sweep(store);
      expect(fx.ingestCalls).toBe(3);
      const counts = take();
      expect([counts.existing, counts.findSource]).toEqual([1, 1]); // only the no-item channel, asked again
      expect(fx.videoCalls).toContainEqual(['gone0000001']);
      expect(doneLog()).toMatchObject({ settledSkips: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an entry whose description changes re-runs the pass', async () => {
    const { store, take, noSource, outside } = rejectedWorld();
    await sweep(store);
    await sweep(store);
    expect(fx.ingestCalls).toBe(1);
    take();

    const linked = { ...noSource, description: LICENSED + 'source00123' };
    fx.feeds.set(ucKey(1), [linked, outside, entry(1, 1), entry(1, 2)]);
    fx.details.set(linked.videoId, detailFor(linked));
    await sweep(store);
    expect(fx.ingestCalls).toBe(2);
    expect(take()).toMatchObject({ existing: 1, insert: 1 });
    expect(doneLog()).toMatchObject({ inserted: 1, settledSkips: 0 });
  });

  it('a channel that throws is neither recorded nor stamped', async () => {
    const { store, take, state, stamps } = settledWorld(3);
    state.throwExisting.add(chId(2));
    await sweep(store);
    expect(stamps.flat().sort()).toEqual([chId(1), chId(3)]);
    expect(doneLog()).toMatchObject({ failed: 1 });
    take();
    state.throwExisting.clear();
    await sweep(store);
    expect(take().existing).toBe(1);
    expect(doneLog()).toMatchObject({ settledSkips: 2, failed: 0 });
  });

  it('a link change re-runs every channel', async () => {
    const { store, take, state } = settledWorld(3);
    await sweep(store);
    take();
    state.links = [...state.links, { platformChannelId: 'UCnewtalent', channelId: '00000000-0000-4000-8000-000000000003' }];
    await sweep(store);
    expect(take().existing).toBe(3);
  });

  it('a snapshot overflow takes the per-entry path with no memory', async () => {
    const { store, take, state } = settledWorld(2);
    const outside = entry(1, 3, { source: 'outside0001' });
    fx.feeds.set(ucKey(1), [outside, entry(1, 1), entry(1, 2)]);
    fx.details.set('outside0001', { ...detailFor(outside), videoId: 'outside0001', channelId: 'UCothergroup' });
    state.overflow = true;
    await sweep(store);
    await sweep(store);
    const counts = take();
    expect(counts.existing).toBe(4);
    expect(counts.findYouTubeChannel).toBe(2);
    expect(fx.videoCalls.filter((ids) => ids.includes('outside0001'))).toHaveLength(2);
    expect(doneLog()).toMatchObject({ settledSkips: 0, verdictHits: 0, linkSnapshotFallback: true });
    // Grouped stamps do not depend on the snapshot.
    expect([counts.stampRssMany, counts.stampRss ?? 0]).toEqual([2, 0]);
  });

  it('API fallback entries never use the memory', async () => {
    const { store, take, seed } = settledWorld(1);
    fx.feeds.set(ucKey(1), null);
    const entries = [entry(1, 1), entry(1, 2)];
    seed(1, entries);
    fx.fallback.set(ucKey(1), entries);
    await sweep(store);
    await sweep(store);
    expect(take().existing).toBe(2);
    expect(doneLog()).toMatchObject({ settledSkips: 0, recoveredViaApi: 1 });
  });

  it('a failed group stamp is logged once and not retried', async () => {
    const { store, take, state } = settledWorld(3);
    state.failStamps = true;
    await sweep(store);
    expect(take().stampRssMany).toBe(1);
    expect(fx.logs.filter((l) => l.level === 'error' && l.message.includes('stamp'))).toHaveLength(1);
    expect(doneLog()).toMatchObject({ fetched: 3, failed: 0 });
  });

  it('the final stamp group still goes out when the sweep is aborted mid-run', async () => {
    const { store, stamps } = settledWorld(3);
    const control = new AbortController();
    const original = store.existing.bind(store);
    store.existing = async (...args) => { const out = await original(...args); if (args[0] === chId(2)) control.abort(); return out; };
    await runSweepClips({ signal: control.signal, store, memory: sharedMemory });
    expect(stamps.flat().sort()).toEqual([chId(1), chId(2)]);
  });

  it('CLIP_FEED_MEMORY=off restores per-channel passes and stamps exactly', async () => {
    process.env.CLIP_FEED_MEMORY = 'off';
    const { store, take, stamps } = settledWorld(3);
    await sweep(store);
    await sweep(store);
    const counts = take();
    expect(counts.existing).toBe(6);
    expect(counts.updateChannel).toBe(6);
    expect([counts.stampRss, counts.stampRssMany ?? 0, counts.youtubeLinks ?? 0, counts.rosterTokens ?? 0]).toEqual([6, 0, 0, 0]);
    expect(stamps.every((s) => s.length === 1)).toBe(true);
    expect(doneLog()).not.toHaveProperty('settledSkips');
  });
});

describe('ingestClipEntries settled flag', () => {
  // A push fallback supplies its own videos.list details, so those entries are
  // not enrichment candidates: only the attribution outcome decides.
  const row = { id: chId(1), platformChannelId: ucKey(1), uploadsPlaylistId: null, language: 'ja' as const, languageSource: 'model' as const };
  const context = () => ({ memory: createClipIngestMemory(), links: youtubeLinkSnapshot([{ platformChannelId: 'UCroster', channelId: ROSTER }])!, rosterRevision: 'r' });

  it('is true for a pass with no writes, deferrals, unfinished enrichment or failed lookups', async () => {
    const { ingestClipEntries } = await import('../lib/clip/ingest');
    const { store, seed } = fakeStore([jobChannel(1)]);
    seed(1, [entry(1, 1)]);
    const res = await ingestClipEntries(row, [entry(1, 1)], { store, memory: context() });
    expect(res).toMatchObject({ settled: true, twitchMiss: false });
  });

  it('is false after a write, a deferral or an indeterminate lookup, and reports a Twitch miss', async () => {
    const { ingestClipEntries } = await import('../lib/clip/ingest');
    const cases: Array<[string, (h: ReturnType<typeof fakeStore>) => ClipEntryInput, Record<string, unknown>]> = [
      ['write', () => entry(1, 5), { settled: false, inserted: 1 }],
      ['deferral', (h) => { h.state.deferBudget = true; return entry(1, 6, { source: 'unknown0001' }); }, { settled: false, deferredVideoIds: [entry(1, 6).videoId] }],
      ['indeterminate', () => { fx.failVideos = () => new Error('YouTube 500'); return entry(1, 7, { source: 'unknown0001' }); }, { settled: false }],
      ['not on roster', () => { fx.details.set('outside0001', { ...detailFor(entry(1, 8)), videoId: 'outside0001', channelId: 'UCothergroup' }); return entry(1, 8, { source: 'outside0001', title: 'other group' }); }, { settled: true, skippedNotRoster: 1 }],
      ['twitch miss', () => entry(1, 9, { description: 'ぶいすぽっ！許諾番号：12712\n元配信 https://www.twitch.tv/videos/2870300563', title: 'other group' }), { settled: true, twitchMiss: true, noItem: false }],
      ['no item', () => entry(1, 12, { source: 'gone0000001', title: 'other group' }), { settled: true, twitchMiss: false, noItem: true, skippedNotRoster: 1 }],
    ];
    for (const [name, build, expected] of cases) {
      fx.failVideos = null;
      const harness = fakeStore([jobChannel(1)]);
      const e = build(harness);
      const res = await ingestClipEntries(row, [e], { store: harness.store, memory: context(), videoDetails: new Map([[e.videoId, detailFor(e)]]) });
      expect({ name, ...res }).toMatchObject({ name, ...expected });
    }
  });

  // Review round 3: a positive snapshot answer is confirmed before its clip is
  // stored. When the link was removed since and the title names nobody, the
  // upload is rejected as with the memory off, after that one lookup. The pass
  // decided on the current link set, not the snapshot revision in its key, so it
  // does not settle.
  it('rejects, after one owner lookup, an upload whose snapshot-linked owner was unlinked since, and does not settle', async () => {
    const { ingestClipEntries } = await import('../lib/clip/ingest');
    const harness = fakeStore([jobChannel(1)]);
    harness.state.links = []; // now: UCroster is no longer linked; the snapshot below still maps it
    const e = entry(1, 13, { source: 'linked00001', title: 'other group' });
    fx.details.set('linked00001', { ...detailFor(e), videoId: 'linked00001', channelId: 'UCroster' });
    const res = await ingestClipEntries(row, [e], { store: harness.store, memory: context(), videoDetails: new Map([[e.videoId, detailFor(e)]]) });
    expect(res).toMatchObject({ settled: false, inserted: 0, skippedNotRoster: 1 });
    expect(harness.inserts).toEqual([]);
    expect(harness.take().findYouTubeChannel).toBe(1);
  });

  // Without supplied details every unstored upload is an enrichment candidate.
  const rejectedUploads = () => {
    const noSource = entry(1, 10, { description: NO_SOURCE });
    const outside = entry(1, 11, { source: 'outside0001', title: 'other group' });
    for (const e of [noSource, outside]) fx.details.set(e.videoId, detailFor(e));
    fx.details.set('outside0001', { ...detailFor(outside), videoId: 'outside0001', channelId: 'UCothergroup' });
    return [noSource, outside];
  };

  it('is true when enrichment completed for every candidate and every unstored upload was rejected', async () => {
    const { ingestClipEntries } = await import('../lib/clip/ingest');
    const uploads = rejectedUploads();
    const res = await ingestClipEntries(row, uploads, { store: fakeStore([jobChannel(1)]).store, memory: context() });
    expect(fx.videoCalls[0]).toEqual(uploads.map((u) => u.videoId));
    expect(res).toMatchObject({ settled: true, skippedNoSource: 1, skippedNotRoster: 1, inserted: 0, updated: 0, deferredVideoIds: [] });
  });

  it('is false when enrichment was skipped or a quota deferral cut it short, with the same rejections', async () => {
    const { ingestClipEntries } = await import('../lib/clip/ingest');
    const cases: Array<[string, (h: ReturnType<typeof fakeStore>) => { skipEnrichment?: boolean }]> = [
      ['skipped', () => ({ skipEnrichment: true })],
      ['deferred', (h) => { h.state.deferNext = 1; return {}; }],
    ];
    for (const [name, build] of cases) {
      fx.videoCalls = [];
      const harness = fakeStore([jobChannel(1)]);
      const uploads = rejectedUploads();
      const res = await ingestClipEntries(row, uploads, { store: harness.store, memory: context(), ...build(harness) });
      expect({ name, enrichment: fx.videoCalls.filter((ids) => ids.includes(uploads[0]!.videoId)).length, ...res })
        .toMatchObject({ name, enrichment: 0, settled: false, skippedNoSource: 1, skippedNotRoster: 1, inserted: 0, deferredVideoIds: [] });
    }
  });
});

describe('runSweepClips on PostgreSQL', () => {
  const dialect = new PgDialect();
  function fakeDb(channels: ClipJobChannel[]) {
    const ops: Array<{ op: string; table: unknown; values?: unknown; params?: unknown[] }> = [];
    const rows = (table: unknown) => {
      if (table === clipChannel) return channels;
      if (table === channelPlatformLink) return [{ platformChannelId: 'UCroster', channelId: ROSTER }];
      if (table === channel) return [{ channelId: ROSTER, slug: 'yumeno-akari', displayName: '夢野あかり', aliases: ['夢野あかり'], platform: 'youtube', platformChannelId: 'UCroster', platformHandle: null }];
      throw new Error('unexpected table');
    };
    const query = (table: unknown) => {
      const chain = {
        where: () => chain, orderBy: () => chain, limit: () => chain, leftJoin: () => chain, innerJoin: () => chain,
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve().then(() => rows(table)).then(resolve, reject),
      };
      return chain;
    };
    return {
      ops,
      select: () => ({ from: (table: unknown) => { ops.push({ op: 'select', table }); return query(table); } }),
      update: (table: unknown) => ({ set: (values: unknown) => ({ where: async (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
        ops.push({ op: 'update', table, values, params: dialect.sqlToQuery(condition).params });
      } }) }),
    };
  }
  function pgWorld(n: number) {
    const channels = Array.from({ length: n }, (_, i) => jobChannel(i + 1));
    const db = fakeDb(channels);
    const counts: Record<string, number> = {};
    const hit = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
    fx.db = db;
    fx.writer = {
      async existing(id: string, videoIds: readonly string[]) { hit('existing'); return videoIds.map((v) => stored(v)); },
      async updateVideo() { hit('updateVideo'); },
      async insertVideoWithTalents() { hit('insert'); return true; },
      async updateChannel() { hit('updateChannel'); },
      async missingProfiles() { return []; },
    };
    for (let i = 1; i <= n; i++) fx.feeds.set(ucKey(i), [entry(i, 1), entry(i, 2)]);
    return { db, counts };
  }
  const stampOps = (db: ReturnType<typeof fakeDb>) => db.ops.filter((o) => o.op === 'update' && o.table === clipChannel);

  it('reads the link set once, stamps in groups and skips settled channels on the next sweep', async () => {
    const { db, counts } = pgWorld(3);
    await sweep(undefined);
    expect(db.ops.filter((o) => o.op === 'select' && o.table === channelPlatformLink)).toHaveLength(1);
    expect(stampOps(db)).toHaveLength(1);
    expect(stampOps(db)[0]!.values).toEqual({ lastRssPolledAt: expect.any(Date) });
    expect(stampOps(db)[0]!.params).toEqual(expect.arrayContaining([chId(1), chId(2), chId(3)]));
    expect(counts.existing).toBe(3);
    db.ops.length = 0;
    resetClipAliasCache();
    await sweep(undefined);
    expect(counts.existing).toBe(3);
    expect(stampOps(db)).toHaveLength(1);
    expect(doneLog()).toMatchObject({ settledSkips: 3 });
  });

  it('CLIP_FEED_MEMORY=off keeps one stamp per channel and no link read', async () => {
    process.env.CLIP_FEED_MEMORY = 'off';
    const { db, counts } = pgWorld(3);
    await sweep(undefined);
    await sweep(undefined);
    expect(counts.existing).toBe(6);
    expect(stampOps(db)).toHaveLength(6);
    expect(db.ops.filter((o) => o.op === 'select' && o.table === channelPlatformLink)).toHaveLength(0);
  });
});
