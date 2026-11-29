import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db', () => ({ db: vi.fn() }));
vi.mock('./revalidate', () => ({ pushRevalidate: vi.fn() }));
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import type { StatusClaim, StatusRuntimeDependencies } from './youtube-status';

const base = Date.parse('2026-09-22T12:00:00Z');
const owner = 'UC' + 'a'.repeat(22);
let status: typeof import('./youtube-status');
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(base); vi.resetModules();
  status = await import('./youtube-status');
});
afterEach(() => vi.useRealTimers());

/** Independent worker wall time, monotonic elapsed time and database time.
 * Models the shipped SQL's exact frame, first-second and durable claim guards.
 * No provider call is possible from a bootstrap or duplicate frame claim.
 */
function runtime(offset = 250, mode = 'fast') {
  let elapsed = 0;
  let stop = () => false;
  let outgoingMs = 50, returningMs = 50;
  const controller = new AbortController();
  const claimedFrames = new Set<number>();
  const arrivals: number[] = [];
  const advance = (ms: number) => { elapsed += ms; vi.setSystemTime(base + elapsed + offset); };
  const dbNow = () => base + elapsed;
  const clock = { wall: () => dbNow() + offset, monotonic: () => elapsed };
  const claim = vi.fn<StatusRuntimeDependencies['claim']>(async frame => {
    advance(outgoingMs);
    const stamp = dbNow();
    let receipt: StatusClaim['receipt'] = null;
    if (frame != null && frame === Math.floor(stamp / 30_000)) {
      if (mode === 'fallback' && frame % 10 !== 0) {
        receipt = { mode, generation: 1, frame: null, work: [], overflow: false,
          legacy: false, bucket: 'ordinary', keySuffix: 'key123', attempts: 0, serverNowMs: stamp,
          expiresAtMs: frame * 30_000 + 10_000, day: '2026-09-22', chargedDays: [] };
      } else if (stamp < frame * 30_000 + 1000 && !claimedFrames.has(frame)) {
        claimedFrames.add(frame); arrivals.push(stamp - frame * 30_000);
        receipt = { mode, generation: 1, frame, work: [['abcdefghijk', owner, 0]], overflow: false,
          legacy: false, bucket: 'ordinary', keySuffix: 'key123', attempts: 1, serverNowMs: stamp,
          expiresAtMs: frame * 30_000 + 10_000, day: '2026-09-22', chargedDays: ['2026-09-22'] };
      }
    }
    advance(returningMs);
    return { receipt, serverNowMs: stamp };
  });
  const fetch = vi.fn<StatusRuntimeDependencies['fetch']>(async (work, _key, permit) => {
    permit.consume('ordinary', 'key123');
    return work.map(c => ({ video: c[0], channel: c[1], start: new Date(base).toISOString(), end: null, archive: true }));
  });
  const apply = vi.fn<StatusRuntimeDependencies['apply']>(async () => 1);
  const complete = vi.fn<StatusRuntimeDependencies['complete']>(async () => true);
  const wait = vi.fn(async (ms: number) => {
    if (stop()) { controller.abort(); throw new Error('test finished'); }
    advance(ms);
  });
  const deps: StatusRuntimeDependencies = { claim, fetch, apply, complete, wait, clock,
    keys: () => ['test-key123'], changed: vi.fn() };
  return { deps, controller, claim, fetch, apply, complete, wait, claimedFrames, arrivals, advance, dbNow,
    stopWhen: (fn: () => boolean) => { stop = fn; },
    transport: (out: number, back: number) => { outgoingMs = out; returningMs = back; } };
}

describe('database-clock status loop', () => {
  it.each([0, 250, -250, 120_000, -120_000])('keeps admitting with worker wall offset %ims', async offset => {
    const r = runtime(offset);
    r.stopWhen(() => r.fetch.mock.calls.length >= 8);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    expect(r.fetch).toHaveBeenCalledTimes(8);
    expect(r.apply).toHaveBeenCalledTimes(8);
    expect(r.claimedFrames.size).toBe(8);
    expect(r.claim.mock.calls.filter(c => c[0] == null)).toHaveLength(1);
    expect(r.arrivals.every(ms => ms >= 100 && ms < 1000)).toBe(true);
    expect(status.youtubeStatusHealth()).toMatchObject({ failures: 0, controlFailures: 0, workFailureStreak: 0 });
  });

  it('bounds uncertain clock probes without claiming or spending a frame', async () => {
    const r = runtime(); r.transport(300, 300);
    r.stopWhen(() => r.claim.mock.calls.length >= 3);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    expect(r.claim).toHaveBeenCalledTimes(3);
    expect(r.claim.mock.calls.every(c => c[0] == null)).toBe(true);
    expect(r.wait.mock.calls.every(c => c[0] >= 30_000)).toBe(true);
    expect(r.fetch).not.toHaveBeenCalled();
    expect(r.claimedFrames.size).toBe(0);
    expect(status.youtubeStatusHealth()).toMatchObject({ degraded: true, controlFailures: 3 });
  });

  it('does not skip the next work frame after a single slow idle claim', async () => {
    const r = runtime(250, 'fallback');
    const underlying = r.claim.getMockImplementation()!;
    r.claim.mockImplementation(async (frame, ...rest) => {
      if (frame != null && frame % 10 === 9) r.transport(300, 300); else r.transport(50, 50);
      return underlying(frame, ...rest);
    });
    // Bounded: without the fix every work frame is skipped and fetch never reaches 3.
    r.stopWhen(() => r.fetch.mock.calls.length >= 3 || r.claim.mock.calls.length >= 120);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    const work = [...r.claimedFrames].sort((a, b) => a - b);
    expect(work).toHaveLength(3);
    expect(work.every(f => f % 10 === 0)).toBe(true);
    expect([work[1]! - work[0]!, work[2]! - work[1]!]).toEqual([10, 10]);
    expect(r.claim.mock.calls.filter(c => c[0] == null)).toHaveLength(1);
    expect(r.wait.mock.calls.some(c => c[0] === 30_000)).toBe(false);
  });

  // 2026-10-26 evening peak: claims entered Cloudflare in Europe at ~400-430ms
  // and the 400ms cap failed every probe for 40 minutes.
  it('keeps every fallback work frame at a 450ms evening round trip', async () => {
    const r = runtime(250, 'fallback'); r.transport(225, 225);
    r.stopWhen(() => r.fetch.mock.calls.length >= 3 || r.claim.mock.calls.length >= 120);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    const work = [...r.claimedFrames].sort((a, b) => a - b);
    expect(work).toHaveLength(3);
    expect([work[1]! - work[0]!, work[2]! - work[1]!]).toEqual([10, 10]);
    expect(r.claim.mock.calls.filter(c => c[0] == null)).toHaveLength(1);
    expect(r.arrivals.every(ms => ms >= 100 && ms < 1000)).toBe(true);
    expect(status.youtubeStatusHealth()).toMatchObject({ controlFailures: 0 });
  });

  it('falls back to one bounded probe after two consecutive slow claims, without catching up', async () => {
    const r = runtime(250, 'fallback');
    const underlying = r.claim.getMockImplementation()!;
    const slow: number[] = [];
    r.claim.mockImplementation(async (frame, ...rest) => {
      if (frame != null && slow.length < 2 && (frame % 10 === 8 || frame % 10 === 9)) { slow.push(frame); r.transport(300, 300); }
      else r.transport(50, 50);
      return underlying(frame, ...rest);
    });
    r.stopWhen(() => r.fetch.mock.calls.length >= 2 || r.claim.mock.calls.length >= 120);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    expect(slow).toHaveLength(2);
    expect(slow[1]! - slow[0]!).toBe(1);
    const skipped = slow[1]! + 1;
    expect(r.claimedFrames.has(skipped)).toBe(false);
    expect(r.claimedFrames.has(skipped + 10)).toBe(true);
    expect(r.claim.mock.calls.filter(c => c[0] == null)).toHaveLength(2);
    expect(r.arrivals.every(ms => ms >= 100 && ms < 1000)).toBe(true);
  });

  it('keeps failed fallback applications degraded across idle probes and preserves backoff history', async () => {
    const r = runtime(250, 'fallback');
    const idleHealth: ReturnType<typeof status.youtubeStatusHealth>[] = [];
    const underlyingClaim = r.claim.getMockImplementation()!;
    r.claim.mockImplementation(async (...args) => {
      const result = await underlyingClaim(...args);
      if (r.apply.mock.calls.length && result.receipt?.frame == null && result.receipt?.mode === 'fallback')
        idleHealth.push(status.youtubeStatusHealth());
      return result;
    });
    r.apply.mockRejectedValueOnce(new Error('COMMIT failed')).mockRejectedValueOnce(new Error('COMMIT failed'))
      .mockRejectedValueOnce(new Error('COMMIT failed'));
    r.stopWhen(() => r.apply.mock.calls.length >= 4);
    await status.runYouTubeStatusLoop(r.controller.signal, r.deps);
    expect(r.apply).toHaveBeenCalledTimes(4);
    expect(idleHealth.length).toBeGreaterThan(9);
    expect(idleHealth.every(h => h.degraded && h.pendingApplications === 1)).toBe(true);
    expect(idleHealth.some(h => h.workFailureStreak === 3)).toBe(true);
    expect(r.wait.mock.calls.some(c => c[0] === 30_000)).toBe(true);
    expect(status.youtubeStatusHealth()).toMatchObject({ degraded: false, failures: 0, pendingApplications: 0, workFailureStreak: 0 });
  });

  it.each([9750, 10200])('bounds final maintenance acknowledgement at frame +%ims', async finishAt => {
    const r = runtime(250, 'maintenance');
    r.apply.mockImplementation(async (_generation, _observations, _signal, frame) => {
      r.advance(frame * 30_000 + 9500 - r.dbNow());
      return 1;
    });
    r.complete.mockImplementation(async (_generation, frame) => {
      r.advance(frame * 30_000 + finishAt - r.dbNow());
      return true;
    });
    const run = status.runYouTubeStatusReconciliation({ signal: r.controller.signal }, r.deps);
    if (finishAt > 10_000) await expect(run).rejects.toThrow('frame deadline exceeded');
    else await expect(run).resolves.toBeUndefined();
    expect(r.complete).toHaveBeenCalledOnce();
    expect(r.claimedFrames.size).toBe(1);
  });
});
