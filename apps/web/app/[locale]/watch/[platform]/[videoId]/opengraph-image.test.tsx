import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@/lib/og/queries', () => ({ getStreamPreviewThumbnail: vi.fn() }));
import { getStreamPreviewThumbnail } from '@/lib/og/queries';
import OgImage from './opengraph-image';
import TwitterImage from './twitter-image';

const nativeFetch = globalThis.fetch;

it('keeps Twitter and Open Graph identical for the shared Cloudflare image cache', () => {
  expect(TwitterImage).toBe(OgImage);
});

it.each([['Open Graph', OgImage], ['Twitter', TwitterImage]] as const)('%s consumes a clip thumbnail and completes its PNG with bounded fetches', async (_, render) => {
  const asset = readFileSync(join(process.cwd(), 'public/brand/vspodex-mark-192.png'));
  vi.mocked(getStreamPreviewThumbnail).mockResolvedValue('https://i.ytimg.com/vi/fixture-clip/hqdefault.jpg');
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith('data:')) return nativeFetch(input, init);
    expect(String(input)).toBe('https://i.ytimg.com/vi/fixture-clip/maxresdefault.jpg');
    return new Response(init?.method === 'HEAD' ? null : asset, { status: 200, headers: { 'content-type': 'image/png' } });
  });
  vi.stubGlobal('fetch', fetcher);
  const response = await render({ params: Promise.resolve({ platform: 'youtube', videoId: 'fixture-clip' }) });
  const png = Buffer.from(await response.arrayBuffer());
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(png.subarray(-8, -4).toString()).toBe('IEND');
  expect(png.byteLength).toBeLessThan(500_000); // measured fixture; photos differ
  const remote = fetcher.mock.calls.filter(([url]) => !String(url).startsWith('data:'));
  // Satori may reuse its process image cache on the second image route.
  expect(remote.filter(([, init]) => init?.method === 'HEAD')).toHaveLength(1);
  expect(remote.filter(([, init]) => init?.method !== 'HEAD').length).toBeLessThanOrEqual(1);
  console.info(`clip preview fixture: ${png.byteLength} PNG bytes; ${remote.length} thumbnail requests`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  ['Open Graph', OgImage],
  ['Twitter', TwitterImage],
] as const)('%s streams a complete branded PNG without fetching stale Twitch assets', async (_, render) => {
  vi.mocked(getStreamPreviewThumbnail).mockResolvedValue(
    'https://static-cdn.jtvnw.net/cf_vods/archive/thumb/thumb0-1280x720.jpg',
  );
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    // The renderer also loads its bundled WASM through a data URL.
    if (String(input).startsWith('data:')) return nativeFetch(input);
    throw new Error(`Unexpected image fetch: ${String(input)}`);
  });
  vi.stubGlobal('fetch', fetchImpl);

  const response = await render({ params: Promise.resolve({ platform: 'twitch', videoId: 'archive' }) });
  // ImageResponse renders lazily; checking only the response status misses
  // failures while fetching/decoding assets and streaming the PNG body.
  const png = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('image/png');
  expect(response.headers.get('cache-control')).toBe(
    'public, max-age=0, s-maxage=600, stale-while-revalidate=86400',
  );
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(png.readUInt32BE(16)).toBe(1200);
  expect(png.readUInt32BE(20)).toBe(675);
  expect(png.subarray(-8, -4).toString()).toBe('IEND');
  expect(png.byteLength).toBeLessThan(100_000);
  expect(getStreamPreviewThumbnail).toHaveBeenCalledOnce();
  expect(getStreamPreviewThumbnail).toHaveBeenCalledWith('twitch', 'archive');
  expect(fetchImpl.mock.calls.every(([url]) =>
    String(url).startsWith('data:'),
  )).toBe(true);
});
