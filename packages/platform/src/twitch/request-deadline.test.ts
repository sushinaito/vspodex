import { afterEach, describe, expect, it, vi } from 'vitest';
import { TwitchAdapter } from './index';

afterEach(() => { vi.restoreAllMocks(); });

function abortable(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
function timeout(ctrl: AbortController) { ctrl.abort(new DOMException('deadline', 'TimeoutError')); }
const token = () => Response.json({ access_token: 'test-token', expires_in: 3_600 });

describe('Twitch request budget', () => {
  it('times out a token exchange even without a caller signal', async () => {
    const deadline = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const fetch = vi.fn((_url: unknown, init?: RequestInit) => abortable(init!.signal!));
    const client = new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', fetch });
    const pending = client.searchCategories('game');
    const result = expect(pending).rejects.toMatchObject({ code: 'rate_limited' });
    timeout(deadline);
    await result;
    expect(clock).toHaveBeenCalledWith(30_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the same budget through the existing 401 retry', async () => {
    const deadline = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const signals: AbortSignal[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      signals.push(init!.signal!);
      if (signals.length === 1 || signals.length === 3) return token();
      if (signals.length === 2) return new Response('expired', { status: 401 });
      return Response.json({ data: [] });
    });
    const client = new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', fetch, requestTimeoutMs: 10_000 });
    await expect(client.searchCategories('game')).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(new Set(signals).size).toBe(1);
    expect(clock).toHaveBeenCalledTimes(1);
    expect(clock).toHaveBeenCalledWith(10_000);
  });

  it('honors an already-aborted caller without any network request', async () => {
    const fetch = vi.fn();
    const client = new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', fetch });
    await expect(client.searchCategories('game', AbortSignal.abort())).rejects.toMatchObject({ code: 'rate_limited' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lets the caller cancel a request earlier than the adapter deadline', async () => {
    const caller = new AbortController();
    const fetch = vi.fn((_url: unknown, init?: RequestInit) => abortable(init!.signal!));
    const client = new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', fetch });
    const pending = client.searchCategories('game', caller.signal);
    const result = expect(pending).rejects.toMatchObject({ code: 'rate_limited' });
    caller.abort();
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('covers a stalled response body, not just response headers', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    let bodyStarted!: () => void;
    const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
    let calls = 0;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit): Promise<Response> => {
      if (++calls === 1) return token();
      return new Response(new ReadableStream({ start(controller) {
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true });
        bodyStarted();
      } }));
    });
    const client = new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', fetch });
    const pending = client.searchCategories('game');
    const result = expect(pending).rejects.toMatchObject({ code: 'rate_limited' });
    await started;
    timeout(deadline);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([NaN, Infinity, 0, -1, 0.5, 2_147_483_648])('rejects invalid timeout %s', (requestTimeoutMs) => {
    expect(() => new TwitchAdapter({ clientId: 'id', clientSecret: 'secret', requestTimeoutMs })).toThrow(RangeError);
  });
});


describe('external Twitch HTTP accounting', () => {
  it('counts OAuth and the 401 retry, then only the cached-token Helix call',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(token()).mockResolvedValueOnce(new Response('',{status:401}))
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({data:[]})).mockResolvedValueOnce(Response.json({data:[]}));
    const client=new TwitchAdapter({clientId:'id',clientSecret:'secret',fetch});
    const attempts=vi.fn();
    await client.fetchLiveByAccounts([{key:'99',handle:null}],undefined,attempts);
    expect(attempts.mock.calls).toEqual([['oauth'],['helix'],['oauth'],['helix']]);
    attempts.mockClear();
    await client.fetchArchivesByAccount('99',undefined,attempts);
    expect(attempts.mock.calls).toEqual([['helix']]);
  });
  it('counts failed dispatches but no already-aborted request',async()=>{
    const fetch=vi.fn().mockRejectedValue(new TypeError('network'));
    const client=new TwitchAdapter({clientId:'id',clientSecret:'secret',fetch});
    const attempts=vi.fn();
    await expect(client.fetchLiveByAccounts([{key:'99',handle:null}],AbortSignal.abort(),attempts)).rejects.toThrow();
    expect(attempts).not.toHaveBeenCalled();
    await expect(client.fetchLiveByAccounts([{key:'99',handle:null}],undefined,attempts)).rejects.toThrow();
    expect(attempts.mock.calls).toEqual([['oauth']]);
  });
  it('honors a 429 reset without sleeping or retrying before that time',async()=>{
    let now=Date.now();
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    const reset=Math.floor(now/1000)+60;
    const fetch=vi.fn().mockResolvedValueOnce(token())
      .mockResolvedValueOnce(new Response('',{status:429,headers:{'Ratelimit-Reset':String(reset)}}))
      .mockResolvedValueOnce(Response.json({data:[]}));
    const client=new TwitchAdapter({clientId:'id',clientSecret:'secret',fetch});
    const attempts=vi.fn();
    await expect(client.fetchLiveByAccounts([{key:'99',handle:null}],undefined,attempts)).rejects.toMatchObject({name:'PlatformError',code:'rate_limited'});
    await expect(client.fetchArchivesByAccount('99',undefined,attempts)).rejects.toMatchObject({name:'TwitchCooldownError',code:'rate_limited',resetAt:reset*1000});
    expect(fetch).toHaveBeenCalledTimes(2);
    now=reset*1000+1;
    await expect(client.fetchArchivesByAccount('99',undefined,attempts)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
