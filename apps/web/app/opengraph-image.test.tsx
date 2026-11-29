import { afterEach, expect, it, vi } from 'vitest';
import Image from './opengraph-image';

const nativeFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

it('renders a complete, bounded social banner without external asset requests', async () => {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    if (String(input).startsWith('data:')) return nativeFetch(input);
    throw new Error(`Unexpected social-image fetch: ${String(input)}`);
  });
  vi.stubGlobal('fetch', fetchImpl);
  const response = await Image();
  const png = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(png.readUInt32BE(16)).toBe(1200);
  expect(png.readUInt32BE(20)).toBe(630);
  expect(png.subarray(-8, -4).toString()).toBe('IEND');
  expect(png.byteLength).toBeLessThan(160_000);
  expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith('data:'))).toBe(true);
});
