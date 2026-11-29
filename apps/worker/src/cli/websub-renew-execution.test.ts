import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWebsubRenew, websubRenewalStatus } from './websub-renew';
import { WEBSUB_PASS_TIMEOUT_MS } from '../lib/websub-renewal-policy';

const fixture = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; platformChannelId: string; kind: 'youtube' | 'clips' }>,
  stamped: [] as string[],
}));
vi.mock('../lib/db', () => ({ db: () => ({
  execute: async () => fixture.rows,
  update: () => ({ set: () => ({ where: async () => { fixture.stamped.push('stamp'); } }) }),
}) }));
vi.mock('../lib/log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const fill = (n: number) => {
  fixture.rows = Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, platformChannelId: `UC${i}`, kind: i % 2 ? 'clips' : 'youtube' }));
};
beforeEach(() => {
  vi.stubEnv('PUBLIC_APP_URL', 'https://example.invalid/');
  vi.stubEnv('WEBSUB_SECRET', 'test-only');
  fixture.stamped = []; fill(8);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('bounded WebSub renewal execution', () => {
  it('opens the circuit after three transport failures without stamping the remainder', async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetcher);
    const result = await runWebsubRenew({ signal: new AbortController().signal });
    expect(result).toMatchObject({ state: 'degraded', selected: 8, attempted: 3, accepted: 0, reason: 'hub_circuit_open' });
    expect(fixture.stamped).toHaveLength(3); expect(fetcher).toHaveBeenCalledTimes(3);
    expect(websubRenewalStatus()).toEqual(result);
  });

  it.each([429, 503])('treats repeated HTTP %s as a shared hub outage', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('transient', { status })));
    expect(await runWebsubRenew({ signal: new AbortController().signal })).toMatchObject({ attempted: 3, accepted: 0, reason: 'hub_circuit_open' });
  });

  it('stamps before sending, records real attempts and keeps verification separate', async () => {
    fill(50);
    let sent = 0;
    const fetcher = vi.fn(async (_url, init: RequestInit) => {
      sent += 1; expect(fixture.stamped).toHaveLength(sent);
      const body = init.body as URLSearchParams;
      expect(body.get('hub.topic')).toBe(`https://www.youtube.com/xml/feeds/videos.xml?channel_id=UC${sent - 1}`);
      const kind = sent % 2 ? 'youtube' : 'clips';
      const expectedToken = createHmac('sha256', 'test-only')
        .update(JSON.stringify(['websub-callback-v1', 'https://example.invalid', kind, body.get('hub.topic')]))
        .digest('hex');
      expect(body.get('hub.callback')).toBe(`https://example.invalid/api/websub/${kind}/UC${sent - 1}?verify=${expectedToken}`);
      return new Response(null, { status: sent % 2 ? 202 : 204 });
    });
    vi.stubGlobal('fetch', fetcher);
    expect(await runWebsubRenew({ signal: new AbortController().signal })).toMatchObject({ state: 'ok', selected: 50, attempted: 50, accepted: 50 });
    expect(fixture.stamped).toHaveLength(50);
  });

  it('cancels a hung HTTP call at the whole-pass deadline and never advances to another row', async () => {
    vi.useFakeTimers();
    let httpSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      httpSignal = init.signal!;
      httpSignal.addEventListener('abort', () => reject(httpSignal!.reason), { once: true });
    })));
    const pending = runWebsubRenew({ signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(WEBSUB_PASS_TIMEOUT_MS);
    expect(await pending).toMatchObject({ state: 'degraded', attempted: 1, reason: 'QueryDeadlineError' });
    expect(httpSignal?.aborted).toBe(true); expect(fixture.stamped).toHaveLength(1);
  });

  it('shutdown cancels the active request without starting another', async () => {
    const stop = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      stop.abort();
    })));
    expect(await runWebsubRenew({ signal: stop.signal })).toMatchObject({ state: 'aborted', attempted: 1, reason: 'shutdown' });
    expect(fixture.stamped).toHaveLength(1);
  });
});
