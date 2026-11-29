import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('onDispatch', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.restoreAllMocks());

  it('fires once, as the request leaves, for an answer and for a failure alike', async () => {
    const { YouTubeClient } = await import('./client');
    const order: string[] = [];
    const fetcher = vi.fn(async () => { order.push('fetch'); return new Response('{}'); });
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await client.callJson(url, 'videos.list', undefined, undefined, () => order.push('dispatch'));
    expect(order).toEqual(['dispatch', 'fetch']);
    fetcher.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
    const onDispatch = vi.fn();
    await expect(client.callJson(url, 'videos.list', undefined, undefined, onDispatch)).rejects.toThrow('503');
    expect(onDispatch).toHaveBeenCalledOnce();
    fetcher.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(client.callJson(url, 'videos.list', undefined, undefined, onDispatch)).rejects.toThrow('fetch failed');
    expect(onDispatch).toHaveBeenCalledTimes(2);
  });

  it('does not fire when admission refuses the request or is not configured', async () => {
    const { YouTubeClient } = await import('./client');
    const { PlatformError } = await import('../types');
    const fetcher = vi.fn(async () => new Response('{}'));
    const onDispatch = vi.fn();
    const refused = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, requireAdmission: true, beforeRequest: async () => {
      throw new PlatformError('YouTube daily quota exceeded', undefined, 'quota_exceeded');
    } });
    await expect(refused.callJson(refused.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list', undefined, undefined, onDispatch))
      .rejects.toMatchObject({ code: 'quota_exceeded' });
    const unconfigured = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, requireAdmission: true });
    await expect(unconfigured.callJson(unconfigured.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list', undefined, undefined, onDispatch))
      .rejects.toMatchObject({ code: 'quota_exceeded' });
    expect(onDispatch).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('onDispatch past admission', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.restoreAllMocks());

  it('does not fire when the request stops between its admission and the send', async () => {
    const { YouTubeClient } = await import('./client');
    const { YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const permit = (request: { bucket: 'ordinary' | 'search'; keySuffix: string; attempts: number }, ttl: number) => {
      const now = Date.now();
      return new YouTubeDispatchAuthorization({ ...request, legacy: false, serverNowMs: now, expiresAtMs: now + ttl, day: '2026-10-02', chargedDays: ['2026-10-02'] }, admissionStartedAt());
    };
    const fetcher = vi.fn(async () => new Response('{}'));
    const onDispatch = vi.fn();
    const controller = new AbortController();
    const aborted = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, requireAdmission: true, beforeRequest: async (request) => { controller.abort(); return permit(request, 5_000); } });
    await expect(aborted.callJson(aborted.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list', controller.signal, undefined, onDispatch)).rejects.toThrow('aborted');
    const expired = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, requireAdmission: true, beforeRequest: async (request) => permit(request, 40) });
    await expect(expired.callJson(expired.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list', undefined, undefined, onDispatch)).rejects.toMatchObject({ code: 'quota_exceeded' });
    expect(onDispatch).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('YouTube error-body transport lifetime', () => {
  beforeEach(() => vi.resetModules()); // Each case represents a fresh worker process.
  afterEach(() => vi.restoreAllMocks());

  it.each(['rejected', 'malformed', 'valid'])('latches a suspended 503 with a %s body', async kind => {
    const { admissionClock, youtubeTransportHealth } = await import('./admission');
    const { YouTubeClient } = await import('./client');
    let elapsed = 0;
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => 1_000_000 + elapsed);
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => elapsed);
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      pull(controller) {
        elapsed = 180_000;
        if (kind === 'rejected') controller.error(new Error('body disconnected'));
        else {
          controller.enqueue(new TextEncoder().encode(kind === 'valid' ? '{}' : '{invalid'));
          controller.close();
        }
      },
    }, { highWaterMark: 0 }), { status: 503 }));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await expect(client.callJson(url, 'videos.list')).rejects.toThrow('clock/lifetime discontinuity');
    expect(youtubeTransportHealth()).toContain('clock/lifetime discontinuity');
    await expect(client.callJson(url, 'videos.list')).rejects.toThrow('transport requires reconciliation');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('classifies a short malformed 503 without poisoning transport health', async () => {
    const { youtubeTransportHealth } = await import('./admission');
    const { YouTubeClient } = await import('./client');
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('{invalid', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}'));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await expect(client.callJson(url, 'videos.list')).rejects.toThrow('503');
    expect(youtubeTransportHealth()).toBeNull();
    await expect(client.callJson(url, 'videos.list')).resolves.toEqual({});
  });

  it.each(['headers', 'body', 'rejection'])('contains a precharged same-day %s overrun without disabling subsequent admitted requests', async phase => {
    const { admissionClock, youtubeTransportHealth, YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const { YouTubeClient } = await import('./client');
    const start = Date.parse('2026-09-25T09:11:40Z');
    let elapsed = 0;
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => start + elapsed);
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => elapsed);
    const permits: InstanceType<typeof YouTubeDispatchAuthorization>[] = [];
    const admit = vi.fn(async () => {
      const permit = new YouTubeDispatchAuthorization({ bucket: 'ordinary', keySuffix: 'key123', attempts: 1,
        legacy: false, serverNowMs: start + elapsed, expiresAtMs: start + elapsed + 5000,
        day: '2026-09-25', chargedDays: ['2026-09-25'] }, admissionStartedAt());
      permits.push(permit);
      return permit;
    });
    const fetcher = vi.fn().mockImplementationOnce(async () => {
      if (phase !== 'body') elapsed += 60_000;
      if (phase === 'rejection') throw new Error('late network rejection');
      if (phase === 'body') return new Response(new ReadableStream({ pull(controller) {
        elapsed += 60_000;
        controller.enqueue(new TextEncoder().encode('{}')); controller.close();
      } }, { highWaterMark: 0 }));
      return new Response('{}');
    }).mockResolvedValueOnce(new Response('{}'));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, beforeRequest: admit, requireAdmission: true });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await expect(client.callJson(url, 'videos.list')).rejects.toMatchObject({ code: 'rate_limited' });
    expect(youtubeTransportHealth()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(client.callJson(url, 'videos.list')).resolves.toEqual({});
    expect(admit).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(() => permits[1]!.consume('ordinary', 'key123')).toThrow('spent');
  });

  it('keeps an overrun into an uncharged Pacific day latched and reports a transport failure', async () => {
    const { admissionClock, youtubeTransportHealth, YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const { YouTubeClient } = await import('./client');
    const start = Date.parse('2026-09-25T06:57:00Z');
    let elapsed = 0;
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => start + elapsed);
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => elapsed);
    const permit = new YouTubeDispatchAuthorization({ bucket: 'ordinary', keySuffix: 'key123', attempts: 1,
      legacy: false, serverNowMs: start, expiresAtMs: start + 5000,
      day: '2026-09-24', chargedDays: ['2026-09-24'] }, admissionStartedAt());
    const fetcher = vi.fn(async () => { elapsed = 240_000; return new Response('{}'); });
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: fetcher, requireAdmission: true });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await expect(client.callJson(url, 'videos.list', undefined, permit)).rejects.toMatchObject({ code: 'transport_unhealthy' });
    expect(youtubeTransportHealth()).not.toBeNull();
    await expect(client.callJson(url, 'videos.list')).rejects.toMatchObject({ code: 'transport_unhealthy' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([
    ['expiry-envelope crossing', '2026-09-25T06:58:58Z', 60000, true],
    ['exact midnight', '2026-09-25T06:58:55Z', 60000, true],
    ['one millisecond before midnight', '2026-09-25T06:58:55Z', 59999, false],
  ] as const)('checks conservative server bounds for %s with adjacent-day charging', async (_name, stamp, duration, latched) => {
    const { admissionClock, youtubeTransportHealth, YouTubeDispatchAuthorization, admissionStartedAt } = await import('./admission');
    const { YouTubeClient } = await import('./client');
    const start = Date.parse(stamp);
    let elapsed = 0;
    // The local wall clock is one day ahead; only elapsed deltas are reliable.
    vi.spyOn(admissionClock, 'wall').mockImplementation(() => start + 86400000 + elapsed);
    vi.spyOn(admissionClock, 'monotonic').mockImplementation(() => elapsed);
    const permit = new YouTubeDispatchAuthorization({ bucket: 'ordinary', keySuffix: 'key123', attempts: 1,
      legacy: false, serverNowMs: start, expiresAtMs: start + 5000,
      day: '2026-09-24', chargedDays: ['2026-09-24', '2026-09-25'] }, admissionStartedAt());
    const fetcher = vi.fn(async () => { elapsed = duration; return new Response('{}'); });
    const client = new YouTubeClient({ apiKeys: ['secret-key123'], fetch: fetcher, requireAdmission: true });
    const url = client.buildUrl('/videos', { id: 'abcdefghijk' });
    await expect(client.callJson(url, 'videos.list', undefined, permit)).rejects.toMatchObject({ code: latched ? 'transport_unhealthy' : 'rate_limited' });
    expect(youtubeTransportHealth() !== null).toBe(latched);
    if (latched) {
      const reason = youtubeTransportHealth()!;
      const diagnostic = JSON.parse(reason.slice(reason.indexOf('{')));
      expect(diagnostic).toMatchObject({ phase: 'headers', wallMs: duration, monotonicMs: duration,
        timeoutMs: 30000, serverNowMs: start, expiresAtMs: start + 5000, kind: 'unaccounted_overrun' });
      expect(reason.length).toBeLessThanOrEqual(512);
      expect(reason).not.toContain('secret-key123');
      expect(reason).not.toContain('abcdefghijk');
    }
    expect(fetcher).toHaveBeenCalledOnce();
  });

});
