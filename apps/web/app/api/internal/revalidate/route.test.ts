import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const revalidateTag = vi.hoisted(() => vi.fn());
vi.mock('next/cache', () => ({ revalidateTag }));
import { POST } from './route';
import { invalidatePublicReads, readPublicData } from '@/lib/cache/public-read-cache';

const secret = 'test-only-invalidation-secret';
const sign = (body: string) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const post = (body: string, signature = sign(body)) => POST(new NextRequest('https://example.test/api/internal/revalidate', {
  method: 'POST', body, headers: { 'x-tsubaki-signature': signature },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('INTERNAL_API_SECRET', secret);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { invalidatePublicReads(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('internal cache invalidation boundary', () => {
  it('clears completed public reads only after a valid signed allowed invalidation', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    const load = vi.fn(async () => []);
    await readPublicData('monitor', ['test'], load);
    expect((await post('{"tags":["streams"]}', 'sha256=bad')).status).toBe(403);
    await readPublicData('monitor', ['test'], load);
    expect(load).toHaveBeenCalledTimes(1);
    expect((await post('{"tags":["streams"]}')).status).toBe(200);
    await readPublicData('monitor', ['test'], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([['production', 500], ['test', 401]])('refuses unconfigured %s requests', async (env, status) => {
    vi.stubEnv('NODE_ENV', String(env));
    vi.stubEnv('INTERNAL_API_SECRET', '');
    expect((await post('{"tags":["streams"]}')).status).toBe(status);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it.each([['', 400], ['garbage', 400], ['sha256=bad', 403], [`sha256=${'0'.repeat(64)}`, 403]])('rejects malformed or invalid signatures: %s', async (sig, status) => {
    const response = await post('{"tags":["streams"]}', String(sig));
    expect(response.status).toBe(status);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('bounds both declared and streamed bodies before invalidating tags', async () => {
    const body = JSON.stringify({ tags: ['streams'], padding: 'x'.repeat(5000) });
    expect((await post(body)).status).toBe(413);
    const declared = new NextRequest('https://example.test/api/internal/revalidate', {
      method: 'POST', body: '{}', headers: { 'x-tsubaki-signature': sign('{}'), 'content-length': '5000' },
    });
    expect((await POST(declared)).status).toBe(413);
    expect(declared.bodyUsed).toBe(false);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('rejects a missing signature before consuming the request stream', async () => {
    const request = new NextRequest('https://example.test/api/internal/revalidate', { method: 'POST', body: '{}' });
    expect((await POST(request)).status).toBe(400);
    expect(request.bodyUsed).toBe(false);
  });

  it('authenticates the raw body, so changing tags invalidates its signature', async () => {
    const response = await post('{"tags":["clips"]}', sign('{"tags":["streams"]}'));
    expect(response.status).toBe(403);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it.each(['bad json', 'null', '[]', '{}', '{"tags":"streams"}', '{"tags":[]}'])('refuses invalid signed payloads: %s', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('invalidates only allowed tags with stale-while-revalidate semantics', async () => {
    const response = await post(JSON.stringify({ tags: ['streams', 'clips', 'poll-freshness', 'list-all-channels', 'private-tag', 42, null] }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, invalidated: ['streams', 'clips', 'poll-freshness', 'list-all-channels'] });
    expect(revalidateTag.mock.calls).toEqual([
      ['streams', 'max'], ['clips', 'max'], ['poll-freshness', 'max'], ['list-all-channels', 'max'],
    ]);
  });
});
