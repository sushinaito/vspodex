import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

function setup() {
  const cache = { match: vi.fn().mockResolvedValue(undefined), put: vi.fn().mockResolvedValue(undefined) };
  const open = vi.fn().mockResolvedValue(cache);
  const fetch = vi.fn().mockResolvedValue(new Response('asset'));
  const addEventListener = vi.fn();
  const cacheFirst = runInNewContext(`${source}\ncacheFirst;`, {
    self: { location: { origin: 'https://example.test' }, addEventListener },
    caches: { open }, fetch, URL,
  }) as (request: Request, cacheName: string) => Promise<Response>;
  const request = new Request('https://example.test/_next/static/chunk.js');
  return { cache, open, fetch, cacheFirst, request, addEventListener };
}

describe('service worker optional cache', () => {
  it('serves a cache hit without fetching', async () => {
    const s = setup();
    const hit = new Response('cached');
    s.cache.match.mockResolvedValue(hit);
    expect(await s.cacheFirst(s.request, 'test')).toBe(hit);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it.each(['open', 'match'] as const)('still delivers the network asset when cache %s fails', async (operation) => {
    const s = setup();
    const method = operation === 'open' ? s.open : s.cache.match;
    method.mockRejectedValue(new Error('storage unavailable'));
    expect(await (await s.cacheFirst(s.request, 'test')).text()).toBe('asset');
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it('absorbs a cache write rejection without refetching', async () => {
    const s = setup();
    s.cache.put.mockRejectedValue(new Error('quota exceeded'));
    expect(await (await s.cacheFirst(s.request, 'test')).text()).toBe('asset');
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not wait for cache writes before delivering the asset', async () => {
    const s = setup();
    let resolve!: () => void;
    s.cache.put.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const response = await s.cacheFirst(s.request, 'test');
    expect(await response.text()).toBe('asset');
    resolve();
  });

  it('does not cache an unsuccessful network response', async () => {
    const s = setup();
    s.fetch.mockResolvedValue(new Response('missing', { status: 404 }));
    expect((await s.cacheFirst(s.request, 'test')).status).toBe(404);
    expect(s.cache.put).not.toHaveBeenCalled();
  });

  it('propagates a network failure without retrying', async () => {
    const s = setup();
    const error = new Error('offline');
    s.fetch.mockRejectedValue(error);
    await expect(s.cacheFirst(s.request, 'test')).rejects.toBe(error);
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['GET', 'https://example.test/'],
    ['GET', 'https://example.test/api/stream/youtube/video/snapshot'],
    ['GET', 'https://other.test/_next/static/chunk.js'],
    ['POST', 'https://example.test/_next/static/chunk.js'],
  ])('does not intercept %s %s', (method, url) => {
    const s = setup();
    const listener = s.addEventListener.mock.calls.find(([event]) => event === 'fetch')![1];
    const respondWith = vi.fn();
    listener({ request: new Request(url, { method }), respondWith });
    expect(respondWith).not.toHaveBeenCalled();
    expect(s.open).not.toHaveBeenCalled();
  });
});
