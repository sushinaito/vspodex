/**
 * Clip source attribution and its "not on roster" verdicts (R3).
 *
 * A verdict is recorded only when YouTube answered with an item whose owner is
 * not a linked roster channel: a video's owner never changes and the link set
 * is part of the revision. "No item" is never recorded (the video may become
 * available later), nor are Twitch misses, failed lookups or quota deferrals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { channelPlatformLink, stream } from '@tsukimi/db';

const stubs = vi.hoisted(() => ({ videos: vi.fn(), tables: [] as unknown[] }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: { fetchVideosByIds: stubs.videos },
}));
vi.mock('../log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../db', () => ({
  db: () => ({
    select: () => ({
      from: (table: unknown) => {
        stubs.tables.push(table);
        return { where: () => ({ limit: async () => [] }) };
      },
    }),
  }),
}));

import { attributeClip, recheckCachedOwner } from './talent';
import { createClipIngestMemory } from './ingest-memory';
import { ClipQuotaDeferred } from './quota';
import type { ClipIngestStore } from './store';

const ROSTER = '00000000-0000-4000-8000-000000000002';
const STREAM = '00000000-0000-4000-8000-000000000005';
const budget = { beforeRequest: async () => undefined };
const detail = (channelId: string | null) => ({ videoId: 'source00123', channelId, channelTitle: null, title: 't', description: null,
  thumbnailUrl: null, publishedAt: null, durationSeconds: null, defaultLanguage: null, defaultAudioLanguage: null,
  isLivestream: true, aspectRatio: null, viewCount: null });

function fakeStore(over: Partial<ClipIngestStore> = {}) {
  const calls: string[] = [];
  const store = {
    findSource: vi.fn(async () => { calls.push('findSource'); return undefined; }),
    approvedTalentIds: vi.fn(async () => { calls.push('approvedTalentIds'); return []; }),
    findYouTubeChannel: vi.fn(async (id: string) => { calls.push('findYouTubeChannel'); return id === 'UCroster' ? ROSTER : null; }),
    createBudget: () => budget,
    ...over,
  } as unknown as ClipIngestStore;
  return { store, calls };
}
const context = (memory = createClipIngestMemory(), map: Record<string, string> = { UCroster: ROSTER }) =>
  ({ memory, links: new Map(Object.entries(map)), linkRevision: 'links-1' });

beforeEach(() => {
  stubs.videos.mockReset();
  stubs.tables = [];
});

describe('attributeClip verdicts', () => {
  it('a stored source stream wins without any provider call or record', async () => {
    const { store, calls } = fakeStore({ findSource: vi.fn(async () => ({ id: STREAM, channelId: ROSTER })) as never });
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(result).toMatchObject({ streamId: STREAM, channelId: ROSTER, verdict: 'stream' });
    expect(stubs.videos).not.toHaveBeenCalled();
    expect(calls).toEqual(['approvedTalentIds']);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(false);
  });

  it('a linked owner is attributed from the link map instead of findYouTubeChannel', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCroster')]]));
    const { store, calls } = fakeStore();
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(result).toMatchObject({ streamId: null, channelId: ROSTER, verdict: 'linked',
      talentIds: [{ channelId: ROSTER, isPrimary: true }] });
    expect(calls).toEqual(['findSource']);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(false);
  });

  it('an owner outside the link set is recorded as not on the roster', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCother')]]));
    const { store, calls } = fakeStore();
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(result).toMatchObject({ streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' });
    expect(calls).toEqual(['findSource']);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(true);
    expect(result.verdictExpiresAt).toBe(ctx.memory.verdictExpiresAt('source00123', 'links-1'));
    expect(ctx.memory.hasVerdict('source00123', 'links-2')).toBe(false);
    // The snapshot may predate a new link: the owner goes with the answer and the verdict.
    expect(result.unconfirmedOwner).toBe('UCother');
    expect(ctx.memory.verdict('source00123', 'links-1')?.ownerChannelId).toBe('UCother');
  });

  it('a video YouTube returns no item for is rejected but never recorded', async () => {
    stubs.videos.mockResolvedValue(new Map());
    const { store } = fakeStore();
    const ctx = context();
    expect(await attributeClip('source00123', undefined, budget, 'youtube', store, ctx)).toEqual(
      { streamId: null, channelId: null, talentIds: [], verdict: 'no-item' });
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(false);
    expect(ctx.memory.size.verdicts).toBe(0);
  });

  // Review round 1, finding 1: a remembered "no item" outlived the video
  // becoming available, and a new clip was attributed by title instead.
  it('a source with no item is asked again and attributed to its linked owner once it resolves (same link revision)', async () => {
    const { store } = fakeStore();
    const ctx = context();
    stubs.videos.mockResolvedValueOnce(new Map());
    expect(await attributeClip('source00123', undefined, budget, 'youtube', store, ctx)).toMatchObject({ channelId: null, talentIds: [] });
    stubs.videos.mockResolvedValueOnce(new Map([['source00123', detail('UCroster')]]));
    const later = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(later).toMatchObject({ streamId: null, channelId: ROSTER, talentIds: [{ channelId: ROSTER, isPrimary: true }], verdict: 'linked' });
    expect(stubs.videos).toHaveBeenCalledTimes(2);
  });

  it('a remembered verdict returns the empty result with no store or provider call', async () => {
    const { store, calls } = fakeStore();
    const ctx = context();
    const expiresAt = ctx.memory.recordVerdict('source00123', 'links-1', 'UCother');
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    // The hit carries its verdict's expiry (a pass settled on it must not outlive
    // it) and the owner it was recorded for (to look up before storing a clip).
    expect(result).toEqual({ streamId: null, channelId: null, talentIds: [], verdict: 'remembered', verdictExpiresAt: expiresAt, unconfirmedOwner: 'UCother' });
    expect(calls).toEqual([]);
    expect(stubs.videos).not.toHaveBeenCalled();
  });

  it('a verdict from another link revision is not used', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCroster')]]));
    const { store } = fakeStore();
    const memory = createClipIngestMemory();
    memory.recordVerdict('source00123', 'links-0', 'UCroster');
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, context(memory));
    expect(result.verdict).toBe('linked');
    expect(stubs.videos).toHaveBeenCalledTimes(1);
  });

  it('a Twitch miss is reported but never recorded or sent to YouTube', async () => {
    const { store, calls } = fakeStore();
    const ctx = context();
    const result = await attributeClip('2870300563', undefined, budget, 'twitch', store, ctx);
    expect(result).toMatchObject({ channelId: null, verdict: 'twitch-miss' });
    expect(calls).toEqual(['findSource']);
    expect(stubs.videos).not.toHaveBeenCalled();
    expect(ctx.memory.hasVerdict('2870300563', 'links-1')).toBe(false);
    expect(ctx.memory.size.verdicts).toBe(0);
  });

  it('a failed lookup is indeterminate and not recorded', async () => {
    stubs.videos.mockRejectedValue(new Error('YouTube 500'));
    const { store } = fakeStore();
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(result).toMatchObject({ channelId: null, talentIds: [], verdict: 'indeterminate' });
    expect(ctx.memory.size.verdicts).toBe(0);
  });

  it('a quota deferral is reported as deferred and not recorded', async () => {
    stubs.videos.mockRejectedValue(new ClipQuotaDeferred('quota'));
    const { store } = fakeStore();
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(result).toMatchObject({ deferredQuota: true, verdict: 'deferred' });
    expect(ctx.memory.size.verdicts).toBe(0);
  });

  it('without a context it behaves as before: store owner lookup and no memory', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCroster')]]));
    const { store, calls } = fakeStore();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store);
    expect(result).toMatchObject({ channelId: ROSTER, verdict: 'linked' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
  });

  it('without a context a "not on roster" answer is a fresh lookup: no owner left to confirm', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCother')]]));
    const { store, calls } = fakeStore();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', store);
    expect(result).toEqual({ streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
  });

  it('no source id makes no call at all', async () => {
    const { store, calls } = fakeStore();
    expect(await attributeClip(null, undefined, budget, 'youtube', store, context())).toEqual(
      { streamId: null, channelId: null, talentIds: [], verdict: 'none' });
    expect(calls).toEqual([]);
  });
});

describe('attributeClip on PostgreSQL with a link snapshot', () => {
  it('reads the stream table but never channel_platform_link', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCother')]]));
    const ctx = context();
    const result = await attributeClip('source00123', undefined, budget, 'youtube', undefined, ctx);
    expect(result.verdict).toBe('not-on-roster');
    expect(stubs.tables).toEqual([stream]);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(true);
  });

  it('without a snapshot it still queries channel_platform_link', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCother')]]));
    const result = await attributeClip('source00123', undefined, budget, 'youtube');
    expect(result.verdict).toBe('not-on-roster');
    expect(stubs.tables).toEqual([stream, channelPlatformLink]);
  });
});

// Review round 2 (P2): the push drain reuses the link snapshot for up to 5 min.
// A "not on roster" answer from a remembered verdict or from that snapshot can
// predate a new link, and a clip stored on it keeps title-only attribution for
// good. Before such a clip is stored, ingest looks the owner up once more with
// the query the memory-off path uses, and attributes as that path would.
describe('recheckCachedOwner', () => {
  const TALENT_A = '00000000-0000-4000-8000-000000000003';
  // UCtalentA is linked now; the lookup is recorded like the fake store's own.
  const linkedNow = () => {
    const harness = fakeStore();
    Object.assign(harness.store, {
      findYouTubeChannel: vi.fn(async (id: string) => { harness.calls.push('findYouTubeChannel'); return id === 'UCtalentA' ? TALENT_A : null; }),
    });
    return harness;
  };

  it('an owner linked since the cached answer is attributed exactly as with the memory off, and the verdict is dropped', async () => {
    const { store, calls } = linkedNow();
    const ctx = context();
    ctx.memory.recordVerdict('source00123', 'links-1', 'UCtalentA');
    const remembered = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(remembered).toMatchObject({ verdict: 'remembered', unconfirmedOwner: 'UCtalentA', channelId: null });
    expect(calls).toEqual([]);

    const result = await recheckCachedOwner('source00123', remembered, { store, context: ctx });
    expect(result).toEqual({ streamId: null, channelId: TALENT_A, talentIds: [{ channelId: TALENT_A, isPrimary: true }], verdict: 'linked' });
    expect(calls).toEqual(['findYouTubeChannel']);
    expect(store.findYouTubeChannel).toHaveBeenCalledWith('UCtalentA', undefined);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(false);
    expect(stubs.videos).not.toHaveBeenCalled();
  });

  it('a stale snapshot miss is looked up again the same way', async () => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCtalentA')]]));
    const { store, calls } = linkedNow();
    const ctx = context(); // the snapshot predates UCtalentA's link
    const missed = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(missed).toMatchObject({ verdict: 'not-on-roster', unconfirmedOwner: 'UCtalentA', channelId: null });
    const result = await recheckCachedOwner('source00123', missed, { store, context: ctx });
    expect(result).toEqual({ streamId: null, channelId: TALENT_A, talentIds: [{ channelId: TALENT_A, isPrimary: true }], verdict: 'linked' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
    expect(ctx.memory.size.verdicts).toBe(0);
    expect(stubs.videos).toHaveBeenCalledTimes(1);
  });

  it('an owner still unlinked keeps the answer and the verdict', async () => {
    const { store, calls } = fakeStore();
    const ctx = context();
    ctx.memory.recordVerdict('source00123', 'links-1', 'UCother');
    const remembered = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    expect(await recheckCachedOwner('source00123', remembered, { store, context: ctx })).toBe(remembered);
    expect(calls).toEqual(['findYouTubeChannel']);
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(true);
  });

  it('an answer from a fresh lookup or the stream table is returned as is, with no lookup', async () => {
    const { store, calls } = fakeStore();
    const answers = [
      { streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' as const },
      { streamId: null, channelId: null, talentIds: [], verdict: 'no-item' as const },
      { streamId: null, channelId: ROSTER, talentIds: [{ channelId: ROSTER, isPrimary: true }], verdict: 'linked' as const },
      { streamId: STREAM, channelId: ROSTER, talentIds: [{ channelId: ROSTER, isPrimary: true }], verdict: 'stream' as const },
    ];
    for (const answer of answers) expect(await recheckCachedOwner('source00123', answer, { store, context: context() })).toBe(answer);
    expect(calls).toEqual([]);
  });

  it('a failed lookup is not a non-roster answer: it throws', async () => {
    const { store } = fakeStore({ findYouTubeChannel: vi.fn(async () => { throw new Error('D1 unavailable'); }) as never });
    const ctx = context();
    ctx.memory.recordVerdict('source00123', 'links-1', 'UCother');
    const remembered = await attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
    await expect(recheckCachedOwner('source00123', remembered, { store, context: ctx })).rejects.toThrow('D1 unavailable');
    expect(ctx.memory.hasVerdict('source00123', 'links-1')).toBe(true);
  });

  it('on PostgreSQL it reads channel_platform_link, as the memory-off owner lookup does', async () => {
    const ctx = context();
    ctx.memory.recordVerdict('source00123', 'links-1', 'UCother');
    const remembered = await attributeClip('source00123', undefined, budget, 'youtube', undefined, ctx);
    expect(stubs.tables).toEqual([]);
    expect(await recheckCachedOwner('source00123', remembered, { context: ctx })).toBe(remembered);
    expect(stubs.tables).toEqual([channelPlatformLink]);
  });
});

// Review round 3 (P2): a POSITIVE link-snapshot answer can be stale too. The
// snapshot read at 0 s has UC_X -> A; at 60 s the link is removed or corrected to
// UC_X -> B; a push at 120 s that reuses the snapshot stored a new clip as A's,
// for good. So an owner answered from the snapshot is unconfirmed whether it was
// linked or not, and before a clip is stored on it ingest makes the memory-off
// owner lookup once and decides on that answer.
describe('recheckCachedOwner on a positive link-snapshot answer', () => {
  const TALENT_B = '00000000-0000-4000-8000-000000000004';
  /** The snapshot maps UCroster to ROSTER; `to` is where UCroster is linked now (null: unlinked). */
  const linkedNow = (to: string | null) => {
    const harness = fakeStore();
    Object.assign(harness.store, {
      findYouTubeChannel: vi.fn(async (id: string) => { harness.calls.push('findYouTubeChannel'); return id === 'UCroster' ? to : null; }),
    });
    return harness;
  };
  const snapshotHit = (store?: ClipIngestStore, ctx = context()) => {
    stubs.videos.mockResolvedValue(new Map([['source00123', detail('UCroster')]]));
    return attributeClip('source00123', undefined, budget, 'youtube', store, ctx);
  };

  it('carries the owner it answered for, with no lookup while attributing', async () => {
    const { store, calls } = linkedNow(ROSTER);
    expect(await snapshotHit(store)).toEqual({
      streamId: null, channelId: ROSTER, talentIds: [{ channelId: ROSTER, isPrimary: true }], verdict: 'linked', unconfirmedOwner: 'UCroster',
    });
    expect(calls).toEqual(['findSource']);
  });

  it('a link removed since: the memory-off "not on roster" answer, and no verdict is recorded', async () => {
    const { store, calls } = linkedNow(null);
    const ctx = context();
    const result = await recheckCachedOwner('source00123', await snapshotHit(store, ctx), { store, context: ctx });
    expect(result).toEqual({ streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
    expect(store.findYouTubeChannel).toHaveBeenCalledWith('UCroster', undefined);
    expect(ctx.memory.size.verdicts).toBe(0);
    expect(stubs.videos).toHaveBeenCalledTimes(1);
  });

  it('a link corrected to another member since: that member, as with the memory off', async () => {
    const { store, calls } = linkedNow(TALENT_B);
    const ctx = context();
    const result = await recheckCachedOwner('source00123', await snapshotHit(store, ctx), { store, context: ctx });
    expect(result).toEqual({ streamId: null, channelId: TALENT_B, talentIds: [{ channelId: TALENT_B, isPrimary: true }], verdict: 'linked' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
    expect(ctx.memory.size.verdicts).toBe(0);
  });

  it('an unchanged link: the same attribution, now confirmed', async () => {
    const { store, calls } = linkedNow(ROSTER);
    const result = await recheckCachedOwner('source00123', await snapshotHit(store), { store, context: context() });
    expect(result).toEqual({ streamId: null, channelId: ROSTER, talentIds: [{ channelId: ROSTER, isPrimary: true }], verdict: 'linked' });
    expect(calls).toEqual(['findSource', 'findYouTubeChannel']);
  });

  it('a failed lookup is not an answer: it throws', async () => {
    const { store } = fakeStore({ findYouTubeChannel: vi.fn(async () => { throw new Error('D1 unavailable'); }) as never });
    const hit = await snapshotHit(store);
    await expect(recheckCachedOwner('source00123', hit, { store, context: context() })).rejects.toThrow('D1 unavailable');
  });

  it('on PostgreSQL it reads channel_platform_link, as the memory-off owner lookup does', async () => {
    const ctx = context();
    const hit = await snapshotHit(undefined, ctx);
    expect(stubs.tables).toEqual([stream]);
    // The fake channel_platform_link has no row: the link is gone.
    expect(await recheckCachedOwner('source00123', hit, { context: ctx })).toEqual({ streamId: null, channelId: null, talentIds: [], verdict: 'not-on-roster' });
    expect(stubs.tables).toEqual([stream, channelPlatformLink]);
  });
});
