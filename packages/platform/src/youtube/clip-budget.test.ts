import { describe, expect, it, vi } from 'vitest';
import { YouTubeAdapter } from './adapter';

describe('request-scoped optional YouTube admission', () => {
  it.each(['uploads', 'videos', 'profiles'])('gates %s before HTTP', async (kind) => {
    const fetch = vi.fn();
    const adapter = new YouTubeAdapter({ apiKeys: ['test'], fetch });
    const beforeRequest = vi.fn(async () => {
      throw new Error('deferred');
    });
    const call =
      kind === 'uploads'
        ? adapter.fetchUploads('playlist', { beforeRequest })
        : kind === 'videos'
          ? adapter.fetchVideosByIds(['video'], { beforeRequest })
          : adapter.fetchChannelProfiles(['channel'], { beforeRequest });
    await expect(call).rejects.toThrow('deferred');
    expect(fetch).not.toHaveBeenCalled();
    expect(beforeRequest).toHaveBeenCalledWith(1);
  });
  it('checks every video/profile chunk and stops before the second request', async () => {
    for (const kind of ['videos', 'profiles']) {
      const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [] })));
      const adapter = new YouTubeAdapter({ apiKeys: ['test'], fetch });
      const beforeRequest = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('deferred'));
      const ids = Array.from({ length: 51 }, (_, i) => `id${i}`);
      await expect(
        kind === 'videos'
          ? adapter.fetchVideosByIds(ids, { beforeRequest })
          : adapter.fetchChannelProfiles(ids, { beforeRequest }),
      ).rejects.toThrow('deferred');
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
  it('checks each uploads page even when an invalid page yields no video IDs', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ items: [{}], nextPageToken: 'next' })),
    );
    const adapter = new YouTubeAdapter({ apiKeys: ['test'], fetch });
    const beforeRequest = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('deferred'));
    await expect(
      adapter.fetchUploads('playlist', { maxVideos: 50, beforeRequest }),
    ).rejects.toThrow('deferred');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('prices every discovery search page at 100 units and admits no request when denied', async () => {
    const fetch = vi.fn();
    const adapter = new YouTubeAdapter({ apiKeys: ['test'], fetch });
    const beforeRequest = vi.fn(async () => {
      throw new Error('deferred');
    });
    await expect(adapter.searchVideos('clip', { beforeRequest })).rejects.toThrow('deferred');
    expect(fetch).not.toHaveBeenCalled();
    expect(beforeRequest).toHaveBeenCalledWith(100);
  });
});
