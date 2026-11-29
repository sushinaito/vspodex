import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ execute: vi.fn(), transaction: vi.fn(), consume: vi.fn() }));
vi.mock('@tsukimi/db', async original => ({ ...await original<object>(),
  getDb: () => ({ execute: state.execute, transaction: state.transaction }) }));
vi.mock('@/lib/security/rate-limit', () => ({ clientIp: () => 'test', consume: state.consume }));
const ctx = { params: Promise.resolve({ videoId: 'abcdefghijk' }) };
beforeEach(() => {
  vi.resetModules(); state.execute.mockReset().mockImplementation(async()=>[{ claim: { state: 'ok', permit: {legacy:false,bucket:'ordinary',keySuffix:'abcdef',attempts:1,serverNowMs:Date.now(),expiresAtMs:Date.now()+5000,day:'2026-09-22',chargedDays:['2026-09-22']} } }]);
  state.transaction.mockReset().mockImplementation(async run => run({ execute: state.execute }));
  state.consume.mockReset().mockReturnValue({ allowed: true });
  vi.stubEnv('YOUTUBE_API_KEYS', 'test-key-abcdef'); vi.stubEnv('YOUTUBE_COMMENTS_ENABLED', '1');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [] })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
it('does no I/O for malformed requests, disabled feature or missing credentials', async () => {
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  expect((await GET(new Request('https://test/api?parent=forged'), ctx)).status).toBe(400);
  vi.stubEnv('YOUTUBE_COMMENTS_ENABLED', '0');
  expect((await GET(new Request('https://test/api'), ctx)).status).toBe(503);
  vi.stubEnv('YOUTUBE_COMMENTS_ENABLED', '1'); vi.stubEnv('YOUTUBE_API_KEYS', '');
  expect((await GET(new Request('https://test/api'), ctx)).status).toBe(503);
  expect(state.execute).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});
it('fails closed on DB failure or denied admission, without provider calls', async () => {
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  state.execute.mockRejectedValueOnce(new Error('DB down'));
  expect((await GET(new Request('https://test/api'), ctx)).status).toBe(503);
  state.execute.mockResolvedValueOnce([{ claim: { state: 'limited' } }]);
  expect((await GET(new Request('https://test/api?order=time'), ctx)).status).toBe(429);
  expect(fetch).not.toHaveBeenCalled();
});
it('precharges once before HTTP and serves warm results without DB or provider work', async () => {
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  const response = await GET(new Request('https://test/api'), ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toContain('public');
  expect(response.headers.get('Cache-Control')).toContain('s-maxage=300');
  expect(response.headers.get('Vercel-CDN-Cache-Control')).toContain('s-maxage=300');
  expect(state.execute.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(fetch).mock.invocationCallOrder[0]!);
  await GET(new Request('https://test/api'), ctx);
  expect(state.execute).toHaveBeenCalledTimes(1); expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not use a prepaid receipt if its transaction fails after SELECT', async () => {
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  state.transaction.mockImplementationOnce(async run => {
    await run({ execute: state.execute });
    throw new Error('COMMIT acknowledgement lost');
  });
  expect((await GET(new Request('https://test/api'), ctx)).status).toBe(503);
  expect(state.execute).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});
