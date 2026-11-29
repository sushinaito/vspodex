import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/subtitles/catalog', () => ({ getSubtitleQueue: vi.fn() }));
import { getSubtitleQueue } from '@/lib/subtitles/catalog';
import { GET } from './route';
describe('public subtitle queue', () => {
  it('shares active metadata for 60 seconds without stale revalidation', async () => {
    vi.mocked(getSubtitleQueue).mockResolvedValue({ items: [{ platform: 'youtube', videoId: 'job-1', title: 'Working stream', slug: 'member', channelName: 'Member', thumbnailUrl: null, accent: null, stage: 'translating', pct: 15, updatedAt: '2026-09-14T00:00:00Z' }], total: 1, asOf: '2026-09-14T00:00:00Z' });
    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toMatchObject({ total: 1 });
  });
  it('shares empty queues for the five-minute idle cadence', async () => {
    vi.mocked(getSubtitleQueue).mockResolvedValue({ items: [], total: 0, asOf: '2026-09-14T00:00:00Z' });
    const response = await GET();
    expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
  });
  it('keeps the idle cadence while only solo streams wait for capacity', async () => {
    const waiting = { platform: 'youtube' as const, videoId: 'job-2', title: 'Solo stream', slug: 'member', channelName: 'Member', thumbnailUrl: null, accent: null, stage: 'waiting', pct: null, updatedAt: '2026-09-14T00:00:00Z' };
    vi.mocked(getSubtitleQueue).mockResolvedValue({ items: [waiting], total: 1, asOf: '2026-09-14T00:00:00Z' });
    expect((await GET()).headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    vi.mocked(getSubtitleQueue).mockResolvedValue({ items: [{ ...waiting, videoId: 'job-1', stage: 'queued' }, waiting], total: 2, asOf: '2026-09-14T00:00:00Z' });
    expect((await GET()).headers.get('cache-control')).toBe('public, max-age=0, s-maxage=60');
  });
  it('does not cache a database failure as an empty queue', async () => {
    vi.mocked(getSubtitleQueue).mockRejectedValue(new Error('unavailable'));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).not.toHaveProperty('items');
  });
  it('returns a retryable response within six seconds when the read stalls', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getSubtitleQueue).mockReturnValue(new Promise(() => {}));
      const pending = GET();
      await vi.advanceTimersByTimeAsync(6000);
      const response = await pending;
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
    } finally { vi.useRealTimers(); }
  });
});
