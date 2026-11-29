/**
 * The external-live refresh runs as two independent loops (Oct 2): the
 * YouTube pass opens the day's scheduled CR Cup window and works the YouTube
 * claims; the Twitch pass works the Twitch lanes and the history refresh. A
 * slow or failing pass must never delay or defer the other.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  enabled: vi.fn(() => true),
  claim: vi.fn(),
  finish: vi.fn(),
  release: vi.fn(),
  reserveTwitch: vi.fn(),
  open: vi.fn(),
  history: vi.fn(),
  snapshot: vi.fn(),
  known: vi.fn(),
  resolve: vi.fn(),
  admit: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...(await original<object>()),
  externalLiveEnabled: stubs.enabled,
  claimExternalLive: stubs.claim,
  finishExternalLive: stubs.finish,
  releaseExternalLive: stubs.release,
  reserveExternalTwitch: stubs.reserveTwitch,
  openScheduledCupWindows: stubs.open,
}));
vi.mock('./external-history-refresh', () => ({ refreshExternalHistory: stubs.history }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<object>()),
  twitchAdapter: { fetchLiveByAccounts: vi.fn(async () => []), fetchArchivesByAccount: vi.fn(async () => []) },
  youtubeAdapter: { fetchChannelSnapshot: stubs.snapshot, fetchUploadStreams: stubs.snapshot, fetchStreamsByVideoIds: stubs.known, resolveChannel: stubs.resolve },
}));
vi.mock('./db', () => ({ db: () => ({ execute: vi.fn() }) }));
// The drain reads the three-way answer; a boolean from `admit` means admitted or denied.
vi.mock('./youtube-live-refresh-budget', () => ({ reserveYoutubeLiveRefresh: async (...args: unknown[]) => {
  const answer = await stubs.admit(...args);
  return answer === true ? 'admitted' : answer === false ? 'denied' : answer;
} }));
vi.mock('./log', () => ({ log: stubs.log }));

import { PlatformError, twitchAdapter } from '@tsukimi/platform';
import { QueryDeadlineError } from '@tsukimi/db';
import { D1DeadlineError } from '@tsukimi/db/d1';
import { drainExternalLive, drainExternalLiveTwitch, drainExternalLiveYoutube, resetExternalLiveDrain } from './external-live-drain';
import { remoteD1Error } from './remote-d1-failure-test-fixture';

/** Real D1 remote errors, receipts included: a connection that never reached
 * the database, and a statement the database ran and rejected. */
const unreached = await remoteD1Error('transport');
const rejected = await remoteD1Error('database');

const never = () => new Promise<never>(() => {});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-03T11:30:00Z'));
  // These suites cover a cup in progress; the opener is off by default.
  vi.stubEnv('EXTERNAL_LIVE_CUP_WINDOWS', 'on');
  for (const fn of [stubs.claim, stubs.finish, stubs.release, stubs.reserveTwitch, stubs.open, stubs.history, stubs.snapshot, stubs.known, stubs.resolve, stubs.admit, stubs.log.info, stubs.log.warn]) fn.mockReset();
  stubs.enabled.mockReturnValue(true);
  stubs.claim.mockResolvedValue([]);
  stubs.open.mockResolvedValue({ granted: 0, open: false });
  stubs.history.mockResolvedValue(undefined);
  stubs.snapshot.mockResolvedValue({ streams: [] });
  stubs.known.mockResolvedValue([]);
  stubs.resolve.mockImplementation(async (handle: string) => ({ platformChannelId: `UC_${handle}` }));
  stubs.admit.mockResolvedValue(true);
  stubs.release.mockImplementation(async (_db: unknown, claims: unknown[]) => claims.length);
  resetExternalLiveDrain();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const youtubeClaims = () => stubs.claim.mock.calls.filter((c) => c[1] === 'youtube').length;
const twitchClaims = () => stubs.claim.mock.calls.filter((c) => c[1] === 'twitch').length;
/** A discovery claim (no known video): one admission of four units, then the channel snapshot. */
const claimRow = (id: string) => ({ external_streamer_id: id, platform: 'youtube' as const, account_key: `UC${id}`, lease_token: `token-${id}`, revision: 1,
  viewer_only: false, archive_only: false, video_id: null, broadcast_status: null, current_stream_id: null, broadcast_id: null, archive_pending: false, has_pending_archives: false, handle: null });
const eight = () => Array.from({ length: 8 }, (_, i) => claimRow(String(i + 1)));
const youtubeOnly = () => stubs.claim.mockImplementation(async (_db: unknown, platform: string) => (platform === 'youtube' ? eight() : []));
/** Every claim handed back, across the (single) batch release call(s). */
const released = () => stubs.release.mock.calls.flatMap((c) => (c[1] as Array<{ external_streamer_id: string }>).map((x) => String(x.external_streamer_id))).sort();
const records = () => stubs.log.info.mock.calls.filter((c) => c[0] === 'external YouTube refresh').map((c) => c[1] as Record<string, unknown>);

describe('the YouTube pass', () => {
  it('skips the cup-window opener unless EXTERNAL_LIVE_CUP_WINDOWS=on, and still drains claims', async () => {
    for (const value of [undefined, '', 'off', '1']) {
      stubs.open.mockClear();
      stubs.claim.mockClear();
      if (value === undefined) vi.unstubAllEnvs();
      else vi.stubEnv('EXTERNAL_LIVE_CUP_WINDOWS', value);
      await drainExternalLiveYoutube();
      expect(stubs.open, String(value)).not.toHaveBeenCalled();
      expect(youtubeClaims(), String(value)).toBe(1);
    }
  });

  it('opens the scheduled window before claiming, says so only when it granted something, and tolerates its absence', async () => {
    stubs.open.mockResolvedValueOnce({ granted: 25, open: true });
    await drainExternalLiveYoutube();
    expect(stubs.open).toHaveBeenCalledTimes(1);
    expect(youtubeClaims()).toBe(1);
    expect(stubs.open.mock.invocationCallOrder[0]).toBeLessThan(stubs.claim.mock.invocationCallOrder[0]!);
    expect(stubs.log.info).toHaveBeenCalledWith('external live cup windows opened', { opened: 25 });
    stubs.log.info.mockReset();
    await drainExternalLiveYoutube();
    stubs.open.mockResolvedValueOnce(null);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(3);
    expect(stubs.log.info).not.toHaveBeenCalled();
    expect(twitchClaims()).toBe(0);
    expect(stubs.history).not.toHaveBeenCalled();
  });

  it('still works the claims when the opener fails, without deferring the YouTube loop', async () => {
    // A lock or statement timeout in the opener during the cup must not cost
    // the pass its claims, nor stop the next passes for five minutes.
    stubs.open.mockRejectedValueOnce(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
    expect(stubs.log.warn).toHaveBeenCalledWith('external live cup windows not opened this pass', { error: 'canceling statement due to lock timeout' });
    await drainExternalLiveYoutube();
    expect(stubs.open).toHaveBeenCalledTimes(2);
    expect(youtubeClaims()).toBe(2);
  });

  it('reports each YouTube pass that claimed something outside a window, numbers only, and stays silent on an empty one', async () => {
    // The 2 Oct gap (a due, wanted row unclaimed for ~2.5 min while passes ran
    // every ~31 s) had no YouTube-side log to read; the window needs one.
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [{ external_streamer_id: 'a', platform: 'youtube', account_key: 'UCa', lease_token: 't', revision: 1n, viewer_only: false, archive_only: false, video_id: null, broadcast_status: null, current_stream_id: null, broadcast_id: null, archive_pending: false, has_pending_archives: false, handle: null },
        { external_streamer_id: 'b', platform: 'youtube', account_key: 'UCb', lease_token: 't', revision: 1n, viewer_only: true, archive_only: false, video_id: null, broadcast_status: null, current_stream_id: null, broadcast_id: null, archive_pending: false, has_pending_archives: false, handle: null }]
      : []);
    await drainExternalLiveYoutube();
    expect(records()).toEqual([expect.objectContaining({ opened: 0, claims: 2, event: 1, viewer: 1, started: 2, completed: 2, released: 0, held: 0, outcome: 'completed', elapsedMs: expect.any(Number) })]);
    expect(JSON.stringify(records())).not.toMatch(/UCa|UCb|lease_token|_id/);
    stubs.log.info.mockReset();
    stubs.claim.mockResolvedValue([]);
    await drainExternalLiveYoutube();
    expect(records()).toEqual([]);
  });

  it('writes the record every pass while a window is open, even with no claim, and keeps it on through an opener failure', async () => {
    // Exactly the Oct 2 case: nothing claimed while something was due. Inside a
    // window an empty pass is a finding, outside it is the normal quiet.
    stubs.open.mockResolvedValueOnce({ granted: 25, open: true });
    await drainExternalLiveYoutube();
    expect(records()).toEqual([expect.objectContaining({ opened: 25, claims: 0, event: 0, viewer: 0, started: 0, completed: 0, released: 0, outcome: 'completed', elapsedMs: expect.any(Number) })]);
    stubs.log.info.mockReset();
    stubs.open.mockResolvedValueOnce({ granted: 0, open: true });
    await drainExternalLiveYoutube();
    expect(records()).toEqual([expect.objectContaining({ opened: 0, claims: 0 })]);
    stubs.log.info.mockReset();
    // The opener failing this pass does not hide the record: the window was open last we knew.
    stubs.open.mockRejectedValueOnce(new Error('canceling statement due to lock timeout'));
    await drainExternalLiveYoutube();
    expect(records()).toEqual([expect.objectContaining({ claims: 0, outcome: 'completed' })]);
    expect(records()[0]).not.toHaveProperty('opened');
    stubs.log.info.mockReset();
    // Closed again: an empty pass is silent, so logs do not grow by 2,880 lines a day.
    stubs.open.mockResolvedValueOnce({ granted: 0, open: false });
    await drainExternalLiveYoutube();
    expect(records()).toEqual([]);
  });

  it('runs the opener for the native D1 runtime too: its own command answers through the same wrapper (0118 on D1)', async () => {
    const runtime = { externalLiveStorage: 'd1' as const } as never;
    stubs.open.mockResolvedValueOnce({ granted: 3, open: true });
    await drainExternalLiveYoutube({ database: runtime });
    expect(stubs.open).toHaveBeenCalledWith(runtime, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(stubs.claim).toHaveBeenCalledWith(runtime, 'youtube');
    expect(stubs.log.info).toHaveBeenCalledWith('external live cup windows opened', { opened: 3 });
  });

  it('hands the opener the pass signal and starts no claim when the pass is aborted while it is still pending', async () => {
    const controller = new AbortController();
    stubs.open.mockImplementation((_db: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const pass = drainExternalLiveYoutube({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await pass;
    expect(stubs.open).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(stubs.claim).not.toHaveBeenCalled();
    expect(stubs.release).not.toHaveBeenCalled();
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', expect.anything());
  });
});

describe('a bounded YouTube pass', () => {
  // Eight serial checks of up to 20 s each could outlast the 100 s pass, and a
  // claim the pass never got to would then take a 20-minute failure backoff
  // on the window's event lane. Two run at a time, nothing starts without
  // 25 s of pass left, and whatever did not start is handed back untouched.
  it('works eight slow claims two at a time and finishes them all inside the pass', async () => {
    youtubeOnly();
    let inFlight = 0, peak = 0;
    stubs.snapshot.mockImplementation(() => new Promise((resolve) => {
      peak = Math.max(peak, ++inFlight);
      setTimeout(() => { inFlight--; resolve({ streams: [] }); }, 18_000);
    }));
    const pass = drainExternalLiveYoutube();
    await vi.advanceTimersByTimeAsync(4 * 18_000 + 1_000);
    await pass;
    expect(peak).toBe(2);
    expect(stubs.admit).toHaveBeenCalledTimes(8);
    expect(stubs.finish).toHaveBeenCalledTimes(8);
    expect(stubs.finish.mock.calls.every((c) => 'streams' in (c[2] as object))).toBe(true);
    expect(stubs.release).not.toHaveBeenCalled();
  });

  it('does not start a claim that cannot finish inside the pass, and hands the rest back without a failure or a reservation', async () => {
    youtubeOnly();
    // 30 s each, two at a time: rounds at 0, 30 and 60 s fit; at 90 s less than 25 s of the 100 s pass remains.
    stubs.snapshot.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ streams: [] }), 30_000)));
    const pass = drainExternalLiveYoutube();
    await vi.advanceTimersByTimeAsync(3 * 30_000 + 1_000);
    await pass;
    expect(stubs.admit).toHaveBeenCalledTimes(6);
    expect(stubs.finish).toHaveBeenCalledTimes(6);
    expect(stubs.finish.mock.calls.some((c) => 'unavailable' in (c[2] as object))).toBe(false);
    expect(released()).toEqual(['7', '8']);
  });

  it('releases the unstarted claims on a mid-pass abort; only the two in flight record the failed request', async () => {
    const controller = new AbortController();
    youtubeOnly();
    stubs.snapshot.mockImplementation((_id: string, _state: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const pass = drainExternalLiveYoutube({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await pass;
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.finish).toHaveBeenCalledTimes(2);
    expect(stubs.finish.mock.calls.every((c) => 'unavailable' in (c[2] as object))).toBe(true);
    expect(stubs.release).toHaveBeenCalledTimes(1);
    expect(released()).toEqual(['3', '4', '5', '6', '7', '8']);
    expect(records()).toEqual([expect.objectContaining({ claims: 8, started: 2, completed: 2, released: 6, outcome: 'cancelled' })]);
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', expect.anything());
  });

  it('joins every runner, releases the unstarted claims, then defers the lane when a check cannot even record its failure', async () => {
    // Claim 1's finish and its unavailable fallback both fail (database gone or
    // the row held) while claim 2's request is still in flight: the pass must
    // wait for claim 2, start nothing more, hand 3–8 back, and only then defer.
    youtubeOnly();
    let settleClaim2!: () => void;
    stubs.snapshot.mockImplementation((id: string) => id === 'UC2'
      ? new Promise((resolve) => { settleClaim2 = () => resolve({ streams: [] }); })
      : Promise.resolve({ streams: [] }));
    stubs.finish.mockImplementation(async (_db: unknown, claim: { external_streamer_id: string }) => {
      if (claim.external_streamer_id === '1') throw new Error('db down');
      return true;
    });
    let settled = false;
    const pass = drainExternalLiveYoutube().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stubs.finish).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.release).not.toHaveBeenCalled();
    settleClaim2();
    await pass;
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(stubs.finish).toHaveBeenCalledTimes(3);
    expect(released()).toEqual(['3', '4', '5', '6', '7', '8']);
    expect(stubs.log.warn).toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', { error: 'db down' });
    expect(stubs.release.mock.invocationCallOrder[0]!).toBeLessThan(stubs.log.warn.mock.invocationCallOrder.at(-1)!);
    // Claim 1 neither completed nor was handed back: its lease expires on its own.
    expect(records()).toEqual([expect.objectContaining({ claims: 8, started: 2, completed: 1, released: 6, outcome: 'failed' })]);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
  });

  it('holds a claim cancelled during its admission (the reservation may have committed) instead of recording a failure, and reserves nothing further', async () => {
    // Both discovery admissions are in flight when the pass is aborted and
    // then come back admitted: nothing is dispatched, nothing finishes as
    // unavailable, the two units already reserved are the whole cost — and
    // those two claims keep their lease (3 minutes, the cadence) rather than
    // being handed back for the next 30 s wake-up to re-pay.
    const controller = new AbortController();
    youtubeOnly();
    const admissions: Array<(ok: boolean) => void> = [];
    stubs.admit.mockImplementation(() => new Promise<boolean>((resolve) => { admissions.push(resolve); }));
    const pass = drainExternalLiveYoutube({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    expect(admissions).toHaveLength(2);
    controller.abort();
    for (const resolve of admissions) resolve(true);
    await pass;
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(released()).toEqual(['3', '4', '5', '6', '7', '8']);
    expect(records()).toEqual([expect.objectContaining({ claims: 8, started: 2, completed: 0, released: 6, held: 2, outcome: 'cancelled' })]);
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', expect.anything());
  });

  it('keeps the lease of a check whose paid validation is cancelled at the discovery checkpoint, so the account waits out its 3-minute lease', async () => {
    // The reviewer's counterexample: two full checks, then a check that pays
    // its 1-unit validation and reaches the discovery checkpoint with less
    // than 25 s of the pass left. Handing it back would let the next 30 s
    // wake-up re-pay (15 × 5 + 1 = 76 units); holding the lease keeps the
    // next attempt ≥ 3 minutes after the claim, inside the 15-check bound.
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [1, 2, 3].map((n) => ({ ...claimRow(String(n)), video_id: `vid${n}`, broadcast_status: 'scheduled' }))
      : []);
    stubs.known.mockImplementation(([id]: string[]) => new Promise((resolve) => setTimeout(() => resolve([]), id === 'vid3' ? 38_500 : 0)));
    stubs.snapshot.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ streams: [] }), 37_000)));
    const pass = drainExternalLiveYoutube();
    await vi.advanceTimersByTimeAsync(80_000);
    await pass;
    expect(stubs.admit.mock.calls.map((c) => c[1])).toEqual([1, 1, 4, 4, 1]);
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(stubs.finish).toHaveBeenCalledTimes(2);
    expect(stubs.finish.mock.calls.every((c) => 'streams' in (c[2] as object))).toBe(true);
    expect(stubs.release).not.toHaveBeenCalled();
    expect(records()).toEqual([expect.objectContaining({ claims: 3, started: 3, completed: 2, released: 0, held: 1, outcome: 'cancelled' })]);
  });

  it('checks for cancellation after the handle resolver returns and before the snapshot: a paid discovery keeps its lease', async () => {
    // None of the 25 scheduled accounts takes this branch (all have UC… keys),
    // and the resolver itself cannot be interrupted; the checkpoint after it
    // keeps a cancelled pass from dispatching the snapshot.
    const controller = new AbortController();
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [{ ...claimRow('h'), account_key: 'depp0923' }]
      : []);
    stubs.resolve.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ platformChannelId: 'UCresolved' }), 2_000)));
    const pass = drainExternalLiveYoutube({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    await pass;
    expect(stubs.resolve).toHaveBeenCalledTimes(1);
    expect(stubs.admit).toHaveBeenCalledTimes(1);
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(stubs.release).not.toHaveBeenCalled();
    expect(records()).toEqual([expect.objectContaining({ claims: 1, started: 1, completed: 0, released: 0, held: 1, outcome: 'cancelled' })]);
  });

  it('holds a paid discovery whose resolver outlives the check’s own 20 s request timeout while the pass is alive, instead of dispatching into a dead request or recording a failure', async () => {
    // The resolver cannot be interrupted; the checkpoint after it also reads
    // the check-local request timeout, so a request that could only fail is
    // not dispatched and the claim (discovery paid) keeps its lease.
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [{ ...claimRow('h'), account_key: 'depp0923' }]
      : []);
    stubs.resolve.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ platformChannelId: 'UCresolved' }), 21_000)));
    const pass = drainExternalLiveYoutube();
    await vi.advanceTimersByTimeAsync(22_000);
    await pass;
    expect(stubs.resolve).toHaveBeenCalledTimes(1);
    expect(stubs.admit).toHaveBeenCalledTimes(1);
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(stubs.release).not.toHaveBeenCalled();
    expect(records()).toEqual([expect.objectContaining({ claims: 1, started: 1, completed: 0, released: 0, held: 1, outcome: 'cancelled' })]);
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', expect.anything());
  });

  it('treats a failed release as cleanup, never as a provider failure: logged, no deferral, the leases simply expire', async () => {
    const controller = new AbortController();
    youtubeOnly();
    stubs.snapshot.mockImplementation((_id: string, _state: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    stubs.release.mockRejectedValue(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
    const pass = drainExternalLiveYoutube({ signal: controller.signal });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await pass;
    expect(stubs.release).toHaveBeenCalledTimes(1);
    expect((stubs.release.mock.calls[0]![1] as unknown[])).toHaveLength(6);
    expect(stubs.log.warn).toHaveBeenCalledWith('external live youtube release failed', { claims: 6, error: 'canceling statement due to lock timeout' });
    expect(stubs.log.warn).not.toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', expect.anything());
    expect(records()).toEqual([expect.objectContaining({ started: 2, completed: 2, released: 0, outcome: 'cancelled' })]);
    stubs.release.mockReset();
    stubs.release.mockImplementation(async (_db: unknown, claims: unknown[]) => claims.length);
    stubs.snapshot.mockResolvedValue({ streams: [] });
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);
  });
});

describe('two independent loops', () => {
  it('lets a slow Twitch pass leave the YouTube pass untouched', async () => {
    stubs.history.mockImplementation(never);
    const twitch = drainExternalLiveTwitch();
    let settled = false;
    void twitch.then(() => { settled = true; });
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
    expect(twitchClaims()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);
    expect(settled).toBe(false);
  });

  it('defers only the loop whose pass failed, for five minutes', async () => {
    // A failed YouTube claim defers the YouTube loop (an opener failure does
    // not: see the YouTube pass tests).
    stubs.claim.mockRejectedValueOnce(new Error('claim failed'));
    await drainExternalLiveYoutube();
    expect(stubs.log.warn).toHaveBeenCalledWith('external live youtube refresh deferred for five minutes', { error: 'claim failed' });
    await drainExternalLiveYoutube();
    expect(stubs.open).toHaveBeenCalledTimes(1);
    expect(youtubeClaims()).toBe(1);
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(1);
    expect(stubs.history).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);

    stubs.history.mockRejectedValueOnce(new Error('history failed'));
    await drainExternalLiveTwitch();
    expect(stubs.log.warn).toHaveBeenCalledWith('external live twitch refresh deferred for five minutes', { error: 'history failed' });
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(2);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(3);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(3);
  });

  it('keeps the combined drain for callers that run both passes in one turn', async () => {
    await drainExternalLive();
    expect(twitchClaims()).toBe(1);
    expect(youtubeClaims()).toBe(1);
    expect(stubs.history).toHaveBeenCalledTimes(1);
    expect(stubs.open).toHaveBeenCalledTimes(1);
  });

  it('does nothing while the flag is off or the signal has aborted', async () => {
    stubs.enabled.mockReturnValue(false);
    await drainExternalLiveYoutube();
    await drainExternalLiveTwitch();
    stubs.enabled.mockReturnValue(true);
    const controller = new AbortController();
    controller.abort();
    await drainExternalLiveYoutube({ signal: controller.signal });
    await drainExternalLiveTwitch({ signal: controller.signal });
    expect(stubs.claim).not.toHaveBeenCalled();
    expect(stubs.open).not.toHaveBeenCalled();
  });
});

/** Oct 22: Kamito's YouTube check verified his broadcast live at 09:24:47. A
 * check 32 s later failed, was recorded unavailable with no log line, and hid
 * his LIVE chip until the 20-minute failure backoff ran out. A failure is no
 * evidence either way: a broadcast last verified live keeps that state (the
 * readers' 25-minute evidence limit still retires it), anything else is
 * recorded unavailable as before, and the error is logged without account IDs. */
describe('a failed check', () => {
  const known = (id: string, broadcast_status: string | null) => ({ ...claimRow(id), video_id: `video-${id}`, broadcast_status });
  const twitchRow = (id: string, broadcast_status: string | null) => ({ ...claimRow(id), platform: 'twitch' as const, account_key: `10${id}`, broadcast_status });
  const results = () => stubs.finish.mock.calls.map((c) => [(c[1] as { external_streamer_id: string }).external_streamer_id, c[2]]).sort();
  const warned = (msg: string) => stubs.log.warn.mock.calls.filter((c) => c[0] === msg).map((c) => c[1]);
  const helix = vi.mocked(twitchAdapter.fetchLiveByAccounts);
  beforeEach(() => { helix.mockReset(); helix.mockResolvedValue([]); stubs.reserveTwitch.mockResolvedValue('admitted'); });

  it('keeps a YouTube broadcast last verified live, records the others unavailable, and logs each failure', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [known('1', 'live'), known('2', 'scheduled'), claimRow('3')] : []);
    stubs.known.mockRejectedValue(new Error('YouTube API error 503: backendError'));
    stubs.snapshot.mockRejectedValue(new Error('fetch failed'));
    await drainExternalLiveYoutube();
    expect(results()).toEqual([['1', { deferred: true }], ['2', { unavailable: true }], ['3', { unavailable: true }]]);
    expect(warned('external live youtube check failed')).toEqual(expect.arrayContaining([
      { liveKept: true, error: 'YouTube API error 503' },
      { liveKept: false, error: 'YouTube API error 503' },
      { liveKept: false, error: 'fetch failed' },
    ]));
    expect(warned('external live youtube check failed')).toHaveLength(3);
    expect(records()).toEqual([expect.objectContaining({ claims: 3, completed: 3, outcome: 'completed' })]);
  });

  it('keeps a YouTube broadcast last verified live when its refresh budget is refused', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'live')] : []);
    stubs.admit.mockResolvedValue(false);
    await drainExternalLiveYoutube();
    expect(stubs.known).not.toHaveBeenCalled();
    expect(results()).toEqual([['1', { deferred: true }]]);
    expect(warned('external live youtube check failed')).toEqual([{ liveKept: true, error: 'YouTube refresh budget exhausted' }]);
  });

  it('records a broadcast that has ended unavailable, as before', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'ended')] : []);
    stubs.snapshot.mockRejectedValue(new Error('fetch failed'));
    await drainExternalLiveYoutube();
    expect(results()).toEqual([['1', { unavailable: true }]]);
  });

  it('does not keep LIVE once the known-video lookup answered that the broadcast is no longer live (round 2, P2)', async () => {
    // The lookup is evidence: ended, or gone from the answer (private, removed,
    // no longer embeddable). A discovery failure after it keeps the failure
    // backoff but not the old live state.
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'live'), known('2', 'live')] : []);
    stubs.known.mockImplementation(async ([video]: string[]) => video === 'video-1'
      ? [{ platformVideoId: 'video-1', status: 'ended', isMembersOnly: false }] : []);
    stubs.snapshot.mockRejectedValue(new Error('fetch failed'));
    await drainExternalLiveYoutube();
    expect(results()).toEqual([['1', { unavailable: true }], ['2', { unavailable: true }]]);
    expect(warned('external live youtube check failed')).toEqual([{ liveKept: false, error: 'fetch failed' }, { liveKept: false, error: 'fetch failed' }]);
  });

  it('keeps a Twitch broadcast last verified live through a failed batch, and logs the batch once without account IDs', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live'), twitchRow('2', null)] : []);
    helix.mockRejectedValueOnce(new Error('Twitch API error 500'));
    await drainExternalLiveTwitch();
    expect(results()).toEqual([['1', { deferred: true }], ['2', { unavailable: true }]]);
    expect(warned('external live twitch check failed')).toEqual([{ lane: 'live', accounts: 2, liveKept: 1, error: 'Twitch API error 500' }]);
  });

  it('logs a short error and its code, never the provider body', async () => {
    // Twitch errors carry the raw response text after a colon (round 1, P2).
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live')] : []);
    const body = `{"error":"Internal Server Error","echo":"Client-Id: secret-client-id","pad":"${'x'.repeat(4000)}"}`;
    helix.mockRejectedValueOnce(Object.assign(new Error(`Twitch API error 500: ${body}`), { code: 'rate_limited' }));
    await drainExternalLiveTwitch();
    expect(warned('external live twitch check failed')).toEqual([{ lane: 'live', accounts: 1, liveKept: 1, code: 'rate_limited', error: 'Twitch API error 500' }]);
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('2', 'live')] : []);
    stubs.known.mockRejectedValue(Object.assign(new Error(`request to https://www.googleapis.com/youtube/v3/videos?key=AIza-secret failed, ${'y'.repeat(400)}`), { code: 'not a code' }));
    await drainExternalLiveYoutube();
    const [line] = warned('external live youtube check failed') as Array<{ error: string }>;
    expect(line).toEqual({ liveKept: true, error: 'request to https' });
    expect(JSON.stringify(stubs.log.warn.mock.calls)).not.toMatch(/secret|AIza|xxxx/);
    stubs.known.mockRejectedValue(new Error('z'.repeat(400)));
    stubs.log.warn.mockClear();
    stubs.finish.mockClear();
    await drainExternalLiveYoutube();
    expect((warned('external live youtube check failed')[0] as { error: string }).error).toHaveLength(120);
  });

  it('keeps a Twitch broadcast last verified live when the observation arrives too late to record', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live'), twitchRow('2', 'scheduled')] : []);
    helix.mockResolvedValueOnce([]);
    // The observation is stamped when Helix answers; the archive lookup that
    // follows can outlast the 60 s an observation may be old when recorded.
    stubs.finish.mockImplementation(async () => { vi.setSystemTime(Date.now() + 61_000); return true; });
    await drainExternalLiveTwitch();
    expect(results()).toEqual([['1', { streams: [], observedAt: expect.any(Date) }], ['2', { unavailable: true }]]);
    stubs.finish.mockReset();
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('2', 'scheduled'), twitchRow('1', 'live')] : []);
    helix.mockResolvedValueOnce([]);
    stubs.finish.mockImplementation(async () => { vi.setSystemTime(Date.now() + 61_000); return true; });
    await drainExternalLiveTwitch();
    expect(results()).toEqual([['1', { deferred: true }], ['2', { streams: [], observedAt: expect.any(Date) }]]);
    expect(warned('external live twitch check failed')).toEqual([]);
  });

  it('logs nothing for a Twitch batch that was never dispatched', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live')] : []);
    stubs.reserveTwitch.mockResolvedValue('viewer');
    await drainExternalLiveTwitch();
    expect(results()).toEqual([['1', { deferred: true }]]);
    expect(warned('external live twitch check failed')).toEqual([]);
  });
});

describe('a check the database could not answer', () => {
  // Oct 23: a 1 s D1 commit deadline (or a D1 call whose outcome is unknown)
  // was recorded as a failed check: 20 minutes of backoff, so Shibuya Hal's
  // new broadcast went unseen and a kept LIVE outlived its 25-minute evidence.
  // No request reached the provider on that answer, so the claim is held for
  // its 3-minute lease instead: no finish, no failure.
  const known = (id: string, broadcast_status: string | null) => ({ ...claimRow(id), video_id: `video-${id}`, broadcast_status });
  const twitchRow = (id: string, broadcast_status: string | null) => ({ ...claimRow(id), platform: 'twitch' as const, account_key: `10${id}`, broadcast_status });
  const results = () => stubs.finish.mock.calls.map((c) => [(c[1] as { external_streamer_id: string }).external_streamer_id, c[2]]).sort();
  const warned = (msg: string) => stubs.log.warn.mock.calls.filter((c) => c[0] === msg).map((c) => c[1]);
  const helix = vi.mocked(twitchAdapter.fetchLiveByAccounts);
  const remoteUnknown = () => unreached;
  beforeEach(() => { helix.mockReset(); helix.mockResolvedValue([]); stubs.reserveTwitch.mockResolvedValue('admitted'); });

  it('holds a claim whose refresh budget store could not answer, instead of recording "budget exhausted"', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'live'), claimRow('2')] : []);
    stubs.admit.mockResolvedValue('unavailable');
    await drainExternalLiveYoutube();
    expect(stubs.known).not.toHaveBeenCalled();
    expect(stubs.snapshot).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(stubs.release).not.toHaveBeenCalled();
    expect(warned('external live youtube check failed')).toEqual([]);
    expect(records()).toEqual([expect.objectContaining({ claims: 2, started: 2, completed: 0, released: 0, held: 2, outcome: 'cancelled' })]);
  });

  it('holds a claim whose YouTube request admission hit its D1 deadline, since the request was never sent, and logs it', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [known('1', 'live'), known('2', 'scheduled'), claimRow('3')] : []);
    stubs.known.mockRejectedValue(new D1DeadlineError(1000));
    stubs.snapshot.mockRejectedValue(new D1DeadlineError(1000));
    await drainExternalLiveYoutube();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(warned('external live youtube check failed')).toEqual([]);
    expect(warned('external live youtube check held')).toEqual(Array(3).fill({ error: 'Database operation exceeded 1000ms' }));
    expect(records()).toEqual([expect.objectContaining({ claims: 3, completed: 0, held: 3 })]);
  });

  it('holds on a D1 call whose outcome is unknown, wrapped or not, and still records a provider failure as before', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube'
      ? [known('1', 'live'), known('2', 'live'), known('3', 'live')] : []);
    stubs.known.mockImplementation(async ([video]: string[]) => {
      if (video === 'video-1') throw remoteUnknown();
      if (video === 'video-2') throw new Error('Failed query: INSERT …', { cause: remoteUnknown() });
      throw new Error('YouTube API error 503: backendError');
    });
    await drainExternalLiveYoutube();
    expect(results()).toEqual([['3', { deferred: true }]]);
    expect(warned('external live youtube check held')).toHaveLength(2);
    expect(warned('external live youtube check failed')).toEqual([{ liveKept: true, error: 'YouTube API error 503' }]);
  });

  it('holds a YouTube check whose failure could not be recorded, without deferring the lane (round 2, P1)', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'live')] : []);
    stubs.known.mockRejectedValue(new Error('YouTube API error 503: backendError'));
    stubs.finish.mockRejectedValue(remoteUnknown());
    await drainExternalLiveYoutube();
    expect(warned('external live youtube check failed')).toEqual([{ liveKept: true, error: 'YouTube API error 503' }]);
    expect(warned('external live youtube check held')).toEqual([{ error: 'D1 remote operation failed; outcome may have committed; do not automatically retry' }]);
    expect(warned('external live youtube refresh deferred for five minutes')).toEqual([]);
    expect(records()).toEqual([expect.objectContaining({ claims: 1, completed: 0, held: 1, outcome: 'cancelled' })]);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);
  });

  it('holds a Twitch batch whose failure could not be recorded, without deferring the lane (round 2, P1)', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live'), twitchRow('2', null)] : []);
    helix.mockRejectedValue(new Error('Twitch API error 500: {"error":"Internal Server Error"}'));
    stubs.finish.mockRejectedValue(remoteUnknown());
    await drainExternalLiveTwitch();
    expect(warned('external live twitch check failed')).toHaveLength(1);
    expect(warned('external live twitch check held')).toEqual([
      { lane: 'live', accounts: 2, error: 'D1 remote operation failed; outcome may have committed; do not automatically retry' },
    ]);
    expect(warned('external live twitch refresh deferred for five minutes')).toEqual([]);
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(2);
  });

  it('holds a Twitch batch whose reservation store could not answer: no Helix call, no finish, the leases run out', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live'), twitchRow('2', null)] : []);
    stubs.reserveTwitch.mockRejectedValue(remoteUnknown());
    await drainExternalLiveTwitch();
    expect(helix).not.toHaveBeenCalled();
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(warned('external live twitch check failed')).toEqual([]);
    expect(warned('external live twitch check held')).toEqual([
      { lane: 'live', accounts: 2, error: 'D1 remote operation failed; outcome may have committed; do not automatically retry' },
    ]);
  });
  // Oct 26: since #1561 a finish the database rejected (a trigger RAISE, such
  // as a broadcast identity conflict, fails the same way every time) was held,
  // so the claim was re-checked every 3-minute lease with no backoff: ~2,400
  // YouTube units a day per account. The database answered, so it is a failed
  // check: the observation-free failure write and its 20-minute backoff.
  it('records a YouTube check whose finish the database rejected as failed, with its backoff, instead of holding it', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'youtube' ? [known('1', 'live'), claimRow('2')] : []);
    stubs.known.mockResolvedValue([]);
    stubs.finish.mockImplementation(async (_db: unknown, _claim: unknown, result: { streams?: unknown }) => { if (result.streams) throw rejected; });
    await drainExternalLiveYoutube();
    expect(results().filter(([, r]) => !(r as { streams?: unknown }).streams)).toEqual([['1', { unavailable: true }], ['2', { unavailable: true }]]);
    expect(warned('external live youtube check held')).toEqual([]);
    expect(warned('external live youtube check failed')).toHaveLength(2);
    expect(records()).toEqual([expect.objectContaining({ claims: 2, completed: 2, held: 0 })]);
  });

  it('records a Twitch batch whose finish the database rejected as failed, instead of holding it', async () => {
    stubs.claim.mockImplementation(async (_db: unknown, platform: string) => platform === 'twitch' ? [twitchRow('1', 'live'), twitchRow('2', null)] : []);
    stubs.finish.mockImplementation(async (_db: unknown, _claim: unknown, result: { streams?: unknown }) => { if (result.streams) throw rejected; });
    await drainExternalLiveTwitch();
    expect(results().filter(([, r]) => !(r as { streams?: unknown }).streams)).toEqual([['1', { deferred: true }], ['2', { unavailable: true }]]);
    expect(warned('external live twitch check held')).toEqual([]);
    expect(warned('external live twitch check failed')).toHaveLength(1);
  });
});

describe('a paid check whose finish got no answer', () => {
  // A request was sent, so the check may have been paid for, but nothing was
  // saved: not the result, and not the failure backoff either. Every 3-minute
  // lease then paid again, up to ~2,400 units a day per account. One blip must
  // not cost a chip 20 minutes (Oct 23), so the first miss changes nothing; from
  // the second in a row the account waits out the row's backoff in memory.
  const LEASE_MS = 3 * 60_000;
  const WAIT_MS = 20 * 60_000;
  const known = (id: string, broadcast_status: string | null) => ({ ...claimRow(id), video_id: `video-${id}`, broadcast_status });
  const claiming = (...rows: unknown[]) => stubs.claim.mockImplementation(async (_db: unknown, platform: string) => (platform === 'youtube' ? rows : []));
  const warned = (msg: string) => stubs.log.warn.mock.calls.filter((c) => c[0] === msg).map((c) => c[1]);
  const deferred = 'external live youtube refresh deferred for five minutes';
  const native = { externalLiveStorage: true } as never;
  const drain = () => drainExternalLiveYoutube({ database: native });
  const nextLease = async () => { await vi.advanceTimersByTimeAsync(LEASE_MS); await drain(); };
  const lastRecord = () => records().at(-1);
  /** The provider call sends its request, then answers or fails. */
  const sends = (stub: typeof stubs.snapshot, outcome: () => unknown) => stub.mockImplementation(async (...args: unknown[]) => {
    (args.at(-1) as { onDispatch?: () => void }).onDispatch?.();
    return outcome();
  });
  const answers = (stub: typeof stubs.snapshot, value: unknown) => sends(stub, () => value);
  const fails = (stub: typeof stubs.snapshot, err: unknown) => sends(stub, () => { throw err; });
  beforeEach(() => {
    answers(stubs.snapshot, { streams: [] });
    answers(stubs.known, []);
  });

  it('holds the claim after two lost finishes in a row: no admission, no provider call, not released', async () => {
    claiming(claimRow('1'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(stubs.finish).toHaveBeenCalledTimes(2);
    expect(stubs.release).not.toHaveBeenCalled();
    expect(lastRecord()).toEqual(expect.objectContaining({ claims: 1, started: 1, completed: 0, released: 0, held: 1 }));
    expect(warned(deferred)).toEqual([]);
    expect(warned('external live youtube check held').at(-1)).toEqual({ waitMs: WAIT_MS - LEASE_MS });
  });

  it.each([
    ['a known broadcast still live', () => {
      claiming(known('1', 'live'));
      answers(stubs.known, [{ status: 'live', isMembersOnly: false }]);
    }],
    ['a known broadcast that ended, with discovery refused', () => {
      claiming(known('1', 'live'));
      answers(stubs.known, [{ status: 'ended', isMembersOnly: false }]);
      stubs.admit.mockImplementation(async (_db: unknown, units: number) => units === 1);
    }],
    ['a discovery after its lookup', () => claiming(known('1', 'scheduled'))],
  ])('counts a lost finish of %s', async (_name, arrange) => {
    arrange();
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    const admissions = stubs.admit.mock.calls.length;
    expect(stubs.known).toHaveBeenCalledTimes(2);
    await nextLease();
    expect(stubs.known).toHaveBeenCalledTimes(2);
    expect(stubs.admit).toHaveBeenCalledTimes(admissions);
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
  });

  it.each([
    ['the handle lookup', () => {
      claiming({ ...claimRow('1'), account_key: 'handle-1' });
      sends(stubs.resolve, () => ({ platformChannelId: 'UC_handle-1' }));
      stubs.snapshot.mockRejectedValue(unreached);
    }],
    ['the channel snapshot', () => {
      vi.stubEnv('CHANNEL_META_REFRESH_MS', '0');
      claiming(claimRow('1'));
      fails(stubs.snapshot, unreached);
    }],
  ])('counts a request sent by %s, with the database failing after it', async (_name, arrange) => {
    arrange();
    await drain();
    await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(warned('external live youtube check held').at(-1)).toEqual({ waitMs: WAIT_MS - LEASE_MS });
  });

  it('lets exactly one paid attempt through when the 20 minutes are over, and its finish ends the wait', async () => {
    claiming(claimRow('1'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    await drain();
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    stubs.finish.mockReset();
    stubs.finish.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(1);
    await drain();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
    expect(stubs.admit).toHaveBeenCalledTimes(3);
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 1, held: 0 }));
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(4);
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 1, held: 0 }));
  });

  it('starts the wait again at once when the attempt after it loses its finish too', async () => {
    claiming(claimRow('1'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await drain();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(WAIT_MS - LEASE_MS);
    await drain();
    expect(stubs.snapshot).toHaveBeenCalledTimes(4);
  });

  it('pays about 70 times in a day of lost finishes, at five units each', async () => {
    // The first two at 0 and 3 minutes, then every 21: the first lease on the
    // 3-minute grid at least 20 minutes after the last miss.
    claiming(known('1', 'scheduled'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    for (let lease = 1; lease < 480; lease++) await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(70);
    expect(stubs.admit.mock.calls.reduce((units, c) => units + (c[1] as number), 0)).toBe(350);
  });

  it.each([
    ['a written result', () => stubs.finish.mockResolvedValueOnce(true)],
    ['a recorded failure', () => {
      stubs.snapshot.mockRejectedValueOnce(new Error('YouTube API error 503: backendError'));
      stubs.finish.mockResolvedValueOnce(true);
    }],
  ])('clears the count on %s, so a later single miss retries at the next lease', async (_name, completed) => {
    claiming(claimRow('1'));
    stubs.finish.mockRejectedValueOnce(unreached);
    await drain();
    completed();
    await nextLease();
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 1 }));
    stubs.finish.mockRejectedValueOnce(unreached);
    await nextLease();
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 0, held: 1 }));
    stubs.finish.mockResolvedValue(true);
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(4);
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 1, held: 0 }));
  });

  it.each([
    ['its budget store could not answer', () => { claiming(claimRow('1')); stubs.admit.mockResolvedValue('unavailable'); }],
    ['its reservation threw with no answer', () => { claiming(claimRow('1')); stubs.admit.mockRejectedValue(unreached); }],
    ['the admission ahead of its lookup hit a D1 deadline', () => { claiming(known('1', 'scheduled')); stubs.known.mockRejectedValue(new D1DeadlineError(1000)); }],
    ['the admission ahead of its lookup got no answer', () => { claiming(known('1', 'scheduled')); stubs.known.mockRejectedValue(unreached); }],
    ['the admission ahead of its discovery hit a D1 deadline', () => { claiming(claimRow('1')); stubs.snapshot.mockRejectedValue(new D1DeadlineError(1000)); }],
    ['the admission ahead of its discovery got no answer', () => { claiming(claimRow('1')); stubs.snapshot.mockRejectedValue(unreached); }],
  ])('never starts the wait when %s: the provider was asked nothing', async (_name, arrange) => {
    arrange();
    await drain();
    for (let lease = 0; lease < 4; lease++) await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(5);
    expect(stubs.finish).not.toHaveBeenCalled();
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
    expect(warned('external live youtube check held')).not.toContainEqual(expect.objectContaining({ waitMs: expect.any(Number) }));
  });

  it('counts a paid lookup whose discovery could not be admitted: a request was sent and nothing was saved', async () => {
    claiming(known('1', 'scheduled'));
    stubs.snapshot.mockRejectedValue(new D1DeadlineError(1000));
    await drain();
    await nextLease();
    expect(stubs.known).toHaveBeenCalledTimes(2);
    await nextLease();
    expect(stubs.known).toHaveBeenCalledTimes(2);
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
  });

  it('counts a discovery cut short: its first request was sent and the next could not be admitted', async () => {
    claiming(claimRow('1'));
    fails(stubs.snapshot, new D1DeadlineError(1000));
    await drain();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
  });

  it('does not count a discovery whose first request could not be admitted: the provider was asked nothing', async () => {
    claiming(claimRow('1'));
    stubs.snapshot.mockRejectedValue(new D1DeadlineError(1000));
    await drain();
    await nextLease();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
  });

  it('counts a real quota answer from YouTube whose failure it could not record', async () => {
    claiming(claimRow('1'));
    fails(stubs.snapshot, new PlatformError('YouTube quota exceeded (quotaExceeded)', undefined, 'quota_exceeded'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
  });

  it.each([
    ['refused', new PlatformError('YouTube daily quota exceeded', undefined, 'quota_exceeded')],
    ['not configured', new PlatformError('YouTube admission is not configured', undefined, 'quota_exceeded')],
  ])('does not count a request its own admission %s, whose failure it could not record: nothing was sent', async (_name, refusal) => {
    claiming(claimRow('1'));
    stubs.snapshot.mockRejectedValue(refusal);
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
    expect(warned('external live youtube check held')).not.toContainEqual(expect.objectContaining({ waitMs: expect.any(Number) }));
    stubs.snapshot.mockReset();
    answers(stubs.snapshot, { streams: [] });
    stubs.finish.mockReset();
    stubs.finish.mockResolvedValue(true);
    await nextLease();
    expect(lastRecord()).toEqual(expect.objectContaining({ completed: 1, held: 0 }));
  });

  it.each([
    ['a lost finish', () => { stubs.finish.mockRejectedValue(new QueryDeadlineError(1000)); }],
    ['a deadline in the next request\'s admission', () => { fails(stubs.snapshot, new QueryDeadlineError(1000)); }],
    ['an unanswered failure record', () => {
      fails(stubs.snapshot, new Error('YouTube API error 503: backendError'));
      stubs.finish.mockRejectedValue(new QueryDeadlineError(1000));
    }],
  ])('changes nothing on PostgreSQL: after %s the account retries at every lease', async (_name, arrange) => {
    claiming(claimRow('1'));
    arrange();
    await drainExternalLiveYoutube();
    for (let lease = 0; lease < 3; lease++) {
      await vi.advanceTimersByTimeAsync(LEASE_MS);
      await drainExternalLiveYoutube();
    }
    expect(stubs.snapshot).toHaveBeenCalledTimes(4);
    expect(warned('external live youtube check held')).not.toContainEqual(expect.objectContaining({ waitMs: expect.any(Number) }));
  });

  it('counts a failure it could not record, as a provider failure or after a rejected finish', async () => {
    claiming(claimRow('1'));
    let requests = 0;
    sends(stubs.snapshot, () => {
      if (++requests === 1) throw new Error('YouTube API error 503: backendError');
      return { streams: [] };
    });
    stubs.finish.mockImplementation(async (_db: unknown, _claim: unknown, result: { streams?: unknown }) => { throw result.streams ? rejected : unreached; });
    await drain();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(warned('external live youtube check failed')).toHaveLength(2);
    await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(stubs.snapshot).toHaveBeenCalledTimes(2);
    expect(lastRecord()).toEqual(expect.objectContaining({ held: 1 }));
    expect(warned(deferred)).toEqual([]);
  });

  it('does not count a refused budget whose failure it could not record: the provider was asked nothing', async () => {
    claiming(claimRow('1'));
    stubs.admit.mockResolvedValue(false);
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    for (let lease = 0; lease < 4; lease++) await nextLease();
    expect(stubs.admit).toHaveBeenCalledTimes(5);
    expect(stubs.snapshot).not.toHaveBeenCalled();
  });

  it('leaves another account in the same pass alone, and does not stop the pass', async () => {
    claiming(claimRow('1'), claimRow('2'), claimRow('3'));
    stubs.finish.mockImplementation(async (_db: unknown, claim: { account_key: string }) => {
      if (claim.account_key === 'UC1') throw unreached;
      return true;
    });
    await drain();
    await nextLease();
    stubs.snapshot.mockClear();
    stubs.admit.mockClear();
    await nextLease();
    expect(stubs.snapshot.mock.calls.map((c) => c[0]).sort()).toEqual(['UC2', 'UC3']);
    expect(stubs.admit).toHaveBeenCalledTimes(2);
    expect(lastRecord()).toEqual(expect.objectContaining({ claims: 3, started: 3, completed: 2, released: 0, held: 1, outcome: 'cancelled' }));
    expect(warned(deferred)).toEqual([]);
  });

  it('is forgotten by resetExternalLiveDrain', async () => {
    claiming(claimRow('1'));
    stubs.finish.mockRejectedValue(unreached);
    await drain();
    await nextLease();
    resetExternalLiveDrain();
    await nextLease();
    expect(stubs.snapshot).toHaveBeenCalledTimes(3);
  });
});

describe('a pass the database could not answer', () => {
  // Oct 23: about forty five-minute deferrals in six hours on each lane, nearly
  // all a claim or history refresh missing its 1 s D1 commit window, or a D1
  // call whose outcome is unknown. Each stopped every check on the lane for
  // five minutes: long enough to push a live person's 20-minute recheck past
  // the readers' 25-minute evidence limit. The database not answering says
  // nothing about the work, so the pass is held: logged, and the next wake-up
  // runs it again. A claim that may have committed keeps its 3-minute lease.
  // Any other pass failure still defers its lane for five minutes.
  const warned = (msg: string) => stubs.log.warn.mock.calls.filter((c) => c[0] === msg).map((c) => c[1]);
  const remoteUnknown = () => unreached;
  const unknownMessage = 'D1 remote operation failed; outcome may have committed; do not automatically retry';

  it('runs the YouTube pass again at the next wake-up after its claim missed the D1 deadline', async () => {
    stubs.claim.mockRejectedValueOnce(new D1DeadlineError(1000));
    await drainExternalLiveYoutube();
    expect(warned('external live youtube pass held')).toEqual([{ error: 'Database operation exceeded 1000ms' }]);
    expect(warned('external live youtube refresh deferred for five minutes')).toEqual([]);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);
    expect(stubs.open).toHaveBeenCalledTimes(2);
  });

  it('holds the YouTube pass on a claim whose D1 outcome is unknown, wrapped or not', async () => {
    stubs.claim
      .mockRejectedValueOnce(remoteUnknown())
      .mockRejectedValueOnce(new Error('Failed query: INSERT INTO app_external_live_command …', { cause: remoteUnknown() }));
    await drainExternalLiveYoutube();
    await drainExternalLiveYoutube();
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(3);
    expect(warned('external live youtube pass held')).toEqual([{ error: unknownMessage }, { error: unknownMessage }]);
    expect(warned('external live youtube refresh deferred for five minutes')).toEqual([]);
  });

  it('runs the Twitch pass again after its claim or its history refresh could not be answered, and leaves the YouTube loop alone', async () => {
    stubs.claim.mockRejectedValueOnce(new D1DeadlineError(1000));
    await drainExternalLiveTwitch();
    expect(stubs.history).not.toHaveBeenCalled();
    stubs.history.mockRejectedValueOnce(remoteUnknown());
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(2);
    expect(stubs.history).toHaveBeenCalledTimes(1);
    await drainExternalLiveTwitch();
    expect(twitchClaims()).toBe(3);
    expect(stubs.history).toHaveBeenCalledTimes(2);
    expect(warned('external live twitch pass held')).toEqual([{ error: 'Database operation exceeded 1000ms' }, { error: unknownMessage }]);
    expect(warned('external live twitch refresh deferred for five minutes')).toEqual([]);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
  });

  it('defers the lane for five minutes when the database answered the claim with a rejection', async () => {
    stubs.claim.mockRejectedValueOnce(new Error('Failed query: INSERT INTO app_external_live_command …', { cause: rejected }));
    await drainExternalLiveYoutube();
    expect(warned('external live youtube pass held')).toEqual([]);
    expect(warned('external live youtube refresh deferred for five minutes')).toHaveLength(1);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
  });

  it('still defers the lane for five minutes on any other pass failure', async () => {
    stubs.claim.mockRejectedValueOnce(new Error('no such table: public__external_streamer_live_state'));
    await drainExternalLiveYoutube();
    expect(warned('external live youtube refresh deferred for five minutes')).toEqual([{ error: 'no such table: public__external_streamer_live_state' }]);
    expect(warned('external live youtube pass held')).toEqual([]);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await drainExternalLiveYoutube();
    expect(youtubeClaims()).toBe(2);
  });
});
