import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('@/lib/collaborators/refresh-query', () => ({
  loadCollabSnapshot: mocks.load,
}));
const id = '11111111-1111-4111-8111-111111111111';
const snapshot = {
  streamId: id,
  status: 'live',
  isClassified: true,
  chips: [],
  live: [],
  external: [],
};
async function call(value = id) {
  const { GET } = await import('./route');
  return GET(new Request('http://localhost/api'), {
    params: Promise.resolve({ streamId: value }),
  });
}
beforeEach(() => {
  vi.resetModules();
  mocks.load.mockReset();
  vi.stubEnv('WATCH_COLLAB_REFRESH_ENABLED', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
describe('collaborator JSON route', () => {
  it('does no DB work while disabled or for invalid identities', async () => {
    vi.stubEnv('WATCH_COLLAB_REFRESH_ENABLED', '');
    expect((await call()).status).toBe(204);
    vi.stubEnv('WATCH_COLLAB_REFRESH_ENABLED', '1');
    expect((await call('invalid')).status).toBe(400);
    expect(mocks.load).not.toHaveBeenCalled();
  });
  it('coalesces and serves public JSON without an ISR cache', async () => {
    mocks.load.mockResolvedValue(snapshot);
    const [a, b] = await Promise.all([call(), call()]);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(await a.json()).toEqual(snapshot);
    expect(b.headers.get('Cache-Control')).toContain('public');
    expect(b.headers.get('Cache-Control')).toContain('s-maxage=60');
    expect(b.headers.get('Vercel-CDN-Cache-Control')).toBe(
      'public, s-maxage=60',
    );
    expect(b.headers.get('Vary')).toBeNull();
  });
  it('returns uncached not-found for an invisible or missing host', async () => {
    mocks.load.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
  it('bounds caller latency without starting duplicate reads after timeout', async () => {
    const { GET } = await import('./route');
    vi.useFakeTimers();
    mocks.load.mockImplementation(() => new Promise(() => {}));
    const invoke = () =>
      GET(new Request('http://localhost/api'), {
        params: Promise.resolve({ streamId: id }),
      });
    const first = invoke();
    await vi.advanceTimersByTimeAsync(6001);
    expect((await first).status).toBe(503);
    const second = invoke();
    await vi.advanceTimersByTimeAsync(6001);
    expect((await second).status).toBe(503);
    expect(mocks.load).toHaveBeenCalledTimes(1);
  });
  it('returns errors, not empty-success payloads, for failed reads and over-budget data', async () => {
    mocks.load.mockRejectedValue(new Error('database unavailable'));
    expect((await call()).status).toBe(503);
    vi.resetModules();
    mocks.load.mockResolvedValue({ ...snapshot, chips: Array(25).fill({}) });
    expect((await call()).status).toBe(503);
  });
});

it('returns a temporary uncached throttle and resumes within two minutes', async () => {
  vi.useFakeTimers();
  mocks.load.mockResolvedValue(snapshot); // Unmeasured reads charge the full reservation.
  for (let i = 0; i < 10; i++) {
    const key = '11111111-1111-4111-8111-' + String(i).padStart(12, '0');
    expect((await call(key)).status).toBe(200);
  }
  const response = await call();
  expect(response.status).toBe(429);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const delay = Number(response.headers.get('Retry-After'));
  expect(delay).toBeGreaterThan(0);
  expect(delay).toBeLessThanOrEqual(120);
  await vi.advanceTimersByTimeAsync(delay * 1000);
  expect((await call()).status).toBe(200);
});
