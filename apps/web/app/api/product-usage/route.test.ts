import { beforeEach, expect, it, vi } from 'vitest';
import { emptyFlags, usageDay } from '@/lib/usage/events';
const mocks = vi.hoisted(() => ({ session: vi.fn(), execute: vi.fn(), consume: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({
  ...(await original<typeof import('@tsukimi/db')>()),
  getDb: () => ({ execute: mocks.execute }),
}));
vi.mock('@/lib/auth/session', () => ({ loadSession: mocks.session }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: mocks.consume, clientIp: () => 'test' }));
vi.mock('@/lib/actions/action-deadline', () => ({
  withActionDeadline: (_name: string, run: (d: unknown) => unknown) =>
    run({ phase: (_n: string, fn: () => unknown) => fn() }),
}));
import { POST } from './route';
const uuid = '00000000-0000-4000-8000-000000000001';
const payload = () => ({
  day: usageDay(),
  visitor: uuid,
  account: null,
  flags: { ...emptyFlags(), engaged: true },
  limited: false,
});
const request = (body: unknown = payload(), headers: Record<string, string> = {}) =>
  new Request('https://example.test/api/product-usage', {
    method: 'POST',
    headers: { origin: 'https://example.test', 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VERCEL_ENV', 'production');
  mocks.execute.mockResolvedValue([{ accepted: true }]);
  mocks.consume.mockReturnValue({ allowed: true });
});
it('does not call Auth for daily anonymous measurements', async () => {
  expect((await POST(request())).status).toBe(204);
  expect(mocks.session).not.toHaveBeenCalled();
  expect(mocks.execute).toHaveBeenCalledTimes(1);
});
it('verifies the claimed account and excludes administrator traffic', async () => {
  const body = { ...payload(), account: uuid };
  mocks.session.mockResolvedValue({ supabaseUserId: 'other', profile: { id: uuid }, roles: [] });
  expect((await POST(request(body))).status).toBe(403);
  mocks.session.mockResolvedValue({ supabaseUserId: uuid, profile: { id: uuid }, roles: ['admin'] });
  expect((await POST(request(body))).status).toBe(403);
  expect(mocks.execute).not.toHaveBeenCalled();
  mocks.session.mockResolvedValue({ supabaseUserId: uuid, profile: { id: uuid }, roles: [] });
  expect((await POST(request(body))).status).toBe(204);
});
it('refuses foreign origins, oversized streams, invalid flags, and stale days before database work', async () => {
  expect((await POST(request(payload(), { origin: 'https://elsewhere.test' }))).status).toBe(403);
  expect((await POST(request('x'.repeat(1025)))).status).toBe(413);
  expect((await POST(request({ ...payload(), flags: { ...emptyFlags(), exposed: 128 } }))).status).toBe(400);
  expect((await POST(request({ ...payload(), day: '2000-01-01' }))).status).toBe(400);
  expect(mocks.execute).not.toHaveBeenCalled();
  expect(mocks.session).not.toHaveBeenCalled();
});
it('fails closed on local environments, privacy signals, admission denial and database failures', async () => {
  vi.stubEnv('VERCEL_ENV', 'development');
  expect((await POST(request())).status).toBe(403);
  vi.stubEnv('VERCEL_ENV', 'preview');
  expect((await POST(request(payload(), { 'sec-gpc': '1' }))).status).toBe(403);
  mocks.execute.mockResolvedValue([{ accepted: false }]);
  expect((await POST(request())).status).toBe(429);
  mocks.execute.mockRejectedValue(new Error('offline'));
  expect((await POST(request())).status).toBe(503);
});
