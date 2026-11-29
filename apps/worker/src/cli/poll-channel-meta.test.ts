/**
 * Channel metadata cadence (R2): channels.list at most every 6 h per link.
 *
 * The first YouTube poll of a link after a restart carries channel metadata;
 * later polls inside the window read only the uploads playlist and videos.list.
 * The "fetched" mark is set only after an apply that carried the metadata is
 * confirmed successful, on the native path and on both PostgreSQL paths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnedPollResult } from '@tsukimi/db/d1';
import type { PollAttempt, PollRow, PollStore } from '../lib/poll-store';

const stubs = vi.hoisted(() => ({
  full: vi.fn(),
  uploads: vi.fn(),
  twitch: vi.fn(),
  apply: vi.fn(),
  db: null as unknown,
  leased: false,
}));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: { fetchChannelSnapshot: stubs.full, fetchUploadStreams: stubs.uploads },
  twitchAdapter: { fetchChannelSnapshot: stubs.twitch },
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...(await original<typeof import('@tsukimi/db')>()),
  applyChannelSnapshot: stubs.apply,
}));
vi.mock('../lib/db', () => ({ db: () => stubs.db }));
vi.mock('../lib/poll-lease', async (original) => ({
  ...(await original<typeof import('../lib/poll-lease')>()),
  admitLegacyPoll: async () => true,
  claimPoll: async () => 'owner',
  applyOwnedPoll: async (dbi: unknown, _row: unknown, _owner: unknown, work: (tx: unknown) => Promise<unknown>) => work(dbi),
}));
vi.mock('../lib/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  sleep: async () => undefined,
}));

import { pollOneChannel, resetChannelMetaCadence } from './poll';

const T0 = Date.parse('2026-10-02T00:00:00Z');
const H = 3_600_000;
const UC = 'UC' + 'b'.repeat(22);
const channel = { displayName: 'Talent', avatarUrl: null, bannerUrl: null, description: 'about' };
const snapshotResult = { liveCount: 0, scheduledCount: 0, imminentScheduledCount: 0, inserted: 0, updated: 0, transitions: 0, visibleChanges: 0 };
const youtube = (link = 'link-yt'): PollRow => ({ link_id: link, channel_id: 'channel', platform: 'youtube',
  platform_channel_id: UC, last_polled_at: null, poll_interval_seconds: 300 });

function nativeStore(results: Array<OwnedPollResult | 'unknown'>) {
  const attempts: PollAttempt[] = [];
  const store: PollStore = {
    quotaSnapshot: async () => { throw new Error('unused'); },
    select: async () => [],
    drain: async () => ({ nudged: 0, settled: 0 }),
    openTick: async () => { throw new Error('unused'); },
    claim: async () => 'owner',
    apply: async (_row, _owner, attempt) => {
      attempts.push(attempt);
      if (!('snap' in attempt)) return { outcome: attempt.outcome, snapshot: null };
      const next = results.length > 0 ? results.shift()! : { outcome: 'success' as const, snapshot: snapshotResult };
      if (next === 'unknown') throw new Error('Unknown snapshot outcome; reconcile the original command');
      return next;
    },
  };
  return { store, attempts };
}
const metaCalls = () => stubs.full.mock.calls.length;
const uploadCalls = () => stubs.uploads.mock.calls.length;
const at = (ms: number) => vi.setSystemTime(T0 + ms);
const hasChannel = (attempt: PollAttempt | undefined) => Boolean(attempt && 'snap' in attempt && attempt.snap.channel);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  delete process.env.CHANNEL_META_REFRESH_MS;
  delete process.env.POLL_LEASES_ENABLED;
  resetChannelMetaCadence();
  stubs.full.mockReset().mockResolvedValue({ channel, streams: [] });
  stubs.uploads.mockReset().mockResolvedValue({ streams: [] });
  stubs.twitch.mockReset().mockResolvedValue({ channel: { ...channel, handle: 'talent' }, streams: [] });
  stubs.apply.mockReset().mockResolvedValue(snapshotResult);
  const writes: unknown[] = [];
  stubs.db = {
    writes,
    update: () => ({ set: (values: unknown) => ({ where: async () => { writes.push(values); } }) }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(stubs.db),
  };
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.CHANNEL_META_REFRESH_MS;
  delete process.env.POLL_LEASES_ENABLED;
});

describe('native poll channel metadata cadence', () => {
  it('fetches metadata on the first poll of a link and omits it within six hours', async () => {
    const { store, attempts } = nativeStore([]);
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('success');
    expect([metaCalls(), uploadCalls()]).toEqual([1, 0]);
    expect(hasChannel(attempts[0])).toBe(true);

    at(5 * H);
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('success');
    expect([metaCalls(), uploadCalls()]).toEqual([1, 1]);
    expect(stubs.uploads.mock.calls[0]![0]).toBe(UC);
    expect(hasChannel(attempts[1])).toBe(false);

    // An apply without metadata does not renew the mark: six hours after the
    // last confirmed metadata apply, the next poll fetches it again.
    at(6 * H);
    await pollOneChannel(youtube(), undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([2, 1]);
    expect(hasChannel(attempts[2])).toBe(true);
  });

  it('a failed or unknown apply does not mark the link', async () => {
    const { store } = nativeStore([{ outcome: 'write_failed', snapshot: null }, 'unknown', null as unknown as OwnedPollResult]);
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('write_failed');
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('write_failed');
    // A lost ownership (null) is not a success either.
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('locked');
    expect([metaCalls(), uploadCalls()]).toEqual([3, 0]);
    await pollOneChannel(youtube(), undefined, store);
    await pollOneChannel(youtube(), undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([4, 1]);
  });

  it('a provider failure or quota deferral does not mark the link', async () => {
    const { PlatformError } = await import('@tsukimi/platform');
    stubs.full.mockRejectedValueOnce(new Error('provider unavailable'))
      .mockRejectedValueOnce(new PlatformError('quota', undefined, 'quota_exceeded'));
    const { store } = nativeStore([]);
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('adapter_failed');
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('quota_deferred');
    expect((await pollOneChannel(youtube(), undefined, store)).outcome).toBe('success');
    expect([metaCalls(), uploadCalls()]).toEqual([3, 0]);
    await pollOneChannel(youtube(), undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([3, 1]);
  });

  it('marks each link separately', async () => {
    const { store } = nativeStore([]);
    await pollOneChannel(youtube('a'), undefined, store);
    await pollOneChannel(youtube('b'), undefined, store);
    await pollOneChannel(youtube('a'), undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([2, 1]);
  });

  it('leaves Twitch on the full snapshot every poll', async () => {
    const { store, attempts } = nativeStore([]);
    const twitch: PollRow = { ...youtube('link-tw'), platform: 'twitch', platform_channel_id: '12345' };
    for (let i = 0; i < 3; i++) await pollOneChannel(twitch, undefined, store);
    expect(stubs.twitch).toHaveBeenCalledTimes(3);
    expect([metaCalls(), uploadCalls()]).toEqual([0, 0]);
    expect(attempts.every(hasChannel)).toBe(true);
  });

  it('keeps a link whose id is not a UC channel id on the full snapshot', async () => {
    const { store } = nativeStore([]);
    const legacy = { ...youtube('link-legacy'), platform_channel_id: 'legacy-channel' };
    for (let i = 0; i < 3; i++) await pollOneChannel(legacy, undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([3, 0]);
  });

  it('CHANNEL_META_REFRESH_MS=0 fetches metadata on every poll', async () => {
    process.env.CHANNEL_META_REFRESH_MS = '0';
    const { store, attempts } = nativeStore([]);
    for (let i = 0; i < 4; i++) { at(i * 60_000); await pollOneChannel(youtube(), undefined, store); }
    expect([metaCalls(), uploadCalls()]).toEqual([4, 0]);
    expect(attempts.every(hasChannel)).toBe(true);
  });

  it('honours a shorter refresh window', async () => {
    process.env.CHANNEL_META_REFRESH_MS = String(10 * 60_000);
    const { store } = nativeStore([]);
    await pollOneChannel(youtube(), undefined, store);
    at(9 * 60_000);
    await pollOneChannel(youtube(), undefined, store);
    at(10 * 60_000);
    await pollOneChannel(youtube(), undefined, store);
    expect([metaCalls(), uploadCalls()]).toEqual([2, 1]);
  });
});

describe('PostgreSQL poll channel metadata cadence', () => {
  for (const leases of ['0', '1']) {
    it(`marks only after a successful committed apply (POLL_LEASES_ENABLED=${leases})`, async () => {
      process.env.POLL_LEASES_ENABLED = leases;
      stubs.apply.mockRejectedValueOnce(new Error('poisoned snapshot'));
      expect((await pollOneChannel(youtube())).outcome).toBe('write_failed');
      expect((await pollOneChannel(youtube())).outcome).toBe('success');
      expect([metaCalls(), uploadCalls()]).toEqual([2, 0]);
      expect(stubs.apply.mock.calls[1]![1].channelMeta).toEqual(channel);
      await pollOneChannel(youtube());
      expect([metaCalls(), uploadCalls()]).toEqual([2, 1]);
      expect(stubs.apply.mock.calls[2]![1].channelMeta).toBeUndefined();
    });
  }
});
