import { beforeEach, describe, expect, it, vi } from 'vitest';
const stubs = vi.hoisted(() => ({ fetch: vi.fn(), apply: vi.fn() }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<typeof import('@tsukimi/platform')>()),
  youtubeAdapter: { fetchChannelSnapshot: stubs.fetch },
  twitchAdapter: { fetchChannelSnapshot: stubs.fetch },
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...(await original<typeof import('@tsukimi/db')>()),
  applyChannelSnapshot: stubs.apply,
}));
vi.mock('../lib/log', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { PlatformError } from '@tsukimi/platform';
import { QueryDeadlineError } from '@tsukimi/db';
import { createYouTubeAdmission, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { PollAttempt } from '../lib/poll-store';
import { pollOneChannel, pollOneChannelInner } from './poll';

const row = {
  link_id: 'link',
  channel_id: 'channel',
  platform: 'youtube' as const,
  platform_channel_id: 'youtube-channel',
  last_polled_at: null,
  poll_interval_seconds: 300,
};
let writes: Array<Record<string, unknown>> = [];
const db = {
  update: () => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => {
        writes.push(values);
      },
    }),
  }),
  transaction: async (fn: (tx: unknown) => unknown) => fn(db),
};
beforeEach(() => {
  writes = [];
  stubs.fetch.mockReset();
  stubs.apply.mockReset();
  stubs.fetch.mockResolvedValue({ channel: {}, streams: [] });
  stubs.apply.mockResolvedValue({
    liveCount: 0,
    scheduledCount: 0,
    imminentScheduledCount: 0,
    inserted: 0,
    updated: 0,
    transitions: 0,
    visibleChanges: 0,
  });
});
describe('poll data outcomes and scheduling', () => {
  it('a successfully applied empty snapshot advances attempted and successful timestamps', async () => {
    expect((await pollOneChannelInner(db as never, row)).outcome).toBe('success');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.lastPolledAt).toBeInstanceOf(Date);
    expect(writes[0]!.lastSuccessfulPollAt).toBeInstanceOf(Date);
  });
  it.each(['adapter', 'write', 'quota'])(
    'keeps scheduling cadence without falsifying success after %s failure',
    async (kind) => {
      if (kind === 'write') stubs.apply.mockRejectedValue(new Error('poison snapshot'));
      else
        stubs.fetch.mockRejectedValue(
          kind === 'quota'
            ? new PlatformError('quota', null, 'quota_exceeded')
            : new Error('provider down'),
        );
      const result = await pollOneChannelInner(db as never, row);
      expect(result.outcome).toBe(
        kind === 'quota' ? 'quota_deferred' : kind === 'write' ? 'write_failed' : 'adapter_failed',
      );
      expect(writes).toHaveLength(1);
      expect(writes[0]!.lastPolledAt).toBeInstanceOf(Date);
      expect(writes[0]).not.toHaveProperty('lastSuccessfulPollAt');
    },
  );
});

// Failure mode (2026-09-30): the quota-admission database deadline expires
// before the provider request is sent. Stamping the attempt made the link wait
// a whole interval, and two such failures in a row raised the stale banner.
// Expected: one retry on the next tick, then the ordinary cadence.
describe('transient admission deadline during fetch', () => {
  const deadline = () => new QueryDeadlineError(1000);
  const link = (id: string) => ({ ...row, link_id: id });

  it('leaves the link due after the first failure and resumes the cadence after the second', async () => {
    stubs.fetch.mockRejectedValue(deadline());
    expect((await pollOneChannelInner(db as never, link('streak'))).outcome).toBe('adapter_failed');
    expect(writes).toHaveLength(0);
    expect((await pollOneChannelInner(db as never, link('streak'))).outcome).toBe('adapter_failed');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.lastPolledAt).toBeInstanceOf(Date);
    expect(writes[0]).not.toHaveProperty('lastSuccessfulPollAt');
  });

  it('recognises the deadline through a wrapped cause', async () => {
    stubs.fetch.mockRejectedValue(new Error('snapshot failed', { cause: deadline() }));
    expect((await pollOneChannelInner(db as never, link('wrapped'))).outcome).toBe('adapter_failed');
    expect(writes).toHaveLength(0);
  });

  it('a successful retry stamps success and restores the allowance', async () => {
    stubs.fetch.mockRejectedValueOnce(deadline());
    await pollOneChannelInner(db as never, link('recovers'));
    expect(writes).toHaveLength(0);
    expect((await pollOneChannelInner(db as never, link('recovers'))).outcome).toBe('success');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.lastSuccessfulPollAt).toBeInstanceOf(Date);
    stubs.fetch.mockRejectedValueOnce(deadline());
    await pollOneChannelInner(db as never, link('recovers'));
    expect(writes).toHaveLength(1);
  });

  it('does not retry early into an exhausted quota', async () => {
    stubs.fetch.mockRejectedValueOnce(deadline());
    await pollOneChannelInner(db as never, link('quota'));
    stubs.fetch.mockRejectedValueOnce(new PlatformError('quota', null, 'quota_exceeded'));
    expect((await pollOneChannelInner(db as never, link('quota'))).outcome).toBe('quota_deferred');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.lastPolledAt).toBeInstanceOf(Date);
  });

  it('gives each link its own allowance', async () => {
    stubs.fetch.mockRejectedValue(deadline());
    await pollOneChannelInner(db as never, link('first'));
    await pollOneChannelInner(db as never, link('second'));
    expect(writes).toHaveLength(0);
  });
});

// Failure mode (2026-10-08): after the D1 cutover the native poll store
// received every admission deadline as an ordinary adapter failure, so no link
// was ever left due. Expected: the error the real D1 admission raises reaches
// the store as an early retry, then the ordinary cadence, alternating while the
// deadlines continue. A deadline in the store's own claim or apply is a write
// failure, never an early retry.
describe('native D1 admission deadline through the poll store', () => {
  const silentBinding = {
    prepare: () => ({ bind: () => ({}) }),
    batch: () => new Promise<never>(() => {}),
  };
  const d1Deadline = async () => {
    vi.useFakeTimers();
    try {
      const pending = createYouTubeAdmission(silentBinding as never, 60_000)({ bucket: 'ordinary', keySuffix: 'abcdef', attempts: 1 })
        .then(() => { throw new Error('expected a rejection'); }, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  };
  const store = (attempts: PollAttempt[]) => ({
    claim: async () => '00000000-0000-4000-8000-000000000000',
    apply: async (_row: unknown, _owner: string, attempt: PollAttempt) => {
      attempts.push(attempt);
      return 'snap' in attempt ? null : { outcome: attempt.outcome, snapshot: null };
    },
  });

  // A PollStore-interface test: native persistence of retry_early (cadence kept,
  // lease released) is covered by scripts/d1-migration/poll-lease.test.mjs.
  it('alternates an early retry with the ordinary cadence while deadlines continue', async () => {
    stubs.fetch.mockRejectedValue(await d1Deadline());
    const attempts: PollAttempt[] = [];
    const link = { ...row, link_id: 'native-streak' };
    for (let i = 0; i < 4; i += 1) {
      expect((await pollOneChannel(link, undefined, store(attempts) as never)).outcome).toBe('adapter_failed');
    }
    expect(attempts.map((attempt) => 'retryEarly' in attempt && attempt.retryEarly)).toEqual([true, false, true, false]);
  });

  it('keeps a claim or apply deadline as write_failed, with no early-retry command', async () => {
    const deadline = await withD1YouTubeCommit(0, async () => 'late').then(() => { throw new Error('expected a rejection'); }, (err: unknown) => err);
    const applied: PollAttempt[] = [];
    const claimFails = { claim: async () => { throw deadline; }, apply: async () => null };
    expect((await pollOneChannel({ ...row, link_id: 'claim-deadline' }, undefined, claimFails as never)).outcome).toBe('write_failed');
    expect(stubs.fetch).not.toHaveBeenCalled();
    const applyFails = { ...store(applied), apply: async (_row: unknown, _owner: string, attempt: PollAttempt) => { applied.push(attempt); throw deadline; } };
    expect((await pollOneChannel({ ...row, link_id: 'apply-deadline' }, undefined, applyFails as never)).outcome).toBe('write_failed');
    expect(applied).toEqual([{ snap: { channel: {}, streams: [] } }]);
  });
});

it.each(['55P03','40P01','40001','57014'])('transient SQL error %s retains eligibility even through a wrapped cause',async code=>{
 const error=new Error('query failure',{cause:Object.assign(new Error('transient'),{code})});
 stubs.apply.mockRejectedValue(error);
 await expect(pollOneChannelInner(db as never,row)).rejects.toBe(error);expect(writes).toHaveLength(0);
});
