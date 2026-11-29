/**
 * Regression cover for the WebSub push settle rule.
 *
 * The drain used to mark every pushed event processed regardless of what the
 * feed returned. Because the feed is edge-cached for 15 minutes and the push
 * arrives ~7 seconds after the upload, that burned the notification for most
 * clips and dropped them onto the 30-minute sweep instead (measured: p50 11.2
 * min, p90 31.2 min, with only 39% stored inside a minute).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { YouTubeVideoDetail } from '@tsukimi/platform';
import type { ClipEntryInput } from './ingest';
import type { ClipJobsStore } from './jobs-store';
import type { ExistingClip } from './store';
import { CLIP_LANGUAGE_CLASSIFIER_VERSION } from '../clip-language';

const fx = vi.hoisted(() => ({
  feeds: new Map<string, unknown[] | null>(),
  details: new Map<string, unknown>(),
  feedReads: [] as Array<{ key: string; bustCache: boolean }>,
  videoCalls: [] as string[][],
}));
vi.mock('../clip-rss', () => ({
  fetchClipRss: async (key: string, options: { bustCache?: boolean }) => {
    fx.feedReads.push({ key, bustCache: options.bustCache ?? false });
    return { entries: fx.feeds.has(key) ? fx.feeds.get(key) : null };
  },
}));
vi.mock('../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../revalidate', () => ({ pushRevalidate: async () => undefined }));
vi.mock('../clip-language-model', () => ({ predictClipLanguage: async () => [] }));
vi.mock('../db', () => ({ db: () => { throw new Error('PostgreSQL is not used by the native drain'); } }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: {
    fetchVideosByIds: async (ids: string[], options?: { beforeRequest?: (units: number) => Promise<void> }) => {
      await options?.beforeRequest?.(1);
      fx.videoCalls.push(ids);
      return new Map(ids.flatMap((id) => (fx.details.has(id) ? [[id, fx.details.get(id)]] : [])));
    },
  },
}));

import { drainClipPushes, partitionPushEvents } from './push-drain';
import { createClipIngestMemory, youtubeLinkSnapshot } from './ingest-memory';
import { ClipQuotaDeferred } from './quota';

const WINDOW_MS = 20 * 60_000;
const NOW = Date.UTC(2026, 7, 21, 6, 0, 0);

function event(id: string, videoId: string, ageMs: number) {
  return { id, platformVideoId: videoId, receivedAt: new Date(NOW - ageMs) };
}

describe('partitionPushEvents', () => {
  it('defers a seen upload whose attribution was quota-denied, within the existing expiry', () => {
    const events = [event('fresh', 'vid1', 7000), event('old', 'vid2', WINDOW_MS + 1)];
    expect(
      partitionPushEvents(
        events,
        new Set(['vid1', 'vid2']),
        NOW,
        WINDOW_MS,
        new Set(['vid1', 'vid2']),
      ),
    ).toEqual({ settled: [], expired: ['old'], deferred: ['fresh'] });
  });

  it('defers rather than expires exactly on the window boundary', () => {
    const events = [event('e1', 'vid1', WINDOW_MS)];
    const res = partitionPushEvents(events, new Set(), NOW, WINDOW_MS);
    expect(res.deferred).toEqual(['e1']);
    expect(res.expired).toEqual([]);
  });

  it('judges each video separately when one clipper uploads several at once', () => {
    const events = [
      event('e1', 'vid1', 7_000),
      event('e2', 'vid2', 7_000),
      event('e3', 'vid3', WINDOW_MS + 1_000),
    ];
    const res = partitionPushEvents(events, new Set(['vid1']), NOW, WINDOW_MS);
    expect(res).toEqual({ settled: ['e1'], expired: ['e3'], deferred: ['e2'] });
  });

  it('defers everything when the feed read failed outright', () => {
    // A failed fetch reaches here as an empty id set; it is evidence of
    // nothing, so it must not settle a single event.
    const events = [event('e1', 'vid1', 7_000), event('e2', 'vid2', 60_000)];
    const res = partitionPushEvents(events, new Set(), NOW, WINDOW_MS);
    expect(res.deferred).toEqual(['e1', 'e2']);
    expect(res.settled).toEqual([]);
  });
});

describe('drainClipPushes with clip memory', () => {
  const CH = '00000000-0000-4000-8000-000000001001';
  const KEY = 'UC' + '1'.repeat(22);
  const CH2 = '00000000-0000-4000-8000-000000001002';
  const KEY2 = 'UC' + '2'.repeat(22);
  const ROSTER = '00000000-0000-4000-8000-000000000002';
  const LICENSED = 'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=';
  const entry = (n: number, source = 'source00123'): ClipEntryInput => ({
    videoId: 'clip' + String(n).padStart(7, '0'), title: '切り抜き', description: LICENSED + source,
    thumbnailUrl: null, publishedAt: '2026-09-12T00:00:00Z',
  });
  const detail = (videoId: string, channelId: string): YouTubeVideoDetail => ({ videoId, channelId, channelTitle: null, title: 'other group',
    description: null, thumbnailUrl: null, publishedAt: null, durationSeconds: 45, defaultLanguage: 'ja', defaultAudioLanguage: 'ja',
    isLivestream: false, aspectRatio: 9 / 16, viewCount: null });
  const stored = (videoId: string): ExistingClip => ({ platformVideoId: videoId, detectedLanguage: 'ja', detectedLanguageSource: 'metadata',
    languageConfidence: 0.9, languageClassifierVersion: CLIP_LANGUAGE_CLASSIFIER_VERSION, licenseNumber: '12712', durationSeconds: 45, isShort: true });

  function world() {
    const counts: Record<string, number> = {};
    const hit = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
    const clips = new Map<string, ExistingClip>();
    const settled: string[][] = [];
    const linkOptions: unknown[] = [];
    const inserts: Array<{ values: Record<string, unknown>; talents: unknown }> = [];
    const state = {
      events: [] as Array<{ id: string; video: string; at: number; key: string; ch: string }>,
      deferBudget: false,
      /** The current YouTube links; the store's snapshot of them is cached like the D1 store's. */
      links: [{ platformChannelId: 'UCroster', channelId: ROSTER }] as Array<{ platformChannelId: string; channelId: string }>,
      linkReads: 0,
    };
    let linkCache: { at: number; snapshot: ReturnType<typeof youtubeLinkSnapshot> } | undefined;
    const store = {
      recovery: { reserve: async () => { throw new Error('unused'); } },
      createBudget: () => ({ beforeRequest: async () => { if (state.deferBudget) throw new ClipQuotaDeferred('quota'); } }),
      assertInput: () => undefined,
      async selectPush() {
        hit('selectPush');
        return state.events.map((e) => ({ id: e.id, platform: 'youtube', platformChannelId: e.key, platformVideoId: e.video,
          receivedAt: new Date(e.at), clipChannelId: e.ch, uploadsPlaylistId: null, language: 'ja', languageSource: 'model' }));
      },
      async settlePush(ids: readonly string[]) { hit('settlePush'); settled.push([...ids]); state.events = state.events.filter((e) => !ids.includes(e.id)); return ids.length; },
      async existing(_id: string, videoIds: readonly string[]) { hit('existing'); return videoIds.flatMap((v) => (clips.has(v) ? [clips.get(v)!] : [])); },
      async updateVideo() { hit('updateVideo'); },
      async insertVideoWithTalents(values: { platformVideoId: string }, talents: unknown) {
        hit('insert'); inserts.push({ values, talents }); clips.set(values.platformVideoId, stored(values.platformVideoId)); return true;
      },
      async updateChannel() { hit('updateChannel'); },
      async findSource(_p: string, id: string) { hit('findSource'); return id === 'source00123' ? { id: '00000000-0000-4000-8000-000000000005', channelId: ROSTER } : undefined; },
      async approvedTalentIds() { return []; },
      async findYouTubeChannel(id: string) { hit('findYouTubeChannel'); return state.links.find((l) => l.platformChannelId === id)?.channelId ?? null; },
      async aliases() { return ['夢野あかり']; },
      async rosterTokens() { return [{ channelId: ROSTER, slug: 'akari', displayName: '夢野あかり', chipTokens: ['夢野あかり'] }]; },
      async youtubeLinks(_signal?: AbortSignal, options?: { maxAgeMs?: number }) {
        hit('youtubeLinks'); linkOptions.push(options);
        const now = Date.now();
        if (!linkCache || (options?.maxAgeMs !== undefined && !(now - linkCache.at < options.maxAgeMs))) {
          state.linkReads += 1;
          linkCache = { at: now, snapshot: youtubeLinkSnapshot(state.links) };
        }
        return linkCache.snapshot;
      },
      resetCaches() { hit('resetCaches'); },
    } as unknown as ClipJobsStore;
    const seed = (...entries: ClipEntryInput[]) => { for (const e of entries) clips.set(e.videoId, stored(e.videoId)); };
    const push = (n: number, video: string, at = Date.now(), channel: 1 | 2 = 1) => {
      state.events.push({ id: 'event-' + n, video, at, key: channel === 1 ? KEY : KEY2, ch: channel === 1 ? CH : CH2 });
    };
    const take = () => { const out = { ...counts }; for (const k of Object.keys(counts)) delete counts[k]; return out; };
    return { store, seed, push, take, settled, state, linkOptions, inserts };
  }
  const drain = (store: ClipJobsStore, memory: ReturnType<typeof createClipIngestMemory>) =>
    drainClipPushes({ signal: new AbortController().signal, store, memory });

  beforeEach(() => {
    fx.feeds.clear(); fx.details.clear(); fx.feedReads = []; fx.videoCalls = [];
    delete process.env.CLIP_FEED_MEMORY;
  });
  afterEach(() => { delete process.env.CLIP_FEED_MEMORY; });

  it('skips a settled feed, and a push stays unsettled until its video is seen', async () => {
    const { store, seed, push, take, settled, linkOptions } = world();
    const memory = createClipIngestMemory();
    const [e1, e2, e3] = [entry(1), entry(2), entry(3)];
    seed(e1, e2);
    fx.feeds.set(KEY, [e1, e2]);
    push(1, e1.videoId);
    await drain(store, memory);
    expect(take().existing).toBe(1);
    expect(settled).toEqual([['event-1']]);

    // The cache-busted feed is still the old one: the pass is skipped and the
    // push for the new upload waits.
    push(2, e3.videoId);
    await drain(store, memory);
    const skipped = take();
    expect(skipped.existing ?? 0).toBe(0);
    expect(skipped.settlePush ?? 0).toBe(0);
    expect(settled).toEqual([['event-1']]);

    fx.feeds.set(KEY, [e3, e1, e2]);
    fx.details.set(e3.videoId, detail(e3.videoId, 'UCclipper'));
    await drain(store, memory);
    const full = take();
    expect([full.existing, full.insert]).toEqual([1, 1]);
    expect(settled).toEqual([['event-1'], ['event-2']]);
    expect(fx.feedReads.every((r) => r.bustCache)).toBe(true);
    expect(linkOptions.every((o) => (o as { maxAgeMs?: number })?.maxAgeMs === 300_000)).toBe(true);
  });

  it('never settles a push still waiting for attribution, and never skips its feed', async () => {
    const { store, seed, push, take, settled, state } = world();
    const memory = createClipIngestMemory();
    const [e1, waiting] = [entry(1), entry(9, 'outside0001')];
    seed(e1);
    fx.feeds.set(KEY, [waiting, e1]);
    push(1, waiting.videoId);
    state.deferBudget = true;
    await drain(store, memory);
    await drain(store, memory);
    expect(take().existing).toBe(2);
    expect(settled).toEqual([]);

    state.deferBudget = false;
    fx.details.set('outside0001', detail('outside0001', 'UCothergroup'));
    await drain(store, memory);
    expect(settled).toEqual([['event-1']]);
  });

  // Review round 2 (P2), the reviewer's timeline. The drain reuses the link
  // snapshot for up to 5 min: it is read at 0 s, before source S's owner UC_A is
  // linked to member A at 60 s. At 120 s a push brings a new clip of S whose
  // title names member B. With the memory off the owner lookup finds A, so the
  // clip is A's with source_channel_id set; stored with title-only attribution
  // (B, no source channel) it would stay wrong for good, since stored rows never
  // re-run source attribution and the daily repair needs a local stream row.
  describe('a source owner linked after the reused link snapshot was read', () => {
    const TALENT_A = '00000000-0000-4000-8000-000000000003';
    const OWNER_A = 'UC' + 'a'.repeat(22);
    const S = 'sourceS0001';
    const run = async (memoryOn: boolean, withVerdict: boolean) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(NOW);
        if (memoryOn) delete process.env.CLIP_FEED_MEMORY;
        else process.env.CLIP_FEED_MEMORY = 'off';
        fx.feeds.clear(); fx.details.clear(); fx.videoCalls = [];
        const w = world();
        const memory = createClipIngestMemory();
        // 0 s, channel 2: with a verdict, a clip of S whose title names nobody
        // (rejected; S is not on the roster yet, so the verdict is recorded);
        // without, a clip of a stored stream. Either read loads the snapshot.
        const first = withVerdict ? entry(1, S) : entry(1);
        fx.feeds.set(KEY2, [first]);
        fx.details.set(first.videoId, detail(first.videoId, 'UCclipper'));
        fx.details.set(S, detail(S, OWNER_A));
        w.push(1, first.videoId, Date.now(), 2);
        await drain(w.store, memory);
        const firstPass: Record<string, number> = w.take();
        fx.videoCalls = [];
        // 60 s: UC_A is linked to member A.
        vi.setSystemTime(NOW + 60_000);
        w.state.links.push({ platformChannelId: OWNER_A, channelId: TALENT_A });
        // 120 s, channel 1: a new clip of S whose title names member B.
        vi.setSystemTime(NOW + 120_000);
        const named = { ...entry(2, S), title: '夢野あかり 切り抜き' };
        fx.feeds.set(KEY, [named]);
        fx.details.set(named.videoId, { ...detail(named.videoId, 'UCclipper'), title: named.title });
        w.push(2, named.videoId, Date.now(), 1);
        await drain(w.store, memory);
        return {
          firstPass,
          secondPass: w.take() as Record<string, number>,
          secondVideoCalls: fx.videoCalls,
          inserts: w.inserts.map((i) => ({ id: i.values.platformVideoId, stream: i.values.sourceStreamId, source: i.values.sourceChannelId, talents: i.talents })),
          settled: w.settled,
          linkReads: w.state.linkReads,
          verdicts: memory.size.verdicts,
          named,
        };
      } finally {
        vi.useRealTimers();
      }
    };

    for (const withVerdict of [true, false]) {
      it(withVerdict
        ? 'a remembered "not on roster" verdict: the clip is attributed to A exactly as with the memory off'
        : 'a plain miss in the reused snapshot: the clip is attributed to A exactly as with the memory off', async () => {
        const on = await run(true, withVerdict);
        const off = await run(false, withVerdict);
        expect(on.linkReads).toBe(1); // the 120 s drain reused the 0 s snapshot
        expect(on.inserts).toEqual(off.inserts);
        expect(on.inserts).toContainEqual({ id: on.named.videoId, stream: null, source: TALENT_A, talents: [{ channelId: TALENT_A, isPrimary: true }] });
        expect(on.settled).toEqual(off.settled);
        // One direct owner lookup, only for the stored clip; no YouTube call added.
        expect(on.firstPass.findYouTubeChannel ?? 0).toBe(0);
        expect(on.secondPass.findYouTubeChannel).toBe(1);
        expect(on.secondVideoCalls).toEqual(withVerdict ? [[on.named.videoId]] : [[on.named.videoId], [S]]);
        expect(off.secondVideoCalls).toEqual([[on.named.videoId], [S]]);
        // The stale verdict is dropped.
        expect(on.verdicts).toBe(0);
      });
    }
  });

  // Review round 3 (P2): the same reuse with a POSITIVE snapshot answer. The
  // snapshot read at 0 s has UC_X -> member A. At 60 s the link is removed, or
  // corrected to UC_X -> member B. At 120 s a push brings a new clip of S (owned
  // by UC_X) whose title names B. With the memory off the owner lookup decides:
  // no source channel and title attribution to B (removed), or B (corrected). A
  // clip stored as A's would stay wrong for good, as above.
  describe('a source owner whose link changed after the reused link snapshot was read', () => {
    const TALENT_A = '00000000-0000-4000-8000-000000000003';
    const OWNER_X = 'UC' + 'x'.repeat(22);
    const S = 'sourceS0001';
    const run = async (memoryOn: boolean, change: 'removed' | 'corrected') => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(NOW);
        if (memoryOn) delete process.env.CLIP_FEED_MEMORY;
        else process.env.CLIP_FEED_MEMORY = 'off';
        fx.feeds.clear(); fx.details.clear(); fx.videoCalls = [];
        const w = world();
        w.state.links.push({ platformChannelId: OWNER_X, channelId: TALENT_A });
        const memory = createClipIngestMemory();
        // 0 s, channel 2: a clip of a stored stream and a clip of an unlinked
        // source whose title names nobody (rejected). The drain loads the snapshot.
        const local = entry(1);
        const outside = entry(3, 'outside0001');
        fx.feeds.set(KEY2, [outside, local]);
        for (const e of [local, outside]) fx.details.set(e.videoId, detail(e.videoId, 'UCclipper'));
        fx.details.set('outside0001', detail('outside0001', 'UCothergroup'));
        fx.details.set(S, detail(S, OWNER_X));
        w.push(1, local.videoId, Date.now(), 2);
        await drain(w.store, memory);
        const firstPass: Record<string, number> = w.take();
        fx.videoCalls = [];
        // 60 s: UC_X's link is removed, or corrected to member B.
        vi.setSystemTime(NOW + 60_000);
        w.state.links = w.state.links.filter((l) => l.platformChannelId !== OWNER_X);
        if (change === 'corrected') w.state.links.push({ platformChannelId: OWNER_X, channelId: ROSTER });
        // 120 s, channel 1: a new clip of S whose title names member B.
        vi.setSystemTime(NOW + 120_000);
        const named = { ...entry(2, S), title: '夢野あかり 切り抜き' };
        fx.feeds.set(KEY, [named]);
        fx.details.set(named.videoId, { ...detail(named.videoId, 'UCclipper'), title: named.title });
        w.push(2, named.videoId, Date.now(), 1);
        await drain(w.store, memory);
        return {
          firstPass,
          secondPass: w.take() as Record<string, number>,
          secondVideoCalls: fx.videoCalls,
          inserts: w.inserts.map((i) => ({ id: i.values.platformVideoId, stream: i.values.sourceStreamId, source: i.values.sourceChannelId, talents: i.talents })),
          settled: w.settled,
          linkReads: w.state.linkReads,
          named,
        };
      } finally {
        vi.useRealTimers();
      }
    };

    for (const change of ['removed', 'corrected'] as const) {
      it(change === 'removed'
        ? 'a link removed since: no source channel and title attribution to B, exactly as with the memory off'
        : 'a link corrected to B since: the clip is B\'s, exactly as with the memory off', async () => {
        const on = await run(true, change);
        const off = await run(false, change);
        expect(on.linkReads).toBe(1); // the 120 s drain reused the 0 s snapshot
        expect(on.inserts).toEqual(off.inserts);
        expect(on.inserts).toContainEqual({
          id: on.named.videoId, stream: null, source: change === 'removed' ? null : ROSTER, talents: [{ channelId: ROSTER, isPrimary: true }],
        });
        expect(on.settled).toEqual(off.settled);
        // A clip of a stored stream and a rejected upload make no owner lookup;
        // the clip stored on the snapshot answer makes exactly one. No YouTube call is added.
        expect(on.firstPass.findYouTubeChannel ?? 0).toBe(0);
        expect(on.secondPass.findYouTubeChannel).toBe(1);
        expect(on.secondVideoCalls).toEqual([[on.named.videoId], [S]]);
        expect(off.secondVideoCalls).toEqual(on.secondVideoCalls);
      });
    }
  });

  it('CLIP_FEED_MEMORY=off runs a full pass on every drain', async () => {
    process.env.CLIP_FEED_MEMORY = 'off';
    const { store, seed, push, take } = world();
    const memory = createClipIngestMemory();
    const [e1, e2, e3] = [entry(1), entry(2), entry(3)];
    seed(e1, e2);
    fx.feeds.set(KEY, [e1, e2]);
    push(1, e1.videoId);
    await drain(store, memory);
    push(2, e3.videoId);
    await drain(store, memory);
    const counts = take();
    expect(counts.existing).toBe(2);
    expect(counts.youtubeLinks ?? 0).toBe(0);
  });
});
