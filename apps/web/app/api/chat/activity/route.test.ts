import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const queries = vi.hoisted(() => ({
  listPublicChatActivity: vi.fn(),
  getPublicChatActivityLog: vi.fn(),
}));

vi.mock('@/lib/chat/public-activity-queries', () => queries);

import { GET } from './route';

const channels = [
  {
    channelId: 'channel-1',
    slug: 'first',
    displayName: 'First',
    avatarUrl: null,
    messageCount: 8,
    streamCount: 2,
  },
  {
    channelId: 'channel-2',
    slug: 'second',
    displayName: 'Second',
    avatarUrl: null,
    messageCount: 1,
    streamCount: 1,
  },
];

describe('GET /api/chat/activity', () => {
  beforeEach(() => {
    queries.listPublicChatActivity.mockReset();
    queries.getPublicChatActivityLog.mockReset();
  });

  it('returns the rail and requested initial pane in one cacheable response', async () => {
    const log = { channelId: 'channel-2', sessions: [], truncated: false };
    queries.listPublicChatActivity.mockResolvedValueOnce(channels);
    queries.getPublicChatActivityLog.mockResolvedValueOnce(log);

    const response = await GET(request('?initial=second'));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('s-maxage=900');
    await expect(response.json()).resolves.toEqual({ channels, initialLog: log });
    expect(queries.getPublicChatActivityLog).toHaveBeenCalledWith('second', 'others');
  });

  it('uses log-only mode for later member switches', async () => {
    const log = { channelId: 'channel-1', sessions: [], truncated: false };
    queries.getPublicChatActivityLog.mockResolvedValueOnce(log);

    const response = await GET(request('?slug=first'));

    await expect(response.json()).resolves.toEqual({ log });
    expect(queries.listPublicChatActivity).not.toHaveBeenCalled();
    expect(queries.getPublicChatActivityLog).toHaveBeenCalledWith('first', 'others');
  });

  it('rejects oversized slugs before querying Postgres', async () => {
    const response = await GET(request(`?slug=${'x'.repeat(129)}`));

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(queries.listPublicChatActivity).not.toHaveBeenCalled();
    expect(queries.getPublicChatActivityLog).not.toHaveBeenCalled();
  });

  it('redirects an unknown initial slug to the canonical rail instead of caching a twin', async () => {
    queries.listPublicChatActivity.mockResolvedValueOnce(channels);

    const response = await GET(request('?initial=nobody-by-this-name'));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://tsubaki.example/api/chat/activity');
    // Cached like a 404, so repeat hits on the same bogus key stay at the CDN.
    expect(response.headers.get('cache-control')).toContain('s-maxage=3600');
    expect(queries.getPublicChatActivityLog).not.toHaveBeenCalled();
  });

  it('rate-limits a burst from one client before it reaches Postgres', async () => {
    queries.listPublicChatActivity.mockResolvedValue(channels);
    queries.getPublicChatActivityLog.mockResolvedValue({
      channelId: 'channel-1',
      sessions: [],
      truncated: false,
    });
    // Own bucket, so the file's other requests (the shared `unknown` IP) are
    // not counted against this one.
    const ip = { 'x-real-ip': '203.0.113.9' };

    let last: Response | null = null;
    for (let i = 0; i < 31; i += 1) {
      last = await GET(request(`?slug=first&burst=${i}`, ip));
    }

    expect(last?.status).toBe(429);
    expect(last?.headers.get('cache-control')).toBe('no-store');
    expect(last?.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(queries.getPublicChatActivityLog).toHaveBeenCalledTimes(30);
  });

  it('passes the own-channel scope through the same cacheable route', async () => {
    const log = { channelId: 'channel-1', sessions: [], truncated: false };
    queries.listPublicChatActivity.mockResolvedValueOnce(channels);
    queries.getPublicChatActivityLog.mockResolvedValueOnce(log);

    const response = await GET(request('?scope=own'));

    expect(response.status).toBe(200);
    expect(queries.listPublicChatActivity).toHaveBeenCalledWith('own');
    expect(queries.getPublicChatActivityLog).toHaveBeenCalledWith('first', 'own');
    await expect(response.json()).resolves.toEqual({ channels, initialLog: log });
  });

  it('rejects an unknown scope before querying Postgres', async () => {
    const response = await GET(request('?scope=all'));

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(queries.listPublicChatActivity).not.toHaveBeenCalled();
    expect(queries.getPublicChatActivityLog).not.toHaveBeenCalled();
  });

  it('keeps an unknown initial slug redirect on the own-channel cache key', async () => {
    queries.listPublicChatActivity.mockResolvedValueOnce(channels);

    const response = await GET(request('?initial=nobody-by-this-name&scope=own'));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      'https://tsubaki.example/api/chat/activity?scope=own',
    );
    expect(queries.getPublicChatActivityLog).not.toHaveBeenCalled();
  });
});

function request(search = '', headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`https://tsubaki.example/api/chat/activity${search}`, { headers });
}
