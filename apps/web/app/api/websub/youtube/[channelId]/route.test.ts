import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recordTopic: vi.fn(), getDb: vi.fn(), linkRows: vi.fn(), auditValues: vi.fn(), auditRows: vi.fn(),
  set: vi.fn(), updateWhere: vi.fn(), findChannel: vi.fn(), snapshot: vi.fn(),
  applySnapshot: vi.fn(), revalidateTag: vi.fn(),
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<object>(), getDb: mocks.getDb, recordVerifiedWebsubTopic: mocks.recordTopic,
  findChannelByPlatformId: mocks.findChannel, applyChannelSnapshot: mocks.applySnapshot,
}));
vi.mock('@tsukimi/platform', async (original) => ({
  ...await original<object>(), youtubeAdapter: { fetchChannelSnapshot: mocks.snapshot },
}));
vi.mock('next/cache', () => ({ revalidateTag: mocks.revalidateTag }));
vi.mock('@/lib/youtube/quota', () => ({ ensureYouTubeQuotaTracking: vi.fn() }));
import { GET, POST } from './route';

const now = new Date('2026-09-08T00:00:00Z');
const channelId = 'UCtestchannel';
const secret = 'test-only-websub-secret';
const endpoint = `https://example.test/api/websub/youtube/${channelId}`;
const context = { params: Promise.resolve({ channelId }) };
const atom = `<feed><entry><yt:videoId>abcdefghijk</yt:videoId><yt:channelId>${channelId}</yt:channelId><published>2026-09-08T00:00:00Z</published></entry></feed>`;
const signature = (body: string) => `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`;
const post = (body = atom, sig = signature(body)) => POST(new NextRequest(endpoint, {
  method: 'POST', body, headers: { 'x-hub-signature': sig },
}), context);
const topic = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
const token = createHmac('sha256', secret)
  .update(JSON.stringify(['websub-callback-v1', new URL(endpoint).origin, 'youtube', topic]))
  .digest('hex');
const get = (mode: string, tokens = [token]) => GET(new NextRequest(`${endpoint}?${new URLSearchParams([
  ...tokens.map(value => ['verify', value]),
  ...Object.entries({
  'hub.mode': mode, 'hub.challenge': 'keep-my-lease',
  'hub.topic': topic,
  'hub.lease_seconds': '60',
  }),
])}`), context);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('WEBSUB_SECRET', secret);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.linkRows.mockResolvedValue([{ id: 'link', subscribeAttemptedAt: now }]);
  mocks.auditRows.mockResolvedValue([{ id: 'event' }]);
  mocks.auditValues.mockReturnValue({ onConflictDoNothing: () => ({ returning: mocks.auditRows }) });
  mocks.set.mockReturnValue({ where: mocks.updateWhere });
  mocks.getDb.mockReturnValue({
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ update: () => ({ set: mocks.set }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.linkRows }) }) }),
    update: () => ({ set: mocks.set }),
    insert: () => ({ values: mocks.auditValues }),
  });
  mocks.findChannel.mockResolvedValue({ channelId: 'channel', linkId: 'link' });
  mocks.snapshot.mockResolvedValue({ channel: {}, streams: [] });
  mocks.applySnapshot.mockResolvedValue({ visibleChanges: 0, live: 0, scheduled: 0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('WebSub verification route', () => {
  it('declines unsolicited unsubscribe before touching the database', async () => {
    expect((await get('unsubscribe')).status).toBe(404);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('acknowledges a denial without a challenge or database work', async () => {
    const response = await GET(new NextRequest(`${endpoint}?hub.mode=denied`), context);
    expect(response.status).toBe(200);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it('echoes unknown modes without risking subscription deletion', async () => {
    const response = await get('unexpected');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('keep-my-lease');
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'lookup-failed', 'write-failed'])('still echoes a subscribe challenge when %s', async (failure) => {
    if (failure === 'unknown') mocks.linkRows.mockResolvedValue([]);
    if (failure === 'lookup-failed') mocks.linkRows.mockRejectedValue(new Error('offline'));
    if (failure === 'write-failed') mocks.updateWhere.mockRejectedValue(new Error('offline'));
    const response = await get('subscribe');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('keep-my-lease');
    if (failure !== 'write-failed') expect(mocks.set).not.toHaveBeenCalled();
  });

  it('records a solicited lease and returns the plain-text challenge', async () => {
    const response = await get('subscribe');
    expect(await response.text()).toBe('keep-my-lease');
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(mocks.recordTopic).toHaveBeenCalledWith(expect.anything(), 'youtube', channelId, `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
    expect(mocks.set).toHaveBeenCalledWith({
      websubExpiresAt: new Date(now.getTime() + 60_000),

    });
  });

  it.each([[], ['0'.repeat(64)], [token, token]].map(tokens => ({ tokens })))(
    'echoes without reading or writing a lease with $tokens', async ({ tokens }) => {
      const response = await get('subscribe', tokens);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('keep-my-lease');
      expect(mocks.getDb).not.toHaveBeenCalled();
      expect(mocks.recordTopic).not.toHaveBeenCalled();
    },
  );
});

describe('WebSub delivery route', () => {
  it.each([['', 400], ['sha1=bad', 403], [`sha1=${'0'.repeat(40)}`, 403]])('rejects invalid signature %s before ingest', async (sig, status) => {
    expect((await post(atom, String(sig))).status).toBe(status);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.revalidateTag).not.toHaveBeenCalled();
  });

  it('rejects a correctly signed payload for another channel before database work', async () => {
    expect((await post(atom.replace(channelId, 'UCsomebodyelse'))).status).toBe(400);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });

  it('fetches before the transaction and invalidates only after snapshot plus cadence commit', async () => {
    const database = mocks.getDb();
    const tx = { update: () => ({ set: mocks.set }) };
    let active = false;
    database.transaction = async (fn: (value: unknown) => Promise<unknown>) => {
      expect(mocks.snapshot).toHaveBeenCalledOnce();
      active = true;
      const result = await fn(tx);
      expect(mocks.updateWhere).toHaveBeenCalledOnce();
      expect(mocks.revalidateTag).not.toHaveBeenCalled();
      active = false;
      return result;
    };
    mocks.applySnapshot.mockImplementation(async received => {
      expect(active).toBe(true); expect(received).toBe(tx);
      return { liveCount: 0, scheduledCount: 0, imminentScheduledCount: 0, visibleChanges: 1 };
    });
    expect((await post()).status).toBe(204);
    // A push that ingested a snapshot is a successful refresh: it must advance
    // the success clock the stale banner reads, not only postpone the next poll.
    expect(mocks.set).toHaveBeenCalledWith({ lastPolledAt: now, lastSuccessfulPollAt: now, pollIntervalSeconds: 300 });
    expect(mocks.revalidateTag).toHaveBeenCalled();
  });

  it('does not claim a successful refresh when the snapshot cannot be applied', async () => {
    mocks.applySnapshot.mockRejectedValue(new Error('snapshot write failed'));
    expect((await post()).status).toBe(204);
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.revalidateTag).not.toHaveBeenCalled();
  });

  it('does not publish invalidation when cadence persistence fails', async () => {
    mocks.applySnapshot.mockResolvedValue({ liveCount: 1, visibleChanges: 1 });
    mocks.updateWhere.mockRejectedValue(new Error('cadence write failed'));
    expect((await post()).status).toBe(204);
    expect(mocks.revalidateTag).not.toHaveBeenCalled();
  });

  it('acknowledges a duplicate notification without repeating YouTube or invalidation work', async () => {
    mocks.auditRows.mockResolvedValue([]);
    expect((await post()).status).toBe(204);
    expect(mocks.auditValues).toHaveBeenCalledOnce();
    expect(mocks.findChannel).not.toHaveBeenCalled();
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.revalidateTag).not.toHaveBeenCalled();
  });

  it('does not fetch YouTube for an unmonitored channel', async () => {
    mocks.findChannel.mockResolvedValue(null);
    expect((await post()).status).toBe(204);
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });

  it.each([0, 1])('fetches once and invalidates only visible changes (%i)', async (visibleChanges) => {
    mocks.applySnapshot.mockResolvedValue({ visibleChanges, live: 0, scheduled: 0 });
    expect((await post()).status).toBe(204);
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    expect(mocks.snapshot).toHaveBeenCalledWith(channelId, { lastPolledAt: null });
    expect(mocks.applySnapshot).toHaveBeenCalledOnce();
    expect(mocks.set).toHaveBeenCalledOnce();
    if (visibleChanges) {
      expect(mocks.revalidateTag.mock.calls).toEqual([['streams', 'max'], ['list-all-channels', 'max']]);
    } else {
      expect(mocks.revalidateTag).not.toHaveBeenCalled();
    }
  });

  it('defers a failed upstream fetch to normal polling without a hub retry storm', async () => {
    mocks.snapshot.mockRejectedValue(new Error('upstream offline'));
    expect((await post()).status).toBe(204);
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    expect(mocks.applySnapshot).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.revalidateTag).not.toHaveBeenCalled();
  });
});
