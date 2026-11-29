import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ videos: vi.fn(), uploads: vi.fn(), admit: vi.fn() }));
vi.mock('@tsukimi/platform', async original => ({ ...await original<object>(),
  youtubeAdapter: { fetchVideosByIds: h.videos, fetchUploads: h.uploads } }));
vi.mock('../db', () => ({ db: () => ({}) }));
// A successful admission always committed a reservation; `admit` may commit one
// through the hook and still deny, like a later shared-admission refusal.
vi.mock('./rss-fallback-budget', () => ({
  createClipRssFallbackBudget: (_db: unknown, _source: unknown, _parent: unknown, onReserved?: () => void) => ({
    beforeRequest: async (units: number, signal?: AbortSignal) => { await h.admit(units, onReserved, signal); onReserved?.(); },
  }),
}));
import { fetchClipRssFallback, resetClipRssFallbackCooldown } from './rss-fallback';
import { ClipQuotaDeferred } from './quota';
const channel = 'UC1234567890123456789012';
const budget = { beforeRequest: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks(); resetClipRssFallbackCooldown(); vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-14T05:00:00Z'));
  h.videos.mockImplementation(async (_ids, options) => { await options.beforeRequest(1); return new Map(); });
  h.uploads.mockImplementation(async (_id, options) => { await options.beforeRequest(1); return []; });
});
afterEach(() => vi.useRealTimers());
describe('RSS failure API recovery', () => {
  it('batches only distinct pushed IDs and excludes another channel from both entries and metadata', async () => {
    h.videos.mockResolvedValue(new Map([
      ['mine', { videoId: 'mine', channelId: channel, title: 'mine' }],
      ['other', { videoId: 'other', channelId: 'UCother', title: 'other' }],
    ]));
    const result = await fetchClipRssFallback(channel, { videoIds: ['mine', 'mine', 'other'], budget });
    expect(h.videos.mock.calls[0]![0]).toEqual(['mine', 'other']);
    expect(result?.entries.map(e => e.videoId)).toEqual(['mine']);
    expect([...result!.videoDetails!.keys()]).toEqual(['mine']);
    expect(h.uploads).not.toHaveBeenCalled();
  });
  it('caps a push batch at fifty IDs and does not use playlist discovery', async () => {
    await fetchClipRssFallback(channel, { videoIds: Array.from({ length: 200 }, (_, i) => `v${i}`), budget });
    expect(h.videos.mock.calls[0]![0]).toHaveLength(50);
    expect(h.uploads).not.toHaveBeenCalled();
  });
  it('bounds a sweep to one fifteen-entry uploads page and requires a shared available slot', async () => {
    const sweepSlots = { remaining: 1 };
    await fetchClipRssFallback(channel, { budget, sweepSlots });
    expect(h.uploads).toHaveBeenCalledWith(`UU${channel.slice(2)}`, expect.objectContaining({ maxVideos: 15, beforeRequest: expect.any(Function) }));
    expect(sweepSlots.remaining).toBe(0);
    expect(await fetchClipRssFallback('UC2234567890123456789012', { budget, sweepSlots })).toBeNull();
    expect(h.uploads).toHaveBeenCalledTimes(1);
  });
  it('sweep cooldown preserves slots for other channels and cannot block a new push', async () => {
    const sweepSlots = { remaining: 3 };
    await fetchClipRssFallback(channel, { budget, sweepSlots });
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots })).toBeNull();
    expect(sweepSlots.remaining).toBe(2);
    await fetchClipRssFallback(channel, { budget, videoIds: ['new'] });
    expect(h.videos).toHaveBeenCalledTimes(1);
  });
  it('coalesces overlapping push work before any awaited request', async () => {
    await Promise.all([1, 2].map(() => fetchClipRssFallback(channel, { videoIds: ['v'], budget })));
    expect(h.videos).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await fetchClipRssFallback(channel, { videoIds: ['v'], budget });
    expect(h.videos).toHaveBeenCalledTimes(2);
  });
  it('leaves recovery unavailable when admission is denied', async () => {
    h.admit.mockRejectedValue(new ClipQuotaDeferred('quota'));
    expect(await fetchClipRssFallback(channel, { videoIds: ['v'], budget })).toBeNull();
    expect(h.admit).toHaveBeenCalledWith(1, expect.any(Function), expect.any(AbortSignal));
  });
  it('scopes cancellation to the recovery request and returns a budget without it', async () => {
    const result = await fetchClipRssFallback(channel, { videoIds: ['v'], budget });
    expect(h.admit.mock.calls[0]![2]).toBeInstanceOf(AbortSignal);
    await result!.budget.beforeRequest(1);
    expect(h.admit.mock.calls[1]![2]).toBeUndefined();
  });
  it('retries soon when the request expired while queued for admission', async () => {
    const controller = new AbortController();
    h.admit.mockImplementationOnce(async () => { controller.abort(); throw controller.signal.reason; });
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 }, signal: controller.signal })).toBeNull();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } });
    expect(h.admit).toHaveBeenCalledTimes(2);
  });
  it('keeps six hours when shared admission denies after the reservation committed', async () => {
    h.admit.mockImplementation(async (_units, onReserved?: () => void) => {
      onReserved?.();
      throw new ClipQuotaDeferred('quota');
    });
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).toBeNull();
    // A thirty-minute sweep cadence must not re-reserve the same channel.
    for (const minutes of [5, 30, 5 * 60]) {
      vi.setSystemTime(new Date('2026-09-14T05:00:00Z').getTime() + minutes * 60_000);
      expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).toBeNull();
    }
    expect(h.admit).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-09-14T11:00:00Z'));
    await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } });
    expect(h.admit).toHaveBeenCalledTimes(2);
  });
  it('retains the sweep slot but retries a pre-request denial after five minutes', async () => {
    const sweepSlots = { remaining: 1 };
    h.admit.mockRejectedValueOnce(new ClipQuotaDeferred('quota'));
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots })).toBeNull();
    expect(sweepSlots.remaining).toBe(0);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).toBeNull();
    expect(h.admit).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).not.toBeNull();
    expect(h.admit).toHaveBeenCalledTimes(2);
  });
  it('rechecks denial at Pacific midnight without carrying yesterday into the next quota day', async () => {
    vi.setSystemTime(new Date('2026-09-14T06:59:00Z'));
    h.admit.mockRejectedValueOnce(new ClipQuotaDeferred('quota'));
    await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } });
    vi.setSystemTime(new Date('2026-09-14T07:00:00Z'));
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).not.toBeNull();
    expect(h.admit).toHaveBeenCalledTimes(2);
  });
  it('keeps six hours after a request was admitted even if a later attempt is denied', async () => {
    h.admit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ClipQuotaDeferred('quota'));
    h.uploads.mockImplementationOnce(async (_id, options) => {
      await options.beforeRequest(1);
      await options.beforeRequest(1);
      return [];
    });
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).toBeNull();
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(await fetchClipRssFallback(channel, { budget, sweepSlots: { remaining: 1 } })).toBeNull();
    expect(h.uploads).toHaveBeenCalledTimes(1);
  });
  it('does not call upstream for malformed channels, empty pushes or cancelled work', async () => {
    expect(await fetchClipRssFallback('not-a-channel', { videoIds: ['v'], budget })).toBeNull();
    expect(await fetchClipRssFallback(channel, { videoIds: [], budget })).toBeNull();
    expect(await fetchClipRssFallback(channel, { videoIds: ['v'], budget, signal: AbortSignal.abort() })).toBeNull();
    expect(h.videos).not.toHaveBeenCalled(); expect(h.uploads).not.toHaveBeenCalled();
  });
});
