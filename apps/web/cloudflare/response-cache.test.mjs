import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { cachedPublicResponse, htmlRepresentation, HTML_LIMITED_BOT_LINEAR_RE } from './response-cache.mjs';

function harness() {
  let now = 0;
  const entries = new Map();
  const pending = [];
  const cache = {
    match: vi.fn(async (key) => {
      const entry = entries.get(key.url);
      return entry && entry.expires > now ? entry.response.clone() : undefined;
    }),
    put: vi.fn(async (key, response) => {
      const ttl = Number(response.headers.get('cache-control').match(/max-age=(\d+)/)[1]);
      entries.set(key.url, { response: response.clone(), expires: now + ttl * 1000 });
    }),
  };
  const env = { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: 'version-one' } };
  const origin = vi.fn(async () => new Response('public html', { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate',
    'vercel-cdn-cache-control': 'public, s-maxage=60',
    vary: 'RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Url, Accept-Encoding',
  } }));
  const request = (path = '/en', init = {}) => new Request(`https://www.vspodex.app${path}`, init);
  const call = async (req = request(), bindings = env) => {
    const response = await cachedPublicResponse(req, bindings, { waitUntil: (p) => pending.push(p) }, origin, cache);
    await Promise.all(pending.splice(0));
    return response;
  };
  return { call, request, origin, cache, env, advance: (ms) => { now += ms; } };
}

describe('audited public response cache', () => {
  it('shares public HTML with signed-in visitors, keeps browser headers, expires at 60 seconds', async () => {
    const h = harness();
    const first = await h.call();
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    const hit = await h.call(h.request('/en', { headers: { cookie: 'sb-fixture-auth-token=signed-in' } }));
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(hit.headers.get('cache-control')).toContain('no-store');
    expect(hit.headers.has('x-vspodex-original-cache-control')).toBe(false);
    expect(await hit.text()).toBe('public html');
    expect(h.origin).toHaveBeenCalledOnce();
    h.advance(60000);
    await h.call();
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it('partitions negotiated locale, explicit locale, query, host and deployment version', async () => {
    const h = harness();
    for (const req of [
      h.request('/channels', { headers: { cookie: 'ts-locale=en' } }),
      h.request('/channels', { headers: { cookie: 'ts-locale=ja' } }),
      h.request('/en/channels'), h.request('/ja/channels'),
      h.request('/en/streams'), h.request('/en/streams?range=3d'),
      new Request('https://staging.vspodex.app/en/channels'),
    ]) { await h.call(req); await h.call(req); }
    expect(h.origin).toHaveBeenCalledTimes(7);
    await h.call(h.request('/en/channels'), { ...h.env, CF_VERSION_METADATA: { id: 'version-two' } });
    expect(h.origin).toHaveBeenCalledTimes(8);
    expect(new Set(h.cache.put.mock.calls.map(([key]) => key.url)).size).toBe(8);
  });

  it.each([
    '/watch/youtube/id', '/en/watch/youtube/id', '/clips', '/en/clips', '/music', '/en/music',
    '/favorites', '/settings', '/history', '/notes', '/api/me', '/api/revalidate',
    '/en/streams?range=3d&page=2', '/en/streams?range=3d&range=3d', '/en?branch=jp',
    '/en/channels?unrecognized=value', '/en/channels/',
    '/en/channel/fixture?x=1', '/en/channel/fixture/', '/en/channel/fixture/playlists',
    '/zh-Hans/channel/fixture', '/en/channel',
  ])('never caches private, filtered or unaudited path %s', async (path) => {
    const h = harness();
    await h.call(h.request(path)); await h.call(h.request(path));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
  });

  // Published language channel profiles (owner, 2026-10-11) share the
  // negotiated profile's audited 60s policy, keyed by the URL's own locale.
  it('caches localized channel profiles per explicit locale, apart from the negotiated profile', async () => {
    const h = harness();
    for (const req of [
      h.request('/ja/channel/fixture'), h.request('/en/channel/fixture'), h.request('/zh-Hant/channel/fixture'),
      h.request('/channel/fixture', { headers: { cookie: 'ts-locale=ja' } }),
    ]) { await h.call(req); await h.call(req); }
    expect(h.origin).toHaveBeenCalledTimes(4);
    const keys = h.cache.put.mock.calls.map(([key]) => new URL(key.url).pathname);
    expect(keys).toHaveLength(4);
    expect(keys.filter((key) => key.endsWith('/ja/channel/fixture'))).toHaveLength(1);
    const signedIn = await h.call(h.request('/ja/channel/fixture', { headers: { cookie: 'sb-fixture-auth-token=signed-in' } }));
    expect(signedIn.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(signedIn.headers.get('set-cookie')).toBeNull();
  });

  // The reverse order: a signed-in request fills the cold entry, and an
  // anonymous visitor is then served that same public object. (The fixture
  // origin cannot prove the render ignores the session; the import audit in
  // lib/cdn-temp-uncache-headers.test.ts is the evidence for that.)
  it('lets a signed-in cold fill serve the next anonymous localized profile visit', async () => {
    const h = harness();
    const fill = await h.call(h.request('/en/channel/fixture', { headers: { cookie: 'sb-fixture-auth-token=signed-in' } }));
    expect(fill.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(fill.headers.get('set-cookie')).toBeNull();
    const anonymous = await h.call(h.request('/en/channel/fixture'));
    expect(anonymous.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(anonymous.headers.get('set-cookie')).toBeNull();
    expect(h.origin).toHaveBeenCalledOnce();
  });

  it.each([
    { cookie: 'ts-locale=invalid' }, { cookie: 'ts-locale=en; ts-locale=ja' },
    { cookie: 'ts-locale' }, { cookie: 'ts-locale=' }, { cookie: 'ts-branch=jp' },
    { cookie: 'ts-locale=en; ts-locale' }, { cookie: 'ts-locale=en; ts-branch' },
    { cookie: 'ts-locale=en; ts-branch=jp' }, { cookie: 'ts-locale=en; __prerender_bypass=draft' },
    { cookie: '__prerender_bypass' },
    { cookie: 'ts-locale=en', authorization: 'Bearer fixture' },
    { cookie: 'ts-locale=en', rsc: '1' }, { cookie: 'ts-locale=en', 'next-router-prefetch': '1' },
    { cookie: 'ts-locale=en', 'next-router-segment-prefetch': '/_tree' },
    { cookie: 'ts-locale=en', 'next-router-state-tree': 'tree' },
    { cookie: 'ts-locale=en', 'next-url': '/private' },
    { cookie: 'ts-locale=en', 'next-action': 'action' },
    { cookie: 'ts-locale=en', range: 'bytes=0-9' },
    { cookie: 'ts-locale=en', 'if-none-match': 'etag' },
    { cookie: 'ts-locale=en', 'x-nextjs-data': '1' },
    { cookie: 'ts-locale=en', purpose: 'prefetch' },
  ])('bypasses malformed-locale, filter, draft and alternate representations: %j', async (headers) => {
    const h = harness();
    const response = await h.call(h.request('/', { headers }));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
    // A bypass hands middleware the untouched request and adds no cookie.
    expect(h.origin.mock.calls[0][0].headers.get('cookie')).toBe(headers.cookie ?? null);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it.each([
    ['/en/channels', 'x;'], ['/channels', 'x;'], ['/en/channels', 'x=1;'], ['/channels', 'x=1;'],
  ])('keeps warm HITs cheap for 20,000 repeated cookies %s %s', async (path, repeated) => {
    const h = harness();
    const jar = `ts-locale=en; ${repeated.repeat(20_000)}`;
    await h.call(h.request(path, { headers: { cookie: 'ts-locale=en' } }));
    const started = performance.now();
    const hit = await h.call(h.request(path, { headers: { cookie: jar } }));
    expect(performance.now() - started).toBeLessThan(100); // array copying per repeat: ~1 s here
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(h.origin).toHaveBeenCalledOnce();
    expect(h.cache.put).toHaveBeenCalledOnce();
  });

  it('does not fill from HEAD or POST and serves HEAD without a body after GET', async () => {
    const h = harness();
    await h.call(h.request('/en', { method: 'HEAD' }));
    await h.call(h.request('/en', { method: 'POST', body: 'action' }));
    expect(h.cache.put).not.toHaveBeenCalled();
    await h.call();
    const head = await h.call(h.request('/en', { method: 'HEAD' }));
    expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await head.text()).toBe('');
    expect(await (await h.call()).text()).toBe('public html');
    expect(h.origin).toHaveBeenCalledTimes(3);
  });

  it.each([
    [200, { 'set-cookie': 'session=private' }], [200, { vary: 'Cookie' }], [200, { vary: '*' }],
    [200, { vary: 'User-Agent' }], [200, { 'content-type': 'text/x-component' }],
    [200, { 'vercel-cdn-cache-control': '' }], [302, { location: '/login' }], [503, {}],
  ])('does not store unsafe response %s %j', async (status, headers) => {
    const h = harness();
    h.origin.mockResolvedValue(new Response('private', { status, headers: {
      'content-type': 'text/html', 'vercel-cdn-cache-control': 'public, s-maxage=60', ...headers,
    } }));
    await h.call(); await h.call();
    expect(h.cache.put).not.toHaveBeenCalled();
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['/api/stream/youtube/fixture/snapshot', 10], ['/api/stream/twitch/fixture/snapshot', 10],
    ['/api/stream/youtube/fixture/highlights', 15],
    ['/api/updates/latest', 300],
    ['/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/youtube', 30],
    ['/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/twitch', 30],
    ['/api/streams/live', 30],
    ['/api/streams/live-guests', 30],
    ['/api/channels/index', 300],
    ['/api/songs/index', 300],
  ])('respects the existing public JSON TTL at %s', async (path, ttl) => {
    const h = harness();
    h.origin.mockImplementation(async () => new Response('{"status":"ended"}', { headers: {
      'content-type': 'application/json', 'cache-control': `public, max-age=0, s-maxage=${ttl}, stale-while-revalidate=20`,
    } }));
    await h.call(h.request(path)); await h.call(h.request(path));
    expect(h.origin).toHaveBeenCalledOnce();
    h.advance(ttl * 1000); await h.call(h.request(path));
    expect(h.origin).toHaveBeenCalledTimes(2);
    h.origin.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } }));
    h.advance(ttl * 1000); await h.call(h.request(path)); await h.call(h.request(path));
    expect(h.cache.put).toHaveBeenCalledTimes(2);
  });

  // The route asks for a week (s-maxage=604800), which Vercel's CDN honoured;
  // since the Workers cutover every request reached Postgres or Storage.
  describe('public subtitle tracks', () => {
    const path = '/api/subtitles/youtube/jznMeRiOW0k';
    const json = (control, status = 200) => new Response('{"videoId":"jznMeRiOW0k"}', { status, headers: {
      'content-type': 'application/json', 'cache-control': control,
    } });
    const track = () => json('public, max-age=0, s-maxage=604800, stale-while-revalidate=86400');

    it('caches a published track for at most an hour per Worker version', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => track());
      expect((await h.call(h.request(path))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      const hit = await h.call(h.request(path));
      expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(hit.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=604800, stale-while-revalidate=86400');
      expect(h.origin).toHaveBeenCalledOnce();
      h.advance(3600 * 1000); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledTimes(2);
      await h.call(h.request(path), { ...h.env, CF_VERSION_METADATA: { id: 'version-two' } });
      expect(h.origin).toHaveBeenCalledTimes(3);
    });

    it('keeps short status answers short and never stores a failure', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => json('public, max-age=0, s-maxage=60'));
      await h.call(h.request(path)); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledOnce();
      h.advance(60 * 1000); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledTimes(2);
      h.origin.mockImplementation(async () => json('private, no-store', 503));
      h.advance(60 * 1000); await h.call(h.request(path)); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledTimes(4);
    });

    it('keeps "none" at five minutes, never stores a public 404 and keeps proof headers on a HIT', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => json('public, max-age=0, s-maxage=300'));
      await h.call(h.request(path)); h.advance(299 * 1000); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledOnce();
      h.advance(1000); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledTimes(2);
      // A hidden stream answers 404 with the route's public miss header.
      h.origin.mockImplementation(async () => json('public, max-age=0, s-maxage=300', 404));
      h.advance(300 * 1000); await h.call(h.request(path)); await h.call(h.request(path));
      expect(h.origin).toHaveBeenCalledTimes(4);
      h.origin.mockImplementation(async () => {
        const response = track();
        response.headers.set('x-subtitle-source', 'object');
        response.headers.set('x-subtitle-payload-sha256', 'a'.repeat(64));
        return response;
      });
      await h.call(h.request(path));
      const hit = await h.call(h.request(path));
      expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(hit.headers.get('x-subtitle-source')).toBe('object');
      expect(hit.headers.get('x-subtitle-payload-sha256')).toBe('a'.repeat(64));
    });

    it("never answers the runner's signed storage verification from cache", async () => {
      const h = harness();
      h.origin.mockImplementation(async () => track());
      await h.call(h.request(path));
      const signed = `${path}?storage_verification=00000000-0000-4000-8000-000000000000`;
      const first = await h.call(h.request(signed));
      await h.call(h.request(signed));
      expect(first.headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.origin).toHaveBeenCalledTimes(3);
      // Other API families and deeper paths stay uncached.
      for (const other of ['/api/subtitles/youtube/a/b', '/api/subtitles/niconico/a', '/api/campaigns/cr-cup-apex-11/state']) {
        expect((await h.call(h.request(other))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      }
    });
  });

  it('fails open on cache outages without repeating origin work', async () => {
    const h = harness();
    h.cache.match.mockRejectedValue(new Error('cache unavailable'));
    h.cache.put.mockRejectedValue(new Error('cache unavailable'));
    expect(await (await h.call()).text()).toBe('public html');
    expect(h.origin).toHaveBeenCalledOnce();
  });

  it('supports a rollback flag and bypasses absent version metadata', async () => {
    const h = harness();
    await h.call(h.request(), { ...h.env, CF_RESPONSE_CACHE_ENABLED: '0' });
    await h.call(h.request(), { ...h.env, CF_VERSION_METADATA: undefined });
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
  });
});

describe('first visits without a locale cookie', () => {
  const stamped = (response) => response.headers.get('set-cookie');
  const originCookie = (h, call) => h.origin.mock.calls[call][0].headers.get('cookie');

  it('renders as the negotiated cookie, stamps it, and shares the returning-visitor entry', async () => {
    const h = harness();
    const english = { 'accept-language': 'en-US,en;q=0.9' };
    const first = await h.call(h.request('/channels', { headers: english }));
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(originCookie(h, 0)).toBe('ts-locale=en');
    expect(stamped(first)).toMatch(/^ts-locale=en; Path=\/; Expires=[^;]+ GMT; Max-Age=31536000; SameSite=lax$/);
    expect(await first.text()).toBe('public html');

    const repeat = await h.call(h.request('/channels', { headers: english }));
    expect(repeat.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(stamped(repeat)).toMatch(/^ts-locale=en; /);
    expect(repeat.headers.get('cache-control')).toContain('no-store');
    const returning = await h.call(h.request('/channels', { headers: { cookie: 'ts-locale=en' } }));
    expect(returning.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(stamped(returning)).toBeNull();
    expect(h.origin).toHaveBeenCalledOnce();
  });

  it.each([
    [undefined, 'zh-Hant'], ['', 'zh-Hant'], ['ja,en;q=0.5', 'ja'], ['zh-CN', 'zh-Hans'],
    ['zh-TW', 'zh-Hant'], ['ko, vi', 'en'], ['*', 'en'], ['en;q=0.1, ja;q=0.9', 'ja'],
  ])('keys Accept-Language %j on locale %s, separately from other locales', async (value, locale) => {
    const h = harness();
    const headers = value === undefined ? {} : { 'accept-language': value };
    await h.call(h.request('/', { headers }));
    expect(originCookie(h, 0)).toBe(`ts-locale=${locale}`);
    const other = locale === 'en' ? 'ja' : 'en';
    await h.call(h.request('/', { headers: { cookie: `ts-locale=${other}` } }));
    const hit = await h.call(h.request('/', { headers: { cookie: `ts-locale=${locale}` } }));
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it('keeps every other cookie the request carried', async () => {
    const h = harness();
    await h.call(h.request('/channels', { headers: { cookie: 'sb-fixture-auth-token=signed-in; ts-theme=dark' } }));
    expect(originCookie(h, 0)).toBe('sb-fixture-auth-token=signed-in; ts-theme=dark; ts-locale=zh-Hant');
  });

  it('stamps the cookie on HEAD, cache outages and responses it refuses to store', async () => {
    const h = harness();
    await h.call(h.request('/channels'));
    const head = await h.call(h.request('/channels', { method: 'HEAD' }));
    expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await head.text()).toBe('');
    expect(stamped(head)).toMatch(/^ts-locale=zh-Hant; /);

    const outage = harness();
    outage.cache.match.mockRejectedValue(new Error('cache unavailable'));
    const served = await outage.call(outage.request('/channels'));
    expect(await served.text()).toBe('public html');
    expect(originCookie(outage, 0)).toBe('ts-locale=zh-Hant');
    expect(stamped(served)).toMatch(/^ts-locale=zh-Hant; /);

    const missing = harness();
    missing.origin.mockResolvedValue(new Response('not found', { status: 404, headers: {
      'content-type': 'text/html', 'vercel-cdn-cache-control': 'public, s-maxage=60',
      'set-cookie': 'other=value; Path=/',
    } }));
    const notFound = await missing.call(missing.request('/channel/unknown'));
    expect(notFound.status).toBe(404);
    expect(missing.cache.put).not.toHaveBeenCalled();
    expect(notFound.headers.getSetCookie()).toEqual([
      'other=value; Path=/', expect.stringMatching(/^ts-locale=zh-Hant; /),
    ]);
  });

  it('never adds a second locale cookie when the application already set one', async () => {
    const h = harness();
    h.origin.mockResolvedValue(new Response('html', { headers: {
      'content-type': 'text/html', 'set-cookie': 'ts-locale=ja; Path=/',
    } }));
    const response = await h.call(h.request('/channels'));
    expect(response.headers.getSetCookie()).toEqual(['ts-locale=ja; Path=/']);
  });

  it('leaves explicit-locale URLs, returning visitors and disabled caches to middleware', async () => {
    const h = harness();
    for (const req of [h.request('/en/channels'), h.request('/channels', { headers: { cookie: 'ts-locale=ja' } })]) {
      const response = await h.call(req);
      expect(stamped(response)).toBeNull();
    }
    expect(originCookie(h, 0)).toBeNull();
    expect(originCookie(h, 1)).toBe('ts-locale=ja');
    for (const env of [{ ...h.env, CF_RESPONSE_CACHE_ENABLED: '0' }, { ...h.env, CF_VERSION_METADATA: undefined }]) {
      const response = await h.call(h.request('/channels'), env);
      expect(response.headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(stamped(response)).toBeNull();
      expect(h.origin.mock.calls.at(-1)[0].headers.get('cookie')).toBeNull();
    }
  });

  it.each(['/watch/youtube/id', '/clips', '/music', '/settings', '/channels?unrecognized=value'])(
    'does not touch uncacheable first visit %s', async (path) => {
      const h = harness();
      const response = await h.call(h.request(path));
      expect(originCookie(h, 0)).toBeNull();
      expect(stamped(response)).toBeNull();
      expect(h.cache.match).not.toHaveBeenCalled();
    },
  );
});

// Sequential: one test here swaps RegExp.prototype.exec while it runs.
describe.sequential('HTML-limited bots keep Next\'s blocking-metadata representation', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
  const twitterbot = 'Twitterbot/1.0';
  const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const ua = (value, extra = {}) => ({ headers: { 'user-agent': value, ...extra } });
  const originUA = (h, call) => h.origin.mock.calls[call][0].headers.get('user-agent');
  // The installed patch leaves one run pinned by `^`, tried only once.
  // Permit that exact form while still rejecting any unanchored run.
  const unanchoredRun = (source) => /[+*]|\{\d+,\}/.test(source.replace('(?:^[\\w-]+|[\\w-])', '[\\w-]'));
  let firstSeenSerial = 0;

  it.each([
    ['browser first', [chrome, twitterbot]], ['bot first', [twitterbot, chrome]],
  ])('never serves one to the other (%s)', async (_order, [first, second]) => {
    for (const path of ['/channel/fixture', '/en/channels']) {
      const h = harness();
      expect((await h.call(h.request(path, ua(first)))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(path, ua(second)))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect([originUA(h, 0), originUA(h, 1)]).toEqual([first, second]);
      for (const agent of [first, second]) {
        expect((await h.call(h.request(path, ua(agent)))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      }
      expect(h.origin).toHaveBeenCalledTimes(2);
    }
  });

  it('shares entries within a representation, across bots, cookies and Googlebot', async () => {
    const h = harness();
    await h.call(h.request('/channels', ua(twitterbot)));
    for (const req of [
      h.request('/channels', ua('Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)')),
      h.request('/channels', ua('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)', { cookie: 'ts-locale=zh-Hant' })),
    ]) expect((await h.call(req)).headers.get('x-vspodex-response-cache')).toBe('HIT');
    await h.call(h.request('/channels', ua(chrome)));
    for (const req of [h.request('/channels', ua(googlebot)), h.request('/channels'), h.request('/channels', ua(''))]) {
      expect((await h.call(req)).headers.get('x-vspodex-response-cache')).toBe('HIT');
    }
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it.each([
    [twitterbot, 'blocking'], ['facebookexternalhit/1.1', 'blocking'], ['Mozilla/5.0 (compatible; bingbot/2.0)', 'blocking'],
    ['WhatsApp/2.23', 'blocking'], ['Mediapartners-Google', 'blocking'],
    [googlebot, 'streaming'], [chrome, 'streaming'], ['curl/8.7.1', 'streaming'],
  ])('classifies %s exactly as Next does (%s)', async (agent, expected) => {
    const { shouldServeStreamingMetadata } = await import('next/dist/server/lib/streaming-metadata.js');
    expect(shouldServeStreamingMetadata(agent, undefined) ? 'streaming' : 'blocking').toBe(expected);
    expect(htmlRepresentation(agent)).toBe(expected);
    const h = harness();
    await h.call(h.request('/en/channels', ua(agent)));
    expect(new URL(h.cache.put.mock.calls[0][0].url).pathname).toContain(`/en/${expected}/en/channels`);
  });

  it('mirrors Next with only unanchored unbounded runs shortened', async () => {
    const { HTML_LIMITED_BOT_UA_RE } = await import('next/dist/shared/lib/router/utils/html-bots.js');
    const source = HTML_LIMITED_BOT_LINEAR_RE.source;
    expect(unanchoredRun(source)).toBe(false);
    expect(source).toBe(HTML_LIMITED_BOT_UA_RE.source
      .replace('[\\w-]+-Google', '[\\w-]-Google').replace('Google-[\\w-]+', 'Google-[\\w-]'));
    expect(HTML_LIMITED_BOT_LINEAR_RE.flags).toBe(HTML_LIMITED_BOT_UA_RE.flags);
  });

  it('agrees with Next on edge cases and a seeded fuzz corpus', async () => {
    const { shouldServeStreamingMetadata } = await import('next/dist/server/lib/streaming-metadata.js');
    const next = (value) => (!value || shouldServeStreamingMetadata(value, undefined) ? 'streaming' : 'blocking');
    const tokens = ['-Google', 'Google-', 'google-', '-GOOGLE', 'Mediapartners', 'AdsBot', 'Twitterbot', 'Slackbot',
      'bingbot', 'Googlebot', 'Chrome-Lighthouse', 'yandex', 'WhatsApp', 'Yeti', 'Discordbot', 'Mozilla/5.0 ', 'Chrome/140 ',
      '-', '_', ' ', '/', 'a', 'Z', '9', '(', ';', 'googleweblight', 'Inspection', 'Tool'];
    let seed = 20260928;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const corpus = [undefined, null, '', '-Google', 'x-Google', '--Google', ' -Google', 'Google-', 'Google-x', 'Google- ',
      'AdsBot-Google-Mobile', 'Storebot-Google/1.0', 'Google-InspectionTool/1.0', 'GOOGLE-Extended', 'APIs-Google',
      'Mozilla/5.0 (compatible; Googlebot/2.1)', 'Googlebot-Image/1.0', 'Mozilla/5.0 Chrome/140 Safari/537.36',
      `${'a'.repeat(4000)}-Google`, `Google-${'a'.repeat(4000)}`, `Mozilla/5.0 ${'A'.repeat(4000)} Twitterbot/1.0`,
      `Mozilla/5.0 ${'A'.repeat(4000)}`, `${'-'.repeat(4000)}Google`];
    for (let i = 0; i < 3000; i++) {
      corpus.push(Array.from({ length: 1 + random(8) }, () => tokens[random(tokens.length)]).join(''));
    }
    for (const value of corpus) expect([value, htmlRepresentation(value)]).toEqual([value, next(value)]);
  });

  it.each([
    ['/en/channels', {}], ['/channels', { cookie: 'ts-locale=en' }], ['/channels', {}],
  ])('keeps warm HITs cheap for a 100K-character User-Agent on %s %j', async (path, extra) => {
    const h = harness();
    const long = `Mozilla/5.0 ${'A'.repeat(100_000)}`;
    // A HIT still classifies the User-Agent before its lookup. Next's
    // unpatched pattern backtracks quadratically (seconds here); the audited
    // one scans once (<1 ms). Record what runs on the long value instead of
    // timing it under load: test, match, replace, split and search all reach
    // `exec`. Only the audited linear pattern runs on the long value; any
    // other pattern is recorded and answered as no match, so it fails fast.
    const [miss, warm] = [h.request(path, ua(long, extra)), h.request(path, ua(long, extra))];
    const exec = RegExp.prototype.exec;
    const applied = [];
    const audited = ({ source, flags }) => source === HTML_LIMITED_BOT_LINEAR_RE.source
      && flags === HTML_LIMITED_BOT_LINEAR_RE.flags && !unanchoredRun(source);
    function recordingExec(input) {
      if (String(input).length < 100_000) return exec.call(this, input);
      applied.push({ source: this.source, flags: this.flags, unanchoredRun: unanchoredRun(this.source) });
      return audited(this) ? exec.call(this, input) : null;
    }
    // A timed-out test's await stays pending, so `finally` can run late:
    // also restore when the test ends, never over another test's wrapper.
    const restore = () => { if (RegExp.prototype.exec === recordingExec) RegExp.prototype.exec = exec; };
    onTestFinished(restore);
    RegExp.prototype.exec = recordingExec;
    let hit;
    try {
      await h.call(miss);
      applied.length = 0;
      hit = await h.call(warm);
    } finally {
      restore();
    }
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(h.origin).toHaveBeenCalledOnce();
    expect(applied).toEqual([
      { source: HTML_LIMITED_BOT_LINEAR_RE.source, flags: HTML_LIMITED_BOT_LINEAR_RE.flags, unanchoredRun: false },
    ]);
    // Backstop for UA work that is not a pattern, on a fresh entry warmed by
    // a short UA. Every timed User-Agent is new to the process, so work
    // memoized per UA cannot be primed by an earlier request. Ten rounds
    // alternate a short control with a long UA on the same entry; keeping the
    // fastest of each makes an occasional pause less likely to decide the
    // result. This HIT takes ~0.4 ms; a quadratic scan, ~90 ms.
    const t = harness();
    await t.call(t.request(path, ua('Mozilla/5.0 (warm)', extra)));
    const fastest = { control: Infinity, long: Infinity };
    for (let round = 0; round < 10; round++) {
      const serial = ++firstSeenSerial;
      const agents = { control: `Mozilla/5.0 (control ${serial})`, long: `${long} r${serial}` };
      for (const [name, agent] of Object.entries(agents)) {
        const request = t.request(path, ua(agent, extra));
        const started = performance.now();
        const response = await t.call(request);
        fastest[name] = Math.min(fastest[name], performance.now() - started);
        expect(response.headers.get('x-vspodex-response-cache')).toBe('HIT');
      }
    }
    expect(fastest.long).toBeLessThan(20 * fastest.control + 50);
    expect(t.origin).toHaveBeenCalledOnce();
    for (const botUA of [`${long} Twitterbot/1.0`, `${'a'.repeat(100_000)}-Google`, `Google-${'a'.repeat(100_000)}`]) {
      expect(htmlRepresentation(botUA)).toBe('blocking');
    }
  });

  it('fails if next.config starts customizing the bot list this key mirrors', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(new URL('../next.config.mjs', import.meta.url), 'utf8')).not.toMatch(/htmlLimitedBots/);
  });
});

describe('public stream preview images', () => {
  const base = '/zh-Hant/watch/youtube/fixture-id';
  const control = 'public, max-age=0, s-maxage=600, stale-while-revalidate=86400';
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  function imageHarness(headers = {}, status = 200) {
    const h = harness();
    h.origin.mockImplementation(async () => new Response(png, { status, headers: {
      'content-type': 'image/png', 'cache-control': control, ...headers,
    } }));
    return h;
  }

  it.each([
    ['opengraph-image', 'twitter-image'], ['twitter-image', 'opengraph-image'],
  ])('reuses one render across %s and %s, including different Next content hashes', async (first, second) => {
    const h = imageHarness();
    const miss = await h.call(h.request(`${base}/${first}?70483d7f07cb9d56`));
    expect(miss.headers.get('x-vspodex-response-cache')).toBe('MISS');
    for (const suffix of [second, `${second}?6e0bbb809ba6fd3e`, `${second}?${'f'.repeat(32)}`, first]) {
      const hit = await h.call(h.request(`${base}/${suffix}`, { headers: { cookie: 'sb-fixture-auth-token=signed-in' } }));
      expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(hit.headers.get('cache-control')).toBe(control);
      expect(new Uint8Array(await hit.arrayBuffer())).toEqual(png);
    }
    expect(h.origin).toHaveBeenCalledOnce();
    expect(h.cache.put).toHaveBeenCalledOnce();
    expect(new URL(h.cache.put.mock.calls[0][0].url).search).toBe('');
    // Do not rewrite the origin request; keep Next's normal routing intact.
    expect(h.origin.mock.calls[0][0].url).toContain(`${first}?70483d7f07cb9d56`);
  });

  it('separates streams, platforms, locales, hosts and versions', async () => {
    const h = imageHarness();
    for (const path of [
      `${base}/opengraph-image`, '/en/watch/youtube/fixture-id/opengraph-image',
      '/ja/watch/youtube/fixture-id/opengraph-image', '/zh-Hans/watch/youtube/fixture-id/opengraph-image',
      '/zh-Hant/watch/youtube/other-id/opengraph-image', '/zh-Hant/watch/twitch/fixture-id/opengraph-image',
    ]) {
      await h.call(h.request(path));
      expect((await h.call(h.request(path.replace('opengraph-image', 'twitter-image')))).headers.get('x-vspodex-response-cache')).toBe('HIT');
    }
    await h.call(new Request(`https://staging.vspodex.app${base}/opengraph-image`));
    await h.call(h.request(`${base}/opengraph-image`), { ...h.env, CF_VERSION_METADATA: { id: 'version-two' } });
    expect(h.origin).toHaveBeenCalledTimes(8);
    expect(new Set(h.cache.put.mock.calls.map(([key]) => key.url)).size).toBe(8);
  });

  it.each([600, 20])('expires after %s seconds without extending the origin policy or serving stale', async (ttl) => {
    const h = imageHarness({ 'cache-control': `public, s-maxage=${ttl}` });
    await h.call(h.request(`${base}/opengraph-image`));
    h.advance(ttl * 1000 - 1);
    expect((await h.call(h.request(`${base}/twitter-image`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
    h.advance(1);
    expect((await h.call(h.request(`${base}/twitter-image`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  // Live-data and moderation bound: the card's thumbnail comes from
  // visibility-filtered SQL, so a hidden stream's card must expire within 10
  // minutes (cloudflare_preview_cache_cookie_guard_2026_09_27).
  it('caps cache storage at the 600-second lifetime', async () => {
    const h = imageHarness({ 'cache-control': 'public, s-maxage=86400' });
    await h.call(h.request(`${base}/opengraph-image`));
    h.advance(599_000);
    expect((await h.call(h.request(`${base}/twitter-image`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
    h.advance(1000);
    expect((await h.call(h.request(`${base}/twitter-image`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it.each([
    '/opengraph-image', '/en/opengraph-image', '/watch/youtube/id/opengraph-image',
    '/fr/watch/youtube/id/opengraph-image', '/en/watch/other/id/opengraph-image',
    '/en/watch/youtube/id', '/en/watch/youtube/id/opengraph-image/extra',
    '/en/watch/youtube/id/opengraph-image/', `/en/watch/youtube/${'a'.repeat(129)}/opengraph-image`,
    `${base}/opengraph-image?unknown=value`, `${base}/opengraph-image?${'a'.repeat(16)}=x`,
    `${base}/opengraph-image?${'a'.repeat(16)}&${'b'.repeat(16)}`,
    `${base}/opengraph-image?${'a'.repeat(16)}&${'a'.repeat(16)}`,
    `${base}/opengraph-image?${'a'.repeat(15)}`, `${base}/opengraph-image?${'a'.repeat(33)}`,
  ])('bypasses unaudited image path or query %s', async (path) => {
    const h = imageHarness();
    await h.call(h.request(path));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
  });

  it.each([
    { authorization: 'Bearer fixture' }, { cookie: '__prerender_bypass=draft' },
    { cookie: '__next_preview_data=draft' }, { rsc: '1' }, { 'next-router-state-tree': 'tree' },
    { range: 'bytes=0-4' }, { 'if-none-match': 'etag' }, { 'cache-control': 'no-cache' },
    { 'cache-control': 'no-store' }, { purpose: 'prefetch' },
  ])('keeps request bypasses even when the alias has a cached image: %j', async (headers) => {
    const h = imageHarness();
    await h.call(h.request(`${base}/opengraph-image`));
    h.cache.match.mockClear();
    await h.call(h.request(`${base}/twitter-image`, { headers }));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.origin).toHaveBeenCalledTimes(2);
    expect(h.cache.put).toHaveBeenCalledOnce();
  });

  it.each([
    [200, { 'set-cookie': 'session=private' }], [200, { vary: 'Cookie' }], [200, { vary: '*' }],
    [200, { vary: 'User-Agent' }], [200, { 'content-type': 'text/html' }],
    [200, { 'content-type': 'application/json' }], [200, { 'content-type': 'image/svg+xml' }],
    [200, { 'cache-control': 'private, s-maxage=600' }], [200, { 'cache-control': 'public, no-store, s-maxage=600' }],
    [200, { 'cache-control': 'public, no-cache, s-maxage=600' }], [200, { 'cache-control': 'public, max-age=600' }],
    [302, { location: '/login' }], [404, {}], [500, {}],
  ])('does not cache unsafe image response %s %j', async (status, headers) => {
    const h = imageHarness(headers, status);
    await h.call(h.request(`${base}/opengraph-image`));
    await h.call(h.request(`${base}/twitter-image`));
    expect(h.cache.put).not.toHaveBeenCalled();
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it('serves a bodyless HEAD alias and never fills from HEAD or POST', async () => {
    const h = imageHarness();
    await h.call(h.request(`${base}/opengraph-image`, { method: 'HEAD' }));
    await h.call(h.request(`${base}/opengraph-image`, { method: 'POST', body: 'fixture' }));
    expect(h.cache.put).not.toHaveBeenCalled();
    await h.call(h.request(`${base}/opengraph-image`));
    const head = await h.call(h.request(`${base}/twitter-image`, { method: 'HEAD' }));
    expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await head.text()).toBe('');
    expect(h.origin).toHaveBeenCalledTimes(3);
  });

  it('retains fail-open and rollback without retrying renders', async () => {
    const h = imageHarness();
    h.cache.match.mockRejectedValue(new Error('cache unavailable'));
    h.cache.put.mockRejectedValue(new Error('cache unavailable'));
    expect(new Uint8Array(await (await h.call(h.request(`${base}/opengraph-image`))).arrayBuffer())).toEqual(png);
    expect(h.origin).toHaveBeenCalledOnce();
    h.cache.match.mockClear();
    await h.call(h.request(`${base}/twitter-image`), { ...h.env, CF_RESPONSE_CACHE_ENABLED: '0' });
    expect(h.cache.match).not.toHaveBeenCalled();
  });
});

describe('retired CR Cup routes bypass the response cache', () => {
  it.each([
    '/events/cr-cup-apex-11', '/events/cr-cup-apex-11/watch', '/events/cr-cup-apex-11/watch?team=8',
    '/en/events/cr-cup-apex-11', '/en/events/cr-cup-apex-11/watch?team=8', '/ja/events/cr-cup-apex-11/watch',
  ])('does not cache retired campaign route %s', async (path) => {
    const h = harness();
    await h.call(h.request(path, { headers: { cookie: 'ts-locale=en' } }));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
  });
});

describe('external live snapshots', () => {
  it.each([
    '/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/youtube?x=1',
    '/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/niconico',
    '/api/external-live/not-a-uuid/youtube',
    '/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/youtube/extra',
  ])('never caches the unaudited variant %s', async (path) => {
    const h = harness();
    await h.call(h.request(path));
    expect(h.cache.match).not.toHaveBeenCalled();
    expect(h.cache.put).not.toHaveBeenCalled();
  });

  it('never fills from the interest POST', async () => {
    const h = harness();
    await h.call(h.request('/api/external-live/042d28ac-9bcc-4b23-a4ee-e0ad533109b9/youtube', { method: 'POST' }));
    expect(h.cache.put).not.toHaveBeenCalled();
  });
});

// The category autocomplete vocabulary. Every MISS reaches the search ledger
// on D1; a HIT never reaches the origin, so it never reaches the ledger.
describe('category index', () => {
  const path = '/api/categories/index';
  const index = (sMaxAge = 3600) => new Response('{"games":[]}', { headers: {
    'content-type': 'application/json', 'cache-control': `public, s-maxage=${sMaxAge}, stale-while-revalidate=86400`,
  } });

  it('stores the bare index for an hour and serves HITs without the origin', async () => {
    const h = harness();
    h.origin.mockImplementation(async () => index());
    const first = await h.call(h.request(path));
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    const hit = await h.call(h.request(path, { headers: { cookie: 'ts-locale=ja; sb-fixture-auth-token=signed-in' } }));
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await hit.json()).toEqual({ games: [] });
    expect(h.origin).toHaveBeenCalledOnce();
    h.advance(3_599_000); await h.call(h.request(path));
    expect(h.origin).toHaveBeenCalledOnce();
    h.advance(1_000); await h.call(h.request(path));
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it('never stores longer than the route asks', async () => {
    const h = harness();
    h.origin.mockImplementation(async () => index(300));
    await h.call(h.request(path));
    h.advance(300_000); await h.call(h.request(path));
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it.each([`${path}?x=1`, `${path}?games=all`, `${path}/`, '/api/categories/index2'])('bypasses %s', async (variant) => {
    const h = harness();
    h.origin.mockImplementation(async () => index());
    await h.call(h.request(variant)); await h.call(h.request(variant));
    expect(h.cache.put).not.toHaveBeenCalled();
    expect(h.origin).toHaveBeenCalledTimes(2);
  });
});

// The category directory. Only the bare page is stored; on D1 every request
// that reaches the origin is admitted by the search ledger as class
// `category` (search-budget.ts), which is what bounds its cost, not this cache.
describe('category directory', () => {
  it('stores the bare directory for 60 seconds and serves HITs without the origin', async () => {
    const h = harness();
    for (const path of ['/category', '/ja/category']) {
      expect((await h.call(h.request(path, { headers: { cookie: 'ts-locale=ja' } }))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(path, { headers: { cookie: 'ts-locale=ja; sb-fixture-auth-token=signed-in' } }))).headers.get('x-vspodex-response-cache')).toBe('HIT');
    }
    expect(h.origin).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['/category?x=1', {}], ['/category?utm_source=feed', {}], ['/category?game=', {}], ['/zh-Hans/category', {}],
    ['/category', { headers: { 'cache-control': 'no-cache' } }], ['/category', { headers: { rsc: '1' } }],
    ['/category', { headers: { 'if-none-match': '"x"' } }], ['/category', { headers: { cookie: 'ts-locale=xx' } }],
    ['/category', { method: 'POST' }],
  ])('sends every %s %j to the origin', async (path, init) => {
    const h = harness();
    await h.call(h.request(path, init)); await h.call(h.request(path, init));
    expect(h.origin).toHaveBeenCalledTimes(2);
    expect(h.cache.put).not.toHaveBeenCalled();
  });
});

// A D1 /category render the search budget refuses part-way (PR #1372 round 1).
// The loading shell has already gone out as a cacheable 200 when a read
// reaches the request's ceiling; the store's next gate throws and Next writes
// the error (or the page's busy notice) into that same body. Failure mode:
// the body is stored under the ordinary key and served as a HIT until it
// expires. Expected: the origin can withhold its response at any point before
// the body's last byte (native-backend.ts does so at the body end), a withheld
// response is never put, and the next visitor reaches the origin. A response
// nobody withholds is stored exactly as before.
describe('a response its origin withholds', () => {
  const pageHeaders = {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate',
    'vercel-cdn-cache-control': 'public, s-maxage=60',
  };
  /** One chunk per pull; a function step runs when its chunk is read. */
  const streamed = (steps) => new Response(new ReadableStream({
    pull(controller) {
      const step = steps.shift();
      if (step === undefined) controller.close();
      else controller.enqueue(new TextEncoder().encode(typeof step === 'function' ? step() : step));
    },
  }), { headers: pageHeaders });
  const visit = (h) => h.call(h.request('/category', { headers: { cookie: 'ts-locale=ja' } }));

  it('is never stored when withheld mid-body, after its headers; the next visitor reaches the origin', async () => {
    const h = harness();
    h.origin.mockImplementationOnce(async (_request, _env, _ctx, withhold) =>
      streamed(['<html>shell;', () => { withhold?.(); return 'error;'; }, '</html>']));
    const refused = await visit(h);
    expect(refused.status).toBe(200);
    expect(await refused.text()).toBe('<html>shell;error;</html>');
    const next = await visit(h);
    expect(next.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await next.text()).toBe('public html');
    expect(h.origin).toHaveBeenCalledTimes(2);
    // The good render after it is stored as usual.
    const hit = await visit(h);
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await hit.text()).toBe('public html');
    expect(h.origin).toHaveBeenCalledTimes(2);
    expect(h.cache.put).toHaveBeenCalledOnce();
  });

  it('is never stored when withheld before the response is returned', async () => {
    const h = harness();
    h.origin.mockImplementationOnce(async (_request, _env, _ctx, withhold) => {
      withhold?.();
      return new Response('<html>busy</html>', { headers: pageHeaders });
    });
    await visit(h);
    const next = await visit(h);
    expect(next.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(h.origin).toHaveBeenCalledTimes(2);
    expect(h.cache.put).toHaveBeenCalledOnce();
  });

  it('stores a streamed response nobody withholds whole, the first time', async () => {
    const h = harness();
    h.origin.mockImplementationOnce(async () => streamed(['<html>shell;', 'wall;', '</html>']));
    const first = await visit(h);
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await first.text()).toBe('<html>shell;wall;</html>');
    const hit = await visit(h);
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await hit.text()).toBe('<html>shell;wall;</html>');
    expect(h.origin).toHaveBeenCalledOnce();
  });
});

// Failure modes for the 10 newly cached public read routes:
// 1. Workers ignores route Cache-Control s-maxage unless response-cache.mjs lists the route.
// 2. Arbitrary/unknown/duplicate query strings would fragment or explode the cache keyspace.
// 3. /feed.xml varies by locale: caching without locale isolation would poison other locales.
// 4. /channel/[slug]/schedule.ics returns text/calendar and /feed.xml returns application/rss+xml.
describe('newly cached public API, RSS, and iCalendar read routes', () => {
  const jsonResponse = (body, sMaxAge, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=0, s-maxage=${sMaxAge}` },
  });

  describe('/api/subtitles/queue', () => {
    it('caches bare and ?v=2 with dynamic busy (60s) and idle (300s) TTLs and rejects other queries', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ items: [{ stage: 'asr' }], total: 1 }, 60));
      expect((await h.call(h.request('/api/subtitles/queue?v=2'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/api/subtitles/queue?v=2'))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      h.advance(60_000);
      h.origin.mockImplementation(async () => jsonResponse({ items: [], total: 0 }, 300));
      expect((await h.call(h.request('/api/subtitles/queue?v=2'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      h.advance(299_000);
      expect((await h.call(h.request('/api/subtitles/queue?v=2'))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      h.advance(1_000);
      expect((await h.call(h.request('/api/subtitles/queue?v=2'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      // Bare path is also cached.
      expect((await h.call(h.request('/api/subtitles/queue'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/api/subtitles/queue'))).headers.get('x-vspodex-response-cache')).toBe('HIT');

      for (const bad of ['/api/subtitles/queue?v=3', '/api/subtitles/queue?v=2&v=2', '/api/subtitles/queue?v=2&x=1', '/api/subtitles/queue?x=1', '/api/subtitles/queue/extra']) {
        expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache'), bad).toBe('BYPASS');
      }
    });
  });

  describe('/api/youtube/comments/[videoId]', () => {
    const video = '/api/youtube/comments/abcdefghijk';
    const validCursor = `eyJ2aWRlbyI6ImFiY2RlZmdoaWprIn0.${'a'.repeat(43)}`;

    it('caches canonical order/cursor combinations for 300s and shares equivalent keys', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ state: 'ok', comments: [] }, 300));

      // Bare and ?order=relevance map to the same canonical key.
      expect((await h.call(h.request(video))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`${video}?order=relevance`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(1);

      // ?order=time gets its own entry.
      expect((await h.call(h.request(`${video}?order=time`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`${video}?order=time`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(2);

      // ?order=time&cursor=... and ?cursor=...&order=time share one canonical key.
      expect((await h.call(h.request(`${video}?order=time&cursor=${validCursor}`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`${video}?cursor=${validCursor}&order=time`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(3);

      // Absent order with cursor matches order=relevance with the same cursor.
      expect((await h.call(h.request(`${video}?cursor=${validCursor}`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`${video}?order=relevance&cursor=${validCursor}`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(4);

      h.advance(300_000);
      expect((await h.call(h.request(video))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    });

    it.each([
      '/api/youtube/comments/short',
      '/api/youtube/comments/toolongvideoid123',
      `${video}?sort=time`,
      `${video}?pageToken=abc`,
      `${video}?order=popular`,
      `${video}?order=`,
      `${video}?order=time&order=time`,
      `${video}?order=relevance&extra=1`,
      `${video}?cursor=`,
      `${video}?cursor=not-signed`,
      `${video}?cursor=body.shortmac`,
      `${video}?cursor=${'a'.repeat(2360)}.${'b'.repeat(43)}`,
      `${video}?cursor=${validCursor}&cursor=${validCursor}`,
    ])('bypasses invalid or unbounded comments URL %s', async (bad) => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ state: 'ok', comments: [] }, 300));
      expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.match).not.toHaveBeenCalled();
    });
  });

  describe('/api/streams/[streamId]/collaborators', () => {
    const id = '042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
    const rev = '0123456789abcdef0123456789abcdef';

    it('caches bare and valid ?revision= for 60s, sharing UUID case variants', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ streamId: id, chips: [] }, 60));

      expect((await h.call(h.request(`/api/streams/${id}/collaborators`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`/api/streams/${id.toUpperCase()}/collaborators`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect((await h.call(h.request(`/api/streams/${id}/collaborators?revision=${rev}`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request(`/api/streams/${id}/collaborators?revision=${rev}`))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(2);
      h.advance(60_000);
      expect((await h.call(h.request(`/api/streams/${id}/collaborators`))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    });

    it.each([
      '/api/streams/not-a-uuid/collaborators',
      `/api/streams/${id}/collaborators?revision=`,
      `/api/streams/${id}/collaborators?revision=ABCDEF0123456789ABCDEF0123456789`,
      `/api/streams/${id}/collaborators?revision=short`,
      `/api/streams/${id}/collaborators?revision=${rev}&revision=${rev}`,
      `/api/streams/${id}/collaborators?revision=${rev}&x=1`,
      `/api/streams/${id}/collaborators?x=1`,
    ])('bypasses unaudited collaborators request %s', async (bad) => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ streamId: id }, 60));
      expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.match).not.toHaveBeenCalled();
    });
  });

  describe('/api/chat/activity', () => {
    it('caches bounded slug/initial/scope combinations for 900s and canonicalizes default scope', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ channels: [] }, 900));

      expect((await h.call(h.request('/api/chat/activity'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/api/chat/activity?scope=others'))).headers.get('x-vspodex-response-cache')).toBe('HIT');

      expect((await h.call(h.request('/api/chat/activity?slug=kaga-sumire&scope=own'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/api/chat/activity?scope=own&slug=kaga-sumire'))).headers.get('x-vspodex-response-cache')).toBe('HIT');

      expect((await h.call(h.request('/api/chat/activity?initial=kaga-sumire'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/api/chat/activity?initial=kaga-sumire&scope=others'))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(h.origin).toHaveBeenCalledTimes(3);

      h.advance(900_000);
      expect((await h.call(h.request('/api/chat/activity'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    });

    it('never caches 302 unknown-initial redirects or 404 unknown-slug responses', async () => {
      const h = harness();
      h.origin.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/api/chat/activity', 'cache-control': 'public, max-age=0, s-maxage=3600' } }));
      h.origin.mockResolvedValueOnce(jsonResponse({ error: 'not_found' }, 3600, 404));
      await h.call(h.request('/api/chat/activity?initial=nobody-here'));
      await h.call(h.request('/api/chat/activity?slug=nobody-here'));
      expect(h.cache.put).not.toHaveBeenCalled();
    });

    it.each([
      '/api/chat/activity?slug=a&initial=b',
      '/api/chat/activity?slug=a&burst=1',
      '/api/chat/activity?slug=Bad_Slug',
      '/api/chat/activity?slug=',
      '/api/chat/activity?initial=',
      '/api/chat/activity?scope=',
      '/api/chat/activity?scope=all',
      '/api/chat/activity?slug=a&slug=b',
      '/api/chat/activity?scope=own&scope=own',
      `/api/chat/activity?slug=${'a'.repeat(65)}`,
    ])('bypasses invalid chat activity query %s', async (bad) => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({ channels: [] }, 900));
      expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.match).not.toHaveBeenCalled();
    });
  });

  describe('bare public JSON indexes and live snapshots', () => {
    it.each([
      '/api/streams/live?x=1',
      '/api/streams/live-guests?x=1',
      '/api/channels/index?x=1',
      '/api/songs/index?x=1',
    ])('bypasses query variants on bare JSON route %s', async (bad) => {
      const h = harness();
      h.origin.mockImplementation(async () => jsonResponse({}, 300));
      expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.match).not.toHaveBeenCalled();
    });
  });

  describe('/feed.xml', () => {
    const rss = (type = 'application/rss+xml; charset=utf-8', sMaxAge = 300) => new Response('<rss/>', {
      headers: { 'content-type': type, 'cache-control': `public, max-age=300, s-maxage=${sMaxAge}, stale-while-revalidate=600` },
    });

    it('caches RSS XML per locale without stamping Set-Cookie, and accepts application/xml', async () => {
      const h = harness();
      h.origin.mockImplementation(async (req) => new Response(`<rss locale="${req.headers.get('cookie')}"/>`, {
        headers: { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=300' },
      }));

      const jaFirst = await h.call(h.request('/feed.xml', { headers: { 'accept-language': 'ja' } }));
      expect(jaFirst.headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect(jaFirst.headers.get('set-cookie')).toBeNull();
      expect(await jaFirst.text()).toBe('<rss locale="ts-locale=ja"/>');

      // Returning visitor with ts-locale=ja shares the entry; en gets its own entry.
      const jaHit = await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=ja' } }));
      expect(jaHit.headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(jaHit.headers.get('set-cookie')).toBeNull();

      const enMiss = await h.call(h.request('/feed.xml', { headers: { 'accept-language': 'en-US' } }));
      expect(enMiss.headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect(await enMiss.text()).toBe('<rss locale="ts-locale=en"/>');
      expect(h.origin).toHaveBeenCalledTimes(2);

      // application/xml is also accepted; text/html is rejected.
      h.advance(300_000);
      h.origin.mockImplementationOnce(async () => rss('application/xml; charset=utf-8'));
      expect((await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=ja' } }))).headers.get('x-vspodex-response-cache')).toBe('MISS');
      expect((await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=ja' } }))).headers.get('x-vspodex-response-cache')).toBe('HIT');

      h.advance(300_000);
      h.origin.mockImplementationOnce(async () => rss('text/html; charset=utf-8'));
      expect((await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=ja' } }))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
    });

    it('bypasses queries and malformed locale cookies on /feed.xml', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => rss());
      expect((await h.call(h.request('/feed.xml?x=1'))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect((await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=xx' } }))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect((await h.call(h.request('/feed.xml', { headers: { cookie: 'ts-locale=ja; ts-locale=en' } }))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.match).not.toHaveBeenCalled();
    });
  });

  describe('/channel/[slug]/schedule.ics', () => {
    const ics = (type = 'text/calendar; charset=utf-8', status = 200) => new Response('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', {
      status,
      headers: { 'content-type': type, 'cache-control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=7200' },
    });

    it('caches text/calendar for 3600s and shares one entry across unprefixed and localized paths', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => ics());

      const first = await h.call(h.request('/channel/kaga-sumire/schedule.ics'));
      expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
      for (const alias of ['/ja/channel/kaga-sumire/schedule.ics', '/en/channel/kaga-sumire/schedule.ics', '/zh-Hant/channel/kaga-sumire/schedule.ics']) {
        const hit = await h.call(h.request(alias));
        expect(hit.headers.get('x-vspodex-response-cache'), alias).toBe('HIT');
      }
      const head = await h.call(h.request('/channel/kaga-sumire/schedule.ics', { method: 'HEAD' }));
      expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
      expect(await head.text()).toBe('');
      expect(h.origin).toHaveBeenCalledTimes(1);

      h.advance(3_599_000);
      expect((await h.call(h.request('/channel/kaga-sumire/schedule.ics'))).headers.get('x-vspodex-response-cache')).toBe('HIT');
      h.advance(1_000);
      expect((await h.call(h.request('/channel/kaga-sumire/schedule.ics'))).headers.get('x-vspodex-response-cache')).toBe('MISS');
    });

    it('bypasses invalid slugs, queries, non-calendar MIME, and 404 responses', async () => {
      const h = harness();
      h.origin.mockImplementation(async () => ics());
      for (const bad of [
        '/channel/kaga-sumire/schedule.ics?x=1',
        '/channel/Bad_Slug/schedule.ics',
        '/fr/channel/kaga-sumire/schedule.ics',
        '/channel/kaga-sumire/schedule.ics/extra',
        '/schedule.ics',
      ]) {
        expect((await h.call(h.request(bad))).headers.get('x-vspodex-response-cache'), bad).toBe('BYPASS');
      }
      expect(h.cache.match).not.toHaveBeenCalled();

      h.origin.mockImplementationOnce(async () => ics('text/plain', 404));
      expect((await h.call(h.request('/channel/unknown-slug/schedule.ics'))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      h.origin.mockImplementationOnce(async () => ics('text/html; charset=utf-8', 200));
      expect((await h.call(h.request('/channel/kaga-sumire/schedule.ics'))).headers.get('x-vspodex-response-cache')).toBe('BYPASS');
      expect(h.cache.put).not.toHaveBeenCalled();
    });
  });
});
