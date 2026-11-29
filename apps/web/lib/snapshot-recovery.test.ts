import { afterEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
const io = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@tsukimi/db', async original => ({ ...await original<object>(), getDb: () => ({ execute: io.execute,
  transaction: async (run: (tx: { execute: typeof io.execute }) => Promise<unknown>) => run({ execute: io.execute }),
}) }));
import { currentQueryAbortSignal } from '@tsukimi/db';
import { GET } from '@/app/api/stream/[platform]/[videoId]/snapshot/route';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); io.execute.mockReset(); });
const request = (signal?: AbortSignal) => GET(new Request('http://localhost/api/stream/youtube/iIRAsNn6Vjc/snapshot', { signal }) as NextRequest,
  { params: Promise.resolve({ platform: 'youtube', videoId: 'iIRAsNn6Vjc' }) });

it('preserves a good snapshot when a slow required read leaves less than 2.5 seconds for optional work', async () => {
  vi.useFakeTimers();
  vi.stubEnv('YOUTUBE_API_KEYS', 'fixture-only-abcdef');
  vi.stubGlobal('fetch', vi.fn());
  io.execute.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve([
    { source: 'external', status: 'live', title: 'Slow good snapshot', concurrentViewers: null,
      actualStartAt: null, actualEndAt: null, scheduledStartAt: null, updatedAt: new Date() },
  ]), 6500))).mockImplementationOnce(() => new Promise(() => {}));
  const response = request();
  await vi.advanceTimersByTimeAsync(7900);
  const result = await response;
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ title: 'Slow good snapshot' });
  expect(io.execute).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('serves the existing snapshot within 2.5 seconds when the optional claim stalls and prevents a late provider call', async () => {
  vi.useFakeTimers();
  vi.stubEnv('YOUTUBE_API_KEYS', 'fixture-only-abcdef');
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  let release!: (value: unknown[]) => void;
  let owner!: AbortSignal;
  const row = { source: 'external', status: 'live', title: 'Existing good snapshot', concurrentViewers: null, thumbnailUrl: null,
    actualStartAt: null, actualEndAt: null, scheduledStartAt: null, updatedAt: new Date('2026-09-15T12:00:00Z') };
  io.execute.mockResolvedValueOnce([row]).mockImplementationOnce(() => {
    owner = currentQueryAbortSignal()!;
    return new Promise<unknown[]>(resolve => { release = resolve; });
  });
  const response = request();
  await vi.advanceTimersByTimeAsync(2500);
  const result = await response;
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ status: 'live', title: 'Existing good snapshot' });
  expect(owner.aborted).toBe(true);
  release([{ id: 'fixture', platform_video_id: 'iIRAsNn6Vjc', checked_at: '2026-09-15T12:00:00Z' }]);
  await vi.advanceTimersByTimeAsync(20000);
  expect(io.execute).toHaveBeenCalledTimes(2);
  expect(fetcher).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['timeout', 'disconnect'])('cancels a required read on %s and returns an uncacheable 503', async (cause) => {
  vi.useFakeTimers();
  let owner!: AbortSignal;
  io.execute.mockImplementation(() => { owner = currentQueryAbortSignal()!; return new Promise(() => {}); });
  const controller = new AbortController();
  const response = request(controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  if (cause === 'disconnect') controller.abort();
  else await vi.advanceTimersByTimeAsync(8000);
  const result = await response;
  expect(result.status).toBe(503);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(owner.aborted).toBe(true);
  expect(io.execute).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
