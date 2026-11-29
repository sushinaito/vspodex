/**
 * Live-host external refresh sweep: cooldown, cap, and the `refreshEnded`
 * hand-off to the fetch. The DB is stubbed here; the companion SQL suite
 * exercises candidate selection in an offline PostgreSQL runtime.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbStub, fetchStub, budgetStub } = vi.hoisted(() => ({
  dbStub: { execute: vi.fn() },
  budgetStub: vi.fn(),
  fetchStub: { fetchAndUpsertExternalStream: vi.fn() },
}));

vi.mock('./external-stream-fetch', () => fetchStub);
vi.mock('./youtube-live-refresh-budget', () => ({ admitYoutubeLiveRefresh: budgetStub }));
vi.mock('./log', () => ({
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
}));

import {
  MAX_PER_PASS,
  REFRESH_COOLDOWN_MS,
  pickDueCandidates,
  refreshExternalStreamsForLiveHosts,
  resetExternalRefreshCooldowns,
} from './refresh-external-streams';

const dbi = dbStub as never;
const T0 = 1_760_000_000_000;

function cand(n: number) {
  return { externalStreamerId: `ext-${n}`, hostStreamId: `host-${n}` };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetExternalRefreshCooldowns();
  budgetStub.mockResolvedValue(true);
  fetchStub.fetchAndUpsertExternalStream.mockResolvedValue({ status: 'created' });
});

describe('pickDueCandidates', () => {
  it('keeps never-attempted and cooled-down talents, drops recent ones', () => {
    const attempts = new Map([
      ['ext-1', T0 - REFRESH_COOLDOWN_MS + 1], // 1ms short of cooldown
      ['ext-2', T0 - REFRESH_COOLDOWN_MS], // exactly at cooldown → due
    ]);
    const out = pickDueCandidates([cand(1), cand(2), cand(3)], attempts, T0);
    expect(out.map((c) => c.externalStreamerId)).toEqual(['ext-2', 'ext-3']);
  });

  it('dedupes by talent and honours the per-pass cap in input order', () => {
    const many = Array.from({ length: MAX_PER_PASS + 5 }, (_, i) => cand(i));
    const out = pickDueCandidates([cand(0), ...many], new Map(), T0);
    expect(out).toHaveLength(MAX_PER_PASS);
    expect(out[0]?.externalStreamerId).toBe('ext-0');
    expect(new Set(out.map((c) => c.externalStreamerId)).size).toBe(MAX_PER_PASS);
  });
});

describe('refreshExternalStreamsForLiveHosts', () => {
  it('re-resolves every stale talent with refreshEnded and reports counts', async () => {
    dbStub.execute.mockResolvedValueOnce([cand(1), cand(2)]);
    fetchStub.fetchAndUpsertExternalStream
      .mockResolvedValueOnce({ status: 'created', platformVideoId: 'v1' })
      .mockResolvedValueOnce({ status: 'skipped_no_recent_stream' });

    const out = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 });

    expect(out).toEqual({ candidates: 2, attempted: 2, refreshed: 1, skippedQuota: 0 });
    expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledWith(
      'ext-1',
      'host-1',
      expect.objectContaining({ refreshEnded: true }),
    );
    expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledWith(
      'ext-2',
      'host-2',
      expect.objectContaining({ refreshEnded: true }),
    );
  });

  it('does not re-attempt a talent inside the 20-minute cooldown, then does', async () => {
    dbStub.execute.mockResolvedValue([cand(1)]);

    await refreshExternalStreamsForLiveHosts(dbi, { now: T0 });
    const second = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 + REFRESH_COOLDOWN_MS - 1 });
    expect(second).toMatchObject({ candidates: 1, attempted: 0 });
    expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledTimes(1);

    const third = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 + REFRESH_COOLDOWN_MS });
    expect(third).toMatchObject({ attempted: 1 });
    expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledTimes(2);
  });

  it('starts the cooldown even when the quota gate turned the fetch away', async () => {
    // A throttled evening must not turn into a 3-minute retry loop.
    dbStub.execute.mockResolvedValue([cand(1)]);
    fetchStub.fetchAndUpsertExternalStream.mockResolvedValue({
      status: 'skipped_quota',
      quotaMode: 'live-only',
    });

    const first = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 });
    expect(first).toMatchObject({ attempted: 1, refreshed: 0, skippedQuota: 1 });
    const second = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 + 60_000 });
    expect(second.attempted).toBe(0);
  });

  it('survives a throwing fetch and moves on to the next talent', async () => {
    dbStub.execute.mockResolvedValueOnce([cand(1), cand(2)]);
    fetchStub.fetchAndUpsertExternalStream
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ status: 'updated' });

    const out = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 });
    expect(out).toMatchObject({ attempted: 2, refreshed: 1 });
  });

  it('returns zeros without touching the fetch when nothing is stale', async () => {
    dbStub.execute.mockResolvedValueOnce([]);
    const out = await refreshExternalStreamsForLiveHosts(dbi, { now: T0 });
    expect(out).toEqual({ candidates: 0, attempted: 0, refreshed: 0, skippedQuota: 0 });
    expect(fetchStub.fetchAndUpsertExternalStream).not.toHaveBeenCalled();
  });
});

it('budgets only new YouTube live scans and keeps denied attempts on cooldown', async () => {
  const live = { ...cand(1), refreshYoutubeLive: true };
  dbStub.execute.mockResolvedValue([live, cand(2)]);
  budgetStub.mockResolvedValue(false);
  expect(await refreshExternalStreamsForLiveHosts(dbi, { now: T0 }))
    .toMatchObject({ attempted: 2, refreshed: 1, skippedQuota: 1 });
  expect(budgetStub).toHaveBeenCalledTimes(1);
  expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledTimes(1);
  expect(fetchStub.fetchAndUpsertExternalStream.mock.calls[0]?.[0]).toBe('ext-2');
  await refreshExternalStreamsForLiveHosts(dbi, { now: T0 + 1 });
  expect(budgetStub).toHaveBeenCalledTimes(1);
  budgetStub.mockResolvedValue(true);
  await refreshExternalStreamsForLiveHosts(dbi, { now: T0 + REFRESH_COOLDOWN_MS });
  expect(fetchStub.fetchAndUpsertExternalStream).toHaveBeenCalledWith('ext-1', 'host-1', expect.any(Object));
});
