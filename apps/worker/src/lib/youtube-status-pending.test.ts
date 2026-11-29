import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db', () => ({ db: vi.fn() }));
vi.mock('./revalidate', () => ({ pushRevalidate: vi.fn() }));
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import type { StatusFrameDependencies } from './youtube-status';

const base = Date.parse('2026-09-22T12:00:00Z');
const owner = 'UC' + 'a'.repeat(22);
const id = (n: number) => String(n).padStart(11, '0');
const range = (first: number, count: number) => Array.from({ length: count }, (_, i) => id(first + i));
let status: typeof import('./youtube-status');
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(base); vi.resetModules();
  status = await import('./youtube-status');
});
afterEach(() => vi.useRealTimers());

function fixture() {
  let selected: string[] = [], overflow = false, sequence = 0;
  let response: (video: string) => 'none' | 'start' | 'end' = () => 'none';
  // Model only committed lifecycle state. A rejected apply changes no row.
  const stored = new Map<string, 0 | 1 | 2>();
  const apply = vi.fn<StatusFrameDependencies['apply']>(async (_generation, observations) => {
    for (const observation of observations) {
      const rank = 'withdrawn' in observation || observation.end ? 2 : 1;
      stored.set(observation.video, Math.max(stored.get(observation.video) ?? 0, rank) as 1 | 2);
    }
    return observations.length;
  });
  const fetch = vi.fn<StatusFrameDependencies['fetch']>(async (batch, _key, permit) => {
    permit.consume('ordinary', 'key123');
    return batch.map(([video, channel]) => {
      const result = response(video);
      return { video, channel, start: result === 'none' ? null : '2026-09-22T11:00:00Z',
        end: result === 'end' ? '2026-09-22T11:30:00Z' : null, archive: result !== 'none' };
    });
  });
  const deps: StatusFrameDependencies = {
    claim: async frame => ({ receipt: { mode: 'fast', generation: 1, frame, overflow,
      work: selected.map(video => [video, owner, stored.get(video) === 1 ? 1 : 0]),
      legacy: false, bucket: 'ordinary', keySuffix: 'key123', attempts: Math.ceil(selected.length / 50),
      serverNowMs: Date.now(), expiresAtMs: Date.now() + 10_000, day: '2026-09-22', chargedDays: ['2026-09-22'] }, serverNowMs: Date.now() }),
    fetch, apply, changed: vi.fn(), clock: { wall: () => Date.now(), monotonic: () => Date.now() - base },
  };
  return { stored, apply, fetch,
    selection: (ids: string[], truncated: boolean) => { selected = ids; overflow = truncated; },
    observations: (fn: typeof response) => { response = fn; },
    failApply: () => apply.mockRejectedValueOnce(Error('COMMIT failed')),
    run: () => {
      const monotonic = sequence++ * 30_000;
      vi.setSystemTime(base + monotonic);
      return status.runYouTubeStatusFrame({ frame: Date.now() / 30_000, dispatchAt: monotonic,
        expiresAt: monotonic + 10_000 }, 'test-key123', new AbortController().signal, deps);
    },
  };
}

describe('unresolved YouTube lifecycle applications', () => {
  it('preserves an unapplied end through a lower-ranked start acknowledgement and committed live claim', async () => {
    const f = fixture(); f.selection([id(0)], false); f.observations(() => 'end'); f.failApply();
    await expect(f.run()).rejects.toThrow('COMMIT failed');
    expect(f.stored.get(id(0))).toBeUndefined();
    f.observations(() => 'start');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(f.stored.get(id(0))).toBe(1);
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 1, degraded: true });
    f.observations(() => 'none');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 1, degraded: true });
    f.observations(() => 'end');
    expect(await f.run()).toMatchObject({ complete: true });
    expect(f.stored.get(id(0))).toBe(2);
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 0, pendingCoverage: null, degraded: false });
    expect(f.apply).toHaveBeenCalledTimes(3);
    expect(f.fetch).toHaveBeenCalledTimes(4);
  });

  it('retains failed work across 101 eligible IDs rotating and then returning to 100', async () => {
    const f = fixture(); f.selection(range(0, 100), true);
    f.observations(video => video === id(99) ? 'end' : 'none'); f.failApply();
    await expect(f.run()).rejects.toThrow('COMMIT failed');
    f.selection([id(100), ...range(0, 99)], true); f.observations(() => 'none');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 1, overflow: true, degraded: true });
    f.selection(range(0, 100), false);
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 1, overflow: false, degraded: true });
    expect(f.stored.get(id(99))).toBeUndefined();
    expect(f.apply).toHaveBeenCalledOnce();
    f.observations(video => video === id(99) ? 'end' : 'none');
    expect(await f.run()).toMatchObject({ complete: true });
    expect(f.stored.get(id(99))).toBe(2);
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 0, degraded: false });
  });

  it('clears a missing pending identity only when the committed selection is untruncated', async () => {
    const f = fixture(); f.selection([id(0)], true); f.observations(() => 'end'); f.failApply();
    await expect(f.run()).rejects.toThrow('COMMIT failed');
    f.selection([id(1)], true); f.observations(() => 'none');
    await f.run();
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 1, degraded: true });
    f.selection([id(1)], false);
    expect(await f.run()).toMatchObject({ complete: true });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 0, degraded: false });
  });

  it.each([0, 1])('does not infer per-ID application from a partial changed count of %i', async changed => {
    const f = fixture(); f.selection([id(0), id(1)], false); f.observations(() => 'start');
    f.apply.mockImplementationOnce(async () => {
      if (changed) f.stored.set(id(0), 1);
      return changed;
    });
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 2, degraded: true });
    f.observations(() => 'none');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth().pendingApplications).toBe(2 - changed);
    f.observations(() => 'start');
    expect(await f.run()).toMatchObject({ complete: true });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 0, degraded: false });
  });

  it('bounds rotated failure memory and resolves conservative coverage without synthesizing writes', async () => {
    const f = fixture();
    for (let batch = 0; batch < 20; batch++) {
      f.selection(range(batch * 100, 100), true);
      f.observations(() => batch % 2 ? 'end' : 'start'); f.failApply();
      await expect(f.run()).rejects.toThrow('COMMIT failed');
      expect(status.youtubeStatusHealth().pendingApplications).toBe(100);
      if (batch > 0) expect(status.youtubeStatusHealth().pendingCoverage).toBe('ended');
    }
    // These ten were outside the per-ID cache. The complete set gives them
    // conservative end targets; a no-start response cannot resolve the loss.
    f.selection(range(1990, 10), false); f.observations(() => 'none');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 10, pendingCoverage: null, degraded: true });
    expect(f.apply).toHaveBeenCalledTimes(20); // health targets never become writes
    f.observations(() => 'start');
    expect(await f.run()).toMatchObject({ complete: false });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 10, degraded: true });
    f.observations(() => 'end');
    expect(await f.run()).toMatchObject({ complete: true });
    expect(status.youtubeStatusHealth()).toMatchObject({ pendingApplications: 0, pendingCoverage: null, degraded: false });
  });
});
