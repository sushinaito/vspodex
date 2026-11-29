import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const reads = vi.hoisted(() => ({ suggestions: vi.fn(), channels: vi.fn(), consume: vi.fn() }));
vi.mock('@/lib/search/queries', () => ({ searchStreamSuggestions: reads.suggestions, searchChannels: reads.channels }));
vi.mock('@/lib/security/rate-limit', () => ({ clientIp: () => '192.0.2.1', consume: reads.consume }));
import { GET as suggest } from './route';
import { GET as palette } from '../command-palette/search/route';
import { SearchBusyError } from '@/lib/search/budget-error';

type Route = (request: NextRequest) => Promise<Response>;
const call = (route: Route, path: string, q: string) =>
  route(new NextRequest(`https://www.vspodex.app${path}?q=${encodeURIComponent(q)}`));
const routes: [string, Route, (error: string) => object][] = [
  ['/api/search', suggest, (error) => ({ streams: [], error })],
  ['/api/command-palette/search', palette, (error) => ({ channels: [], streams: [], error })],
];

beforeEach(() => {
  vi.clearAllMocks();
  reads.consume.mockReturnValue({ allowed: true, retryAfterSeconds: 1 });
  reads.suggestions.mockResolvedValue([]);
  reads.channels.mockResolvedValue([]);
});

describe.each(routes)('%s input and busy handling', (path, route, shape) => {
  it('rejects a query longer than 64 code points before any read', async () => {
    for (const q of ['a'.repeat(65), '😀'.repeat(65)]) {
      const response = await call(route, path, q);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(shape('query_too_long'));
    }
    for (const q of ['a'.repeat(64), '😀'.repeat(64), ` ${'a'.repeat(64)} `]) expect((await call(route, path, q)).status).toBe(200);
    expect(reads.suggestions).toHaveBeenCalledTimes(3);
  });

  it('rejects NUL before any read', async () => {
    reads.suggestions.mockClear();
    const response = await call(route, path, 'a\u0000b');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(shape('invalid_query'));
    expect(reads.suggestions).not.toHaveBeenCalled();
  });

  it('answers a refused search with an uncacheable 503', async () => {
    reads.suggestions.mockRejectedValue(new SearchBusyError(45));
    const response = await call(route, path, 'apex');
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('45');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(shape('busy'));
  });

  it('still fails loudly on any other error', async () => {
    reads.suggestions.mockRejectedValue(new Error('database down'));
    await expect(call(route, path, 'apex')).rejects.toThrow('database down');
  });
});
