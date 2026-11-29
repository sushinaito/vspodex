import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { createExternalLiveDispatcher } from './cache';
const io = vi.hoisted(() => ({ read: vi.fn(),interest:vi.fn() }));
vi.mock('./queries', async (original) => ({
  ...(await original<object>()),
  getExternalLive: io.read,
  requestExternalLiveInterest: io.interest,
}));
import { GET } from '@/app/api/external-live/[streamerId]/[platform]/route';
const id = '11111111-1111-4111-8111-111111111111';
const call = (streamerId = id, platform = 'twitch') =>
  GET(new Request('http://localhost'), {
    params: Promise.resolve({ streamerId, platform }),
  });
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  io.read.mockReset();
  io.interest.mockReset();
});
afterEach(() => vi.restoreAllMocks());
it('does no database work with the flag off or invalid identity', async () => {
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '0');
  expect((await call()).status).toBe(404);
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  expect((await call('invalid')).status).toBe(400);
  expect((await call(id, 'other')).status).toBe(400);
  expect(io.read).not.toHaveBeenCalled();
});
it('caches compact successful snapshots and never caches errors or unknown people', async () => {
  io.read.mockResolvedValue({ id, state: 'checking' });
  const ok = await call();
  expect(ok.status).toBe(200);
  expect(ok.headers.get('Cache-Control')).toContain('s-maxage=30');
  io.read.mockResolvedValue(null);
  expect((await call()).status).toBe(404);
  io.read.mockRejectedValue(new Error('unavailable'));
  const failed = await call();
  expect(failed.status).toBe(503);
  expect(failed.headers.get('Cache-Control')).toBe('no-store');
});
it('refuses oversized JSON', async () => {
  io.read.mockResolvedValue({ text: 'x'.repeat(8192) });
  expect((await call()).status).toBe(503);
});

it('requires same-origin interest and never accepts a caller-supplied priority',async()=>{
  const {POST}=await import('@/app/api/external-live/[streamerId]/[platform]/route');
  const params={params:Promise.resolve({streamerId:id,platform:'youtube'})};
  expect((await POST(new Request('https://www.vspodex.app/api/test',{method:'POST',headers:{origin:'https://attacker.example'}}),params)).status).toBe(403);
  expect(io.read).not.toHaveBeenCalled();
  io.interest.mockResolvedValue({status:'queued',retryAfterSeconds:1200});
  expect((await POST(new Request('https://www.vspodex.app/api/test?priority=event',{method:'POST',headers:{origin:'https://www.vspodex.app'}}),params)).status).toBe(202);
  expect(io.interest).toHaveBeenCalledWith(id,'youtube');
});

it.each([['queued',202],['deferred',200],['unavailable',503]] as const)('returns an explicit %s outcome without caching it',async(status,http)=>{
  const {POST}=await import('@/app/api/external-live/[streamerId]/[platform]/route');
  io.interest.mockResolvedValue({status,retryAfterSeconds:45});
  const result=await POST(new Request('https://local.example/api/test',{method:'POST',headers:{origin:'https://local.example'}}),{params:Promise.resolve({streamerId:id,platform:'youtube'})});
  expect(result.status).toBe(http);
  expect(result.headers.get('Cache-Control')).toBe('no-store');
  expect(result.headers.get('Retry-After')).toBe('45');
  expect(await result.json()).toEqual({status,retryAfterSeconds:45});
});

it('forwards the validated cup-start reason and refuses any other', async () => {
  const { POST } = await import('@/app/api/external-live/[streamerId]/[platform]/route');
  const params = { params: Promise.resolve({ streamerId: id, platform: 'youtube' }) };
  const call = (query: string) => POST(new Request(`https://www.vspodex.app/api/test${query}`, { method: 'POST', headers: { origin: 'https://www.vspodex.app' } }), params);
  io.interest.mockResolvedValue({ status: 'queued', retryAfterSeconds: 120, early: 'opened' });
  const opened = await call('?reason=cup-start');
  expect(opened.status).toBe(202);
  expect(await opened.json()).toEqual({ status: 'queued', retryAfterSeconds: 120, early: 'opened' });
  expect(io.interest).toHaveBeenLastCalledWith(id, 'youtube', undefined, { kind: 'cup-start' });
  const calls = io.interest.mock.calls.length;
  expect((await call('?reason=ended&video=qn_ScWFI3ok')).status).toBe(400);
  expect((await call('?reason=event')).status).toBe(400);
  expect((await call('?reason=')).status).toBe(400);
  expect(io.interest).toHaveBeenCalledTimes(calls);
  // No reason: the ordinary two-argument interest, as before.
  await call('');
  expect(io.interest).toHaveBeenLastCalledWith(id, 'youtube');
});

it.each([
  ['GET', '', 'read', 120],
  ['POST', '', 'interest', 60],
  ['POST', '?reason=cup-start', 'cup-start', 90],
] as const)('returns an explicit retry for exhausted %s %s without starting storage work', async (method, query, mode, seconds) => {
  const { POST } = await import('@/app/api/external-live/[streamerId]/[platform]/route');
  const storage = vi.fn(async () => ({ id, state: 'checking' }));
  const dispatch = createExternalLiveDispatcher(storage, () => 0);
  for (let i = 0; i < 8; i++) await dispatch(`interest:${i}:youtube`);
  io.read.mockImplementation(() => dispatch(`${mode}:${id}:youtube`));
  io.interest.mockImplementation(() => dispatch(`${mode}:${id}:youtube`));
  const request = new Request(`https://local.example/api/test${query}`, {
    method, headers: { origin: 'https://local.example' },
  });
  const response = await (method === 'GET' ? GET : POST)(request, {
    params: Promise.resolve({ streamerId: id, platform: 'youtube' }),
  });
  expect(response.status).toBe(429);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Retry-After')).toBe(String(seconds));
  expect(storage).toHaveBeenCalledTimes(8);
  expect(console.error).not.toHaveBeenCalled();
});

it.each(['GET', 'POST'] as const)('keeps real %s failures unavailable and logs only safe diagnostic categories', async method => {
  const { POST } = await import('@/app/api/external-live/[streamerId]/[platform]/route');
  const error = Object.assign(new Error('Failed query: private SQL with secret-value'), {
    cause: Object.assign(new Error('postgres://secret-value@private-host'), { code: '08006' }),
  });
  io.read.mockRejectedValue(error);
  io.interest.mockRejectedValue(error);
  const response = await (method === 'GET' ? GET : POST)(new Request('https://local.example/api/test', {
    method, headers: { origin: 'https://local.example' },
  }), { params: Promise.resolve({ streamerId: id, platform: 'youtube' }) });
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.text()).not.toContain('secret-value');
  expect(console.error).toHaveBeenCalledWith('[external-live] request failed', {
    method, platform: 'youtube', category: 'database', code: '08006',
  });
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret-value');
});

it('never logs arbitrary error fields or follows an unbounded cause chain', async () => {
  const error = { name: 'secret-value', code: 'secret-value', message: 'secret-value', cause: {} };
  error.cause = error;
  io.read.mockRejectedValue(error);
  expect((await call()).status).toBe(503);
  expect(console.error).toHaveBeenCalledWith('[external-live] request failed', {
    method: 'GET', platform: 'twitch', category: 'unknown',
  });
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret-value');
});
