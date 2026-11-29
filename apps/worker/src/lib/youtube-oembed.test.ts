import { describe, expect, it, vi } from 'vitest';
import { createYouTubeOEmbed, OEMBED_MIN_INTERVAL_MS, OEMBED_TIMEOUT_MS } from './youtube-oembed';

const ID = 'abcDEF123_-';
const URL_FOR = (id: string) =>
  `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`;

function harness(respond: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond(String(input), init ?? {});
  }) as unknown as typeof globalThis.fetch;
  const oembed = createYouTubeOEmbed({
    fetch,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  return { oembed, calls, sleeps, advance: (ms: number) => { clock += ms; } };
}

const signal = () => new AbortController().signal;

describe('youtube oEmbed confirmer', () => {
  it.each([
    [200, 'available'],
    [403, 'private'],
    [404, 'removed'],
    [401, 'unjudged'],
    [400, 'unjudged'],
    [429, 'unjudged'],
    [500, 'unjudged'],
    [503, 'unjudged'],
    [302, 'unjudged'],
  ])('maps HTTP %i to %s, reading only the status', async (status, verdict) => {
    const { oembed } = harness(() => new Response(status === 302 ? null : '{"title":"x"}', { status }));
    await expect(oembed.check(ID, signal())).resolves.toEqual({ verdict, status });
  });

  it('asks the oEmbed endpoint for the watch URL with a browser User-Agent and no redirect following', async () => {
    const { oembed, calls } = harness(() => new Response('{}', { status: 200 }));
    await oembed.check(ID, signal());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL_FOR(ID));
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('user-agent')).toMatch(/^Mozilla\/5\.0 /);
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(calls[0]!.init.method ?? 'GET').toBe('GET');
  });

  it('is unjudged with no status when the request fails', async () => {
    const { oembed } = harness(() => { throw new TypeError('fetch failed'); });
    await expect(oembed.check(ID, signal())).resolves.toEqual({ verdict: 'unjudged', status: null });
  });

  it('is unjudged when the request outlives its timeout', async () => {
    vi.useFakeTimers();
    try {
      const { oembed } = harness((_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }));
      const pending = oembed.check(ID, signal());
      await vi.advanceTimersByTimeAsync(OEMBED_TIMEOUT_MS + 1);
      await expect(pending).resolves.toEqual({ verdict: 'unjudged', status: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects when the caller aborts, so the run ends instead of judging', async () => {
    const controller = new AbortController();
    const { oembed } = harness((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const pending = oembed.check(ID, controller.signal);
    controller.abort(new Error('stop'));
    await expect(pending).rejects.toThrow('stop');
  });

  it('rejects without a request when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    const { oembed, calls } = harness(() => new Response('{}', { status: 200 }));
    await expect(oembed.check(ID, controller.signal)).rejects.toThrow('stopped');
    expect(calls).toHaveLength(0);
  });

  it.each(['short', 'abcDEF123_-x', 'abc DEF1234', ''])('is unjudged without a request for a malformed id %j', async (id) => {
    const { oembed, calls } = harness(() => new Response('{}', { status: 200 }));
    await expect(oembed.check(id, signal())).resolves.toEqual({ verdict: 'unjudged', status: null });
    expect(calls).toHaveLength(0);
  });

  it('spaces consecutive requests at least the minimum interval apart', async () => {
    const { oembed, calls, sleeps, advance } = harness(() => new Response('{}', { status: 200 }));
    await oembed.check(ID, signal());
    expect(sleeps).toEqual([]);
    advance(100);
    await oembed.check(ID, signal());
    expect(sleeps).toEqual([OEMBED_MIN_INTERVAL_MS - 100]);
    advance(OEMBED_MIN_INTERVAL_MS + 5);
    await oembed.check(ID, signal());
    expect(sleeps).toEqual([OEMBED_MIN_INTERVAL_MS - 100]);
    expect(calls).toHaveLength(3);
  });

  it('releases the response body it does not read', async () => {
    const cancel = vi.fn(async () => undefined);
    const body = { cancel } as unknown as ReadableStream;
    const { oembed } = harness(() => ({ status: 403, body } as unknown as Response));
    await expect(oembed.check(ID, signal())).resolves.toEqual({ verdict: 'private', status: 403 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
