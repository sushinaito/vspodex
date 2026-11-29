/**
 * The YouTube pass with the REAL admission helper (youtube-live-refresh-budget)
 * over a cancellation-aware storage double: a reservation query that is
 * cancelled with the pass, or by its own 5 s deadline, must never become a
 * cached denial for the other claims or for the next pass (review round 3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentQueryAbortSignal } from '@tsukimi/db';
import { D1DeadlineError } from '@tsukimi/db/d1';

const stubs = vi.hoisted(() => ({
  claim: vi.fn(),
  finish: vi.fn(),
  release: vi.fn(),
  open: vi.fn(),
  snapshot: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...(await original<object>()),
  externalLiveEnabled: () => true,
  claimExternalLive: stubs.claim,
  finishExternalLive: stubs.finish,
  releaseExternalLive: stubs.release,
  reserveExternalTwitch: vi.fn(),
  openScheduledCupWindows: stubs.open,
}));
vi.mock('./external-history-refresh', () => ({ refreshExternalHistory: vi.fn() }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<object>()),
  twitchAdapter: { fetchLiveByAccounts: vi.fn(async () => []), fetchArchivesByAccount: vi.fn(async () => []) },
  youtubeAdapter: { fetchChannelSnapshot: stubs.snapshot, fetchUploadStreams: stubs.snapshot, fetchStreamsByVideoIds: vi.fn(async () => []), resolveChannel: vi.fn() },
}));
vi.mock('./quota', () => ({ getQuotaSnapshot: vi.fn(async () => ({ mode: 'normal', pct: 0.5 })) }));
vi.mock('./log', () => ({ log: stubs.log }));

import { drainExternalLiveYoutube, resetExternalLiveDrain } from './external-live-drain';
import { admitYoutubeLiveRefresh, resetYoutubeLiveRefreshBudget } from './youtube-live-refresh-budget';

/** Storage whose reservation query behaves like the patched driver: it is
 * rejected the moment the query-abort signal of its caller fires, and
 * otherwise answers (or hangs) as the test decides. */
type Reservation = { resolve: (admitted: boolean) => void; reject: (err: Error) => void };
const pending: Reservation[] = [];
let answer: 'admit' | 'hang' = 'admit';
const database = {
  execute: vi.fn(() => new Promise<Array<{ admitted: boolean }>>((resolve, reject) => {
    const signal = currentQueryAbortSignal();
    const entry: Reservation = { resolve: (admitted) => resolve([{ admitted }]), reject };
    signal?.addEventListener('abort', () => reject(new Error('canceling statement due to user request')), { once: true });
    if (answer === 'admit') entry.resolve(true);
    else pending.push(entry);
  })),
} as never;
const claimRow = (id: string) => ({ external_streamer_id: id, platform: 'youtube' as const, account_key: `UC${id}`, lease_token: `token-${id}`, revision: 1,
  viewer_only: false, archive_only: false, video_id: null, broadcast_status: null, current_stream_id: null, broadcast_id: null, archive_pending: false, has_pending_archives: false, handle: null });
const eight = () => Array.from({ length: 8 }, (_, i) => claimRow(String(i + 1)));
const unavailable = () => stubs.finish.mock.calls.filter((c) => 'unavailable' in (c[2] as object)).length;
const streams = () => stubs.finish.mock.calls.filter((c) => 'streams' in (c[2] as object)).length;
const record = () => stubs.log.info.mock.calls.filter((c) => c[0] === 'external YouTube refresh').map((c) => c[1] as Record<string, unknown>);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-03T11:30:00Z'));
  // These suites cover a cup in progress; the opener is off by default.
  vi.stubEnv('EXTERNAL_LIVE_CUP_WINDOWS', 'on');
  for (const fn of [stubs.claim, stubs.finish, stubs.release, stubs.open, stubs.snapshot, stubs.log.info, stubs.log.warn]) fn.mockReset();
  (database as { execute: ReturnType<typeof vi.fn> }).execute.mockClear();
  pending.length = 0;
  answer = 'admit';
  stubs.claim.mockImplementation(async (_db: unknown, platform: string) => (platform === 'youtube' ? eight() : []));
  stubs.open.mockResolvedValue({ granted: 0, open: false });
  stubs.snapshot.mockResolvedValue({ streams: [] });
  stubs.release.mockImplementation(async (_db: unknown, claims: unknown[]) => claims.length);
  resetExternalLiveDrain();
  resetYoutubeLiveRefreshBudget();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('the real admission helper under cancellation', () => {
  it('propagates a cancellation without caching a denial, and still caches a genuine storage failure', async () => {
    answer = 'hang';
    const controller = new AbortController();
    const admission = admitYoutubeLiveRefresh(database, 4, false, controller.signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(pending).toHaveLength(1);
    controller.abort(new Error('pass aborted'));
    pending.pop()!.reject(new Error('canceling statement due to user request'));
    await expect(admission).rejects.toThrow();
    expect(stubs.log.warn).not.toHaveBeenCalled();
    // No denial was cached: the next reservation runs and is admitted.
    answer = 'admit';
    expect(await admitYoutubeLiveRefresh(database, 4, false)).toBe(true);
    // A storage failure that is not a cancellation still defers the lane.
    answer = 'hang';
    const failing = admitYoutubeLiveRefresh(database, 4, false);
    await vi.advanceTimersByTimeAsync(10);
    pending.pop()!.reject(new Error('connection reset'));
    expect(await failing).toBe(false);
    expect(stubs.log.warn).toHaveBeenCalledWith('external-refresh: YouTube live budget unavailable; deferring scans', { error: 'connection reset' });
    answer = 'admit';
    expect(await admitYoutubeLiveRefresh(database, 4, false)).toBe(false);
  });

  it('throws a cancellation ahead of a cached denial, and leaves that denial in place', async () => {
    // A genuine (uncancelled) storage failure caches a denial…
    answer = 'hang';
    const failing = admitYoutubeLiveRefresh(database, 4, false);
    await vi.advanceTimersByTimeAsync(10);
    pending.pop()!.reject(new Error('connection reset'));
    expect(await failing).toBe(false);
    const queries = (database as { execute: ReturnType<typeof vi.fn> }).execute.mock.calls.length;
    // …which an already-cancelled call must not answer with: it throws, and the cache is untouched.
    const controller = new AbortController();
    controller.abort(new Error('pass aborted'));
    await expect(admitYoutubeLiveRefresh(database, 4, false, controller.signal)).rejects.toThrow('pass aborted');
    expect((database as { execute: ReturnType<typeof vi.fn> }).execute.mock.calls.length).toBe(queries);
    answer = 'admit';
    expect(await admitYoutubeLiveRefresh(database, 4, false)).toBe(false);
    expect((database as { execute: ReturnType<typeof vi.fn> }).execute.mock.calls.length).toBe(queries);
  });
});

describe('the YouTube pass with the real admission helper', () => {
  it('(a) an abort while two reservation queries are pending leaves no cached denial: the six released claims are checked 30 s later, the held pair once their leases run out, the six again when their own deadlines come due', async () => {
    // The storage double only shows that the admission cache is not poisoned.
    // The claim mock models the scheduled-only queue: a row is claimable only
    // with no live lease AND next_check_at <= now. The two held claims stay
    // leased until ~180 s; the six checked at ~30 s earn a new 3-minute
    // deadline from that check (~210 s), so lease expiry alone does not make
    // them due again.
    answer = 'hang';
    let due: 'all' | 'released' | 'held' | 'six' = 'all';
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform !== 'youtube' ? []
      : due === 'all' ? eight() : due === 'held' ? eight().slice(0, 2) : eight().slice(2));
    const controller = new AbortController();
    const pass = drainExternalLiveYoutube({ database, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toHaveLength(2);
    controller.abort();
    await pass;
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(unavailable()).toBe(0);
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external-refresh: YouTube live budget unavailable; deferring scans', expect.anything());
    // The two possibly-paid claims keep their lease; the six unstarted are handed back.
    expect(stubs.release).toHaveBeenCalledTimes(1);
    expect((stubs.release.mock.calls[0]![1] as unknown[])).toHaveLength(6);
    expect(record()).toEqual([expect.objectContaining({ started: 2, completed: 0, released: 6, held: 2, outcome: 'cancelled' })]);
    // Thirty seconds on, healthy storage: the six released claims reserve and are checked; the held pair is still leased.
    answer = 'admit';
    due = 'released';
    await vi.advanceTimersByTimeAsync(30_000);
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).toHaveBeenCalledTimes(6);
    expect(streams()).toBe(6);
    expect(unavailable()).toBe(0);
    // Just after three minutes the held pair's leases have run out: only those two are due (the six are due at ~210 s).
    due = 'held';
    await vi.advanceTimersByTimeAsync(151_000);
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).toHaveBeenCalledTimes(8);
    expect(unavailable()).toBe(0);
    // About three minutes after their own check, the six come due again.
    due = 'six';
    await vi.advanceTimersByTimeAsync(30_000);
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).toHaveBeenCalledTimes(14);
    expect(unavailable()).toBe(0);
  });

  it('(b) two admissions that hit their own 5 s deadline are cancelled while the other six are checked, none finished unavailable by a cached denial', async () => {
    answer = 'hang';
    let hung = 0;
    (database as { execute: ReturnType<typeof vi.fn> }).execute.mockImplementation(() => new Promise<Array<{ admitted: boolean }>>((resolve, reject) => {
      const signal = currentQueryAbortSignal();
      signal?.addEventListener('abort', () => reject(new Error('canceling statement due to user request')), { once: true });
      if (hung < 2) { hung++; return; }
      resolve([{ admitted: true }]);
    }));
    const pass = drainExternalLiveYoutube({ database });
    await vi.advanceTimersByTimeAsync(5_100);
    await pass;
    expect(hung).toBe(2);
    expect(stubs.snapshot).toHaveBeenCalledTimes(6);
    expect(streams()).toBe(6);
    expect(unavailable()).toBe(0);
    expect(stubs.release).not.toHaveBeenCalled();
    expect(record()).toEqual([expect.objectContaining({ claims: 8, started: 8, completed: 6, released: 0, held: 2, outcome: 'cancelled' })]);
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external-refresh: YouTube live budget unavailable; deferring scans', expect.anything());
  });

  it('(c) a store that could not answer holds every claim for its lease, none recorded unavailable, and is asked again once the leases run out (Oct 23)', async () => {
    // Oct 23: the store's 1 s commit deadline read as "budget exhausted" for
    // five minutes, and every claim in that window took the failure backoff.
    const execute = (database as { execute: ReturnType<typeof vi.fn> }).execute;
    execute.mockImplementation(() => Promise.reject(new D1DeadlineError(1000)));
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(stubs.release).not.toHaveBeenCalled();
    // Only the two claims already reserving asked the store; the rest read its one-minute deferral.
    expect(execute).toHaveBeenCalledTimes(2);
    expect(record()).toEqual([expect.objectContaining({ claims: 8, started: 8, completed: 0, released: 0, held: 8, outcome: 'cancelled' })]);
    expect(stubs.log.warn).toHaveBeenCalledWith('external-refresh: YouTube live budget unavailable; deferring scans', { error: 'Database operation exceeded 1000ms' });
    // The leases run out after three minutes, past the deferral: the store answers and every claim is checked.
    execute.mockImplementation(() => Promise.resolve([{ admitted: true }]));
    await vi.advanceTimersByTimeAsync(181_000);
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).toHaveBeenCalledTimes(8);
    expect(streams()).toBe(8);
    expect(unavailable()).toBe(0);
  });

  it('(d) a storage error that would only repeat is still a refusal: every claim takes the failure backoff, none is held (round 1, P1)', async () => {
    const execute = (database as { execute: ReturnType<typeof vi.fn> }).execute;
    execute.mockImplementation(() => Promise.reject(new Error('function reserve_external_refresh(unknown, integer, boolean) does not exist')));
    await drainExternalLiveYoutube({ database });
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(unavailable()).toBe(8);
    expect(record()).toEqual([expect.objectContaining({ claims: 8, completed: 8, held: 0 })]);
  });
});
