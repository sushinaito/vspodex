// @vitest-environment node
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  SEARCH_CLASSES,
  chargeFor,
  classifySearchRequest,
  cleanIpHeaders,
  clientKey,
  createSearchBudget,
  ipPrefix,
  ladderLimits,
  searchBudgetCaps,
  staticBusy,
  type SearchBudgetEnv,
  type WebSearchAdmission,
} from './search-budget';
import { shouldFetchTypeahead } from '../lib/search/typeahead-min';

const classify = (path: string, init?: RequestInit) =>
  classifySearchRequest(new Request(`https://www.vspodex.app${path}`, init));
const q = (value: string) => encodeURIComponent(value);
const cls = (path: string, init?: RequestInit) => {
  const result = classify(path, init);
  return result.kind === 'search' ? result.cls : result.kind;
};

describe('search request classification', () => {
  it.each([
    ['/search?q=apex', 'page-all'],
    ['/ja/search?q=apex', 'page-all'],
    ['/en/search?q=apex', 'page-all'],
    ['/zh-Hant/search?q=apex', 'page-all'],
    ['/zh-Hans/search?q=apex', 'page-all'],
    ['/xx/search?q=apex', 'page-all'],
    ['/search?q=apex&_rsc=abc123', 'page-all'],
    ['/search?q=%20apex%20', 'page-all'],
    ['/search?q=apex&q=', 'page-all'],
    ['/search?q=' + 'a'.repeat(300), 'page-all'],
    ['/search?q=' + q('a'.repeat(99) + '😀'), 'page-all'],
    ['/search?q=' + q('İ'), 'page-all'],
    ['/search?q=apex&tab=all', 'page-all'],
    ['/search?q=apex&tab=bogus', 'page-all'],
    ['/search?q=apex&tab=', 'page-all'],
    ['/search?q=apex&tab=archive', 'page-tab'],
    ['/search?q=apex&tab=archive&page=2', 'page-tab'],
    ['/search?q=apex&tab=songs', 'page-tab'],
    ['/search?q=apex&tab=archive&tab=all', 'page-tab'],
    ['/search?q=apex&tab=all&tab=archive', 'page-all'],
    ['/api/search?q=apex', 'suggest'],
    ['/api/search?q=abc', 'suggest'],
    ['/api/search?q=' + q('😀😀😀'), 'suggest'],
    ['/api/search?q=ab', 'suggest-short'],
    ['/api/search?q=a', 'suggest-short'],
    ['/api/search?q=' + q('😀😀'), 'suggest-short'],
    ['/api/search?q=' + q('İ'), 'suggest-short'],
    ['/api/search?q=%20a%20', 'suggest-short'],
    ['/api/command-palette/search?q=apex', 'palette'],
    ['/api/command-palette/search?q=ab', 'palette-short'],
    ['/api/command-palette/search?q=' + q('猫'), 'palette-short'],
    ['/api/categories/index', 'index'],
    ['/api/categories/index?x=1', 'index'],
    // The category directory renders the same wall for every query, so every
    // variant that reaches the origin is a render.
    ['/category', 'category'],
    ['/ja/category', 'category'],
    ['/en/category', 'category'],
    ['/zh-Hant/category', 'category'],
    ['/zh-Hans/category', 'category'],
    ['/xx/category', 'category'],
    ['/api/category', 'category'],
    ['/category?x=1', 'category'],
    ['/category?utm_source=feed&fbclid=abc', 'category'],
    ['/category?page=2', 'category'],
    ['/category?_rsc=abc123', 'category'],
    // An empty game is the directory, not the legacy browse redirect.
    ['/category?game=', 'category'],
    ['/category?game=%20', 'category'],
    ['/ja/category?game=', 'category'],
    // Middleware redirects only a real locale prefix.
    ['/xx/category?game=apex', 'category'],
  ])('%s is %s', (path, expected) => {
    expect(cls(path)).toBe(expected);
  });

  it.each([
    '/search', '/search?q=', '/search?q=%20%20', '/search?q=&q=apex', '/search?tab=archive',
    '/ja/search?q=', '/searchx?q=apex', '/Search?q=apex', '/a/b/search?q=apex', '/search/x?q=apex',
    // OpenNext answers a trailing slash with a 308 to /search before any render.
    '/search/?q=apex', '/ja/search/?q=apex',
    '/api/search', '/api/search?q=', '/api/search?q=%20', '/api/search/other?q=apex',
    '/api/command-palette/search', '/api/command-palette/search?q=', '/api/command-palette/search?q=%20',
    '/channels', '/api/channels/index', '/api/categories', '/watch/youtube/x',
    // OpenNext 308s a trailing slash before middleware or render.
    '/category/', '/ja/category/', '/categoryx', '/Category', '/a/b/category', '/category/x',
    // Middleware 308s a non-empty game to /streams before any render.
    '/category?game=apex', '/ja/category?game=apex', '/zh-Hans/category?game=apex', '/category?game=apex&page=3',
  ])('%s is exempt', (path) => {
    expect(classify(path)).toEqual({ kind: 'exempt' });
  });

  it.each(['GET', 'HEAD', 'POST', 'PUT'])('matches %s, not only GET', (method) => {
    expect(cls('/search?q=apex', { method })).toBe('page-all');
    expect(cls('/api/search?q=apex', { method })).toBe('suggest');
    expect(cls('/category', { method })).toBe('category');
  });

  it('exempts only the auto prefetch Next renders down to loading.tsx', () => {
    const prefetch = { rsc: '1', 'next-router-prefetch': '1' };
    expect(classify('/category', { headers: prefetch })).toEqual({ kind: 'exempt' });
    expect(classify('/ja/category?_rsc=abc123', { headers: prefetch })).toEqual({ kind: 'exempt' });
    expect(classify('/category', { headers: { ...prefetch, 'next-router-segment-prefetch': '/_tree' } })).toEqual({ kind: 'exempt' });
    // A navigation, a full prefetch, a runtime prefetch or a header Next does
    // not read as a prefetch renders the page.
    for (const headers of [
      { rsc: '1' }, { 'next-router-prefetch': '1' }, { rsc: '1', 'next-router-prefetch': '2' },
      { rsc: '1', 'next-router-prefetch': '3' }, { rsc: 'true', 'next-router-prefetch': '1' },
      { purpose: 'prefetch' }, { 'sec-purpose': 'prefetch' },
    ] as Record<string, string>[]) {
      expect(cls('/category', { headers }), JSON.stringify(headers)).toBe('category');
    }
    // The exemption is the directory's alone.
    expect(cls('/search?q=apex', { headers: prefetch })).toBe('page-all');
    expect(cls('/api/categories/index', { headers: prefetch })).toBe('index');
  });

  it('exempts a server action, which Next posts to the page the viewer is on', () => {
    const action = { method: 'POST', headers: { 'next-action': '7f00aa', 'content-type': 'text/plain;charset=UTF-8' } };
    for (const path of ['/category', '/ja/category', '/zh-Hans/category?x=1', '/search?q=apex', '/ja/search?q=apex&tab=archive', '/search?q=a%00b']) {
      expect(classify(path, action), path).toEqual({ kind: 'exempt' });
    }
    // Next reads any next-action value on a POST as a fetch action; an unknown id is a 404 with no render.
    expect(classify('/category', { method: 'POST', headers: { 'next-action': '' } })).toEqual({ kind: 'exempt' });
    // The header on another method, or a POST without it (a form action answered with HTML), renders the page.
    expect(cls('/category', { headers: { 'next-action': '7f00aa' } })).toBe('category');
    expect(cls('/search?q=apex', { headers: { 'next-action': '7f00aa' } })).toBe('page-all');
    expect(cls('/category', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x' } })).toBe('category');
    expect(cls('/search?q=apex', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x' } })).toBe('page-all');
    // The APIs are route handlers, which take no actions.
    expect(cls('/api/search?q=apex', action)).toBe('suggest');
    expect(cls('/api/command-palette/search?q=apex', action)).toBe('palette');
    expect(cls('/api/categories/index', action)).toBe('index');
  });

  it('carries the class reservation, floor, ladder and surface', () => {
    expect(classify('/search?q=apex')).toEqual({ kind: 'search', cls: 'page-all', reserve: 6_000_000, floor: 500_000, ladderPct: 100, surface: 'html' });
    expect(classify('/search?q=apex&tab=clips')).toEqual({ kind: 'search', cls: 'page-tab', reserve: 3_000_000, floor: 500_000, ladderPct: 100, surface: 'html' });
    expect(classify('/api/search?q=apex')).toEqual({ kind: 'search', cls: 'suggest', reserve: 2_500_000, floor: 50_000, ladderPct: 60, surface: 'json' });
    expect(classify('/api/search?q=ap')).toEqual({ kind: 'search', cls: 'suggest-short', reserve: 3_000_000, floor: 50_000, ladderPct: 60, surface: 'json' });
    expect(classify('/api/command-palette/search?q=apex')).toEqual({ kind: 'search', cls: 'palette', reserve: 1_500_000, floor: 50_000, ladderPct: 100, surface: 'json' });
    expect(classify('/api/command-palette/search?q=ap')).toEqual({ kind: 'search', cls: 'palette-short', reserve: 3_000_000, floor: 50_000, ladderPct: 60, surface: 'json' });
    expect(classify('/api/categories/index')).toEqual({ kind: 'search', cls: 'index', reserve: 150_000, floor: 50_000, ladderPct: 100, surface: 'json' });
    expect(classify('/category')).toEqual({ kind: 'search', cls: 'category', reserve: 300_000, floor: 50_000, ladderPct: 100, surface: 'html' });
    // Typeahead stops at 60% of the global windows; everything else at 100%.
    expect(Object.fromEntries(Object.entries(SEARCH_CLASSES).map(([name, c]) => [name, c.ladderPct]))).toEqual({
      'page-all': 100, 'page-tab': 100, suggest: 60, 'suggest-short': 60, palette: 100, 'palette-short': 60, index: 100, category: 100,
    });
  });
});

describe('zero-cost input checks', () => {
  it('rejects an API q longer than 64 code points in the route shape, after trimming', () => {
    expect(cls('/api/search?q=' + 'a'.repeat(64))).toBe('suggest');
    expect(cls('/api/search?q=' + q(' ' + 'a'.repeat(64) + ' '))).toBe('suggest');
    expect(cls('/api/search?q=' + q('😀'.repeat(64)))).toBe('suggest');
    expect(classify('/api/search?q=' + 'a'.repeat(65))).toEqual({ kind: 'reject', status: 400, surface: 'json', body: { streams: [], error: 'query_too_long' } });
    expect(classify('/api/search?q=' + q('😀'.repeat(65)))).toMatchObject({ kind: 'reject', status: 400 });
    expect(classify('/api/command-palette/search?q=' + 'a'.repeat(65))).toEqual({ kind: 'reject', status: 400, surface: 'json', body: { channels: [], streams: [], error: 'query_too_long' } });
    // The page keeps its own 100-unit slice; long page queries are not rejected.
    expect(cls('/search?q=' + 'a'.repeat(65))).toBe('page-all');
  });

  it('rejects NUL on the page and both APIs', () => {
    expect(classify('/api/search?q=a%00b')).toEqual({ kind: 'reject', status: 400, surface: 'json', body: { streams: [], error: 'invalid_query' } });
    expect(classify('/api/command-palette/search?q=%00')).toEqual({ kind: 'reject', status: 400, surface: 'json', body: { channels: [], streams: [], error: 'invalid_query' } });
    expect(classify('/search?q=a%00b')).toMatchObject({ kind: 'reject', status: 400, surface: 'html' });
    expect(classify('/ja/search?q=%00')).toMatchObject({ kind: 'reject', status: 400, surface: 'html' });
  });
});

describe('client key', () => {
  const env = { SEARCH_BUDGET_KEY: 'fixture-secret' };
  const at = Date.UTC(2026, 9, 2, 12);
  const req = (headers: Record<string, string>) => new Request('https://www.vspodex.app/search?q=a', { headers });
  const key = (headers: Record<string, string>, now = at, e: { SEARCH_BUDGET_KEY?: string } = env) => clientKey(req(headers), e, now);

  it('is a daily HMAC of the masked cf-connecting-ip, cut to 32 hex', async () => {
    const expected = createHmac('sha256', 'fixture-secret').update('2026-10-02|192.0.2.1').digest('hex').slice(0, 32);
    expect(await key({ 'cf-connecting-ip': '192.0.2.1' })).toBe(expected);
    expect(await key({ 'cf-connecting-ip': '192.0.2.1' })).toMatch(/^[0-9a-f]{32}$/);
  });

  it('ignores client-supplied forwarding headers (F7)', async () => {
    const base = await key({ 'cf-connecting-ip': '192.0.2.1' });
    for (const spoof of ['x-forwarded-for', 'x-vercel-forwarded-for', 'x-real-ip']) {
      expect(await key({ 'cf-connecting-ip': '192.0.2.1', [spoof]: '198.51.100.9' })).toBe(base);
      expect(await key({ [spoof]: '192.0.2.1' })).toBe(await key({}));
    }
  });

  it('maps a missing header to one shared unknown bucket', async () => {
    const expected = createHmac('sha256', 'fixture-secret').update('2026-10-02|unknown').digest('hex').slice(0, 32);
    expect(await key({})).toBe(expected);
    expect(ipPrefix(null)).toBe('unknown');
    expect(ipPrefix('not-an-ip')).toBe('unknown');
    expect(ipPrefix('192.0.2.256')).toBe('unknown');
  });

  it('masks IPv6 to /64 across spellings, including IPv4-mapped addresses (F8)', async () => {
    expect(ipPrefix('192.0.2.1')).toBe('192.0.2.1');
    expect(ipPrefix('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(ipPrefix('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(ipPrefix('2001:db8:1:2::')).toBe('2001:db8:1:2::/64');
    expect(ipPrefix('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipPrefix('::1')).toBe('0:0:0:0::/64');
    expect(ipPrefix('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(ipPrefix('::ffff:c000:201')).toBe('192.0.2.1');
    expect(ipPrefix('2001:db8:1:2:3:4:192.0.2.1')).toBe('2001:db8:1:2::/64');
    expect(ipPrefix('2001:db8::1::2')).toBe('unknown');
    const rotating = await Promise.all(['2001:db8:1:2::1', '2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:DB8:1:2:0:0:0:FFFF']
      .map((ip) => key({ 'cf-connecting-ip': ip })));
    expect(new Set(rotating).size).toBe(1);
    expect(await key({ 'cf-connecting-ip': '2001:db8:1:3::1' })).not.toBe(rotating[0]);
    expect(await key({ 'cf-connecting-ip': '::ffff:192.0.2.1' })).toBe(await key({ 'cf-connecting-ip': '192.0.2.1' }));
  });

  it('rotates daily on the UTC date', async () => {
    const today = await key({ 'cf-connecting-ip': '192.0.2.1' });
    expect(await key({ 'cf-connecting-ip': '192.0.2.1' }, Date.UTC(2026, 9, 2, 23, 59))).toBe(today);
    expect(await key({ 'cf-connecting-ip': '192.0.2.1' }, Date.UTC(2026, 9, 3, 0, 0))).not.toBe(today);
  });

  it('refuses to make a key without the secret', async () => {
    await expect(key({ 'cf-connecting-ip': '192.0.2.1' }, at, {})).rejects.toThrow(/SEARCH_BUDGET_KEY/);
    await expect(key({ 'cf-connecting-ip': '192.0.2.2' }, at, { SEARCH_BUDGET_KEY: '' })).rejects.toThrow(/SEARCH_BUDGET_KEY/);
  });
});

describe('missing client secret on D1', () => {
  it.each([['missing', undefined], ['empty', '']])('refuses every search class when the secret is %s, before the ledger and the origin', async (_, secret) => {
    const prepare = vi.fn();
    const batch = vi.fn();
    const limiter = { limit: vi.fn(async () => ({ success: true })) };
    const env: SearchBudgetEnv = {
      APP_DATABASE_BACKEND: 'd1', SEARCH_BUDGET_DB: { prepare, batch } as unknown as SearchBudgetEnv['SEARCH_BUDGET_DB'],
      SEARCH_PAGE_LIMITER: limiter, SEARCH_TYPEAHEAD_LIMITER: limiter,
      SEARCH_BUDGET_DAY_ROWS: '200000000', SEARCH_BUDGET_HOUR_ROWS: '60000000',
      SEARCH_BUDGET_CLIENT_DAY_ROWS: '40000000', SEARCH_BUDGET_INFLIGHT_ROWS: '20000000',
      ...(secret === undefined ? {} : { SEARCH_BUDGET_KEY: secret }),
    };
    const ctx = { waitUntil: vi.fn() };
    const run = vi.fn(async () => new Response('rendered'));
    const budget = createSearchBudget({ now: () => Date.UTC(2026, 9, 2, 12, 30) });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const call = (path: string) => budget(new Request(`https://www.vspodex.app${path}`, { headers: { 'cf-connecting-ip': '192.0.2.1' } }), env, ctx, run);
    try {
      for (const [path, body] of [
        ['/search?q=apex', null], ['/search?q=apex&tab=clips', null],
        ['/api/search?q=apex', { streams: [], error: 'busy' }], ['/api/search?q=ap', { streams: [], error: 'busy' }],
        ['/api/command-palette/search?q=apex', { channels: [], streams: [], error: 'busy' }],
        ['/api/command-palette/search?q=ap', { channels: [], streams: [], error: 'busy' }],
        ['/api/categories/index', { games: [], error: 'busy' }],
      ] as const) {
        const response = await call(path);
        expect(response.status, path).toBe(503);
        expect(response.headers.get('cache-control'), path).toBe('no-store');
        expect(response.headers.get('retry-after'), path).toBe('60');
        if (body) expect(await response.json(), path).toEqual(body);
        else expect(await response.text(), path).toContain('<form');
      }
      for (const path of ['/category', '/ja/category?x=1']) {
        const response = await call(path);
        expect(response.status, path).toBe(503);
        expect(response.headers.get('cache-control'), path).toBe('no-store');
        expect(response.headers.get('retry-after'), path).toBe('60');
        const html = await response.text();
        expect(html, path).toContain('href="/streams"');
        expect(html, path).not.toContain('<form');
      }
      expect(run).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      // One error per isolate, naming the secret.
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]![0])).toMatch(/configuration invalid.*SEARCH_BUDGET_KEY/);
      // A request that runs no search statement still renders.
      expect(await (await call('/channels')).text()).toBe('rendered');
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });
});

describe('client key failure', () => {
  it('answers a static 503 without the ledger or the origin, then retries the key import', async () => {
    const admitted = { results: [{ admitted: 1, day_charged: 0, day_reserved: 0, hour_charged: 0, hour_reserved: 0, client_charged: 0, client_reserved: 0, inflight: 0 }], meta: {} };
    const batch = vi.fn(async (list: unknown[]) => list.map((_, i) => (i === list.length - 1 ? admitted : { results: [], meta: {} })));
    const db = { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }), batch };
    const limiter = { limit: async () => ({ success: true }) };
    const env: SearchBudgetEnv = {
      APP_DATABASE_BACKEND: 'd1', SEARCH_BUDGET_DB: db as unknown as SearchBudgetEnv['SEARCH_BUDGET_DB'],
      SEARCH_PAGE_LIMITER: limiter, SEARCH_TYPEAHEAD_LIMITER: limiter,
      SEARCH_BUDGET_DAY_ROWS: '200000000', SEARCH_BUDGET_HOUR_ROWS: '60000000',
      SEARCH_BUDGET_CLIENT_DAY_ROWS: '40000000', SEARCH_BUDGET_INFLIGHT_ROWS: '20000000',
      // A secret no other test imports, so the module's key cache misses.
      SEARCH_BUDGET_KEY: 'fixture-secret-import-failure',
    };
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => { waits.push(promise); } };
    const run = vi.fn(async (admission?: WebSearchAdmission) => {
      admission?.settle?.({ rowsRead: 10, statements: 1, pending: 0, unknown: 0 });
      return new Response('rendered');
    });
    const request = () => new Request('https://www.vspodex.app/api/search?q=apex', { headers: { 'cf-connecting-ip': '192.0.2.1' } });
    const budget = createSearchBudget({ now: () => Date.UTC(2026, 9, 2, 12, 30) });
    const importKey = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('import failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const refused = await budget(request(), env, ctx, run);
      expect(refused.status).toBe(503);
      expect(refused.headers.get('cache-control')).toBe('no-store');
      expect(await refused.json()).toEqual({ streams: [], error: 'busy' });
      expect(run).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
      expect(error.mock.calls.some(([message]) => String(message).includes('client key unavailable'))).toBe(true);

      // The rejected import is not kept: the next request imports again and is admitted.
      const served = await budget(request(), env, ctx, run);
      expect(await served.text()).toBe('rendered');
      expect(importKey).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![0]?.search.state).toBe('admitted');
      await Promise.all(waits);
    } finally {
      importKey.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
  });
});

describe('IP header cleaning', () => {
  it('overwrites x-real-ip with cf-connecting-ip and drops x-vercel-forwarded-for', () => {
    const request = new Request('https://www.vspodex.app/api/search?q=apex', { headers: {
      'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '198.51.100.1', 'x-vercel-forwarded-for': '198.51.100.2', 'x-forwarded-for': '198.51.100.3',
    } });
    const cleaned = cleanIpHeaders(request);
    expect(cleaned.headers.get('x-real-ip')).toBe('203.0.113.9');
    expect(cleaned.headers.has('x-vercel-forwarded-for')).toBe(false);
    expect(cleaned.url).toBe(request.url);
    expect(cleaned.method).toBe('GET');
  });

  it('leaves a request without cf-connecting-ip, or already clean, untouched', () => {
    const bare = new Request('https://www.vspodex.app/', { headers: { 'x-real-ip': '198.51.100.1' } });
    expect(cleanIpHeaders(bare)).toBe(bare);
    const clean = new Request('https://www.vspodex.app/', { headers: { 'cf-connecting-ip': '192.0.2.1', 'x-real-ip': '192.0.2.1' } });
    expect(cleanIpHeaders(clean)).toBe(clean);
  });
});

describe('caps', () => {
  const vars = (day: string, hour: string, client: string, inflight: string) => ({
    SEARCH_BUDGET_DAY_ROWS: day, SEARCH_BUDGET_HOUR_ROWS: hour, SEARCH_BUDGET_CLIENT_DAY_ROWS: client, SEARCH_BUDGET_INFLIGHT_ROWS: inflight,
  });

  it('accepts the production and staging values', () => {
    expect(searchBudgetCaps(vars('200000000', '60000000', '40000000', '20000000')))
      .toEqual({ day: 200_000_000, hour: 60_000_000, client: 40_000_000, inflight: 20_000_000 });
    expect(searchBudgetCaps(vars('20000000', '10000000', '8000000', '10000000')))
      .toEqual({ day: 20_000_000, hour: 10_000_000, client: 8_000_000, inflight: 10_000_000 });
  });

  it.each([
    [{}],
    [vars('0', '1', '1', '1')],
    [vars('-1', '1', '1', '1')],
    [vars('1.5', '1', '1', '1')],
    [vars('1e9', '1', '1', '1')],
    [vars(' 5', '1', '1', '1')],
    [vars('9007199254740993', '1', '1', '1')],
    [vars('100', '10', '101', '10')],
    [vars('100', '101', '10', '10')],
    [vars('100', '10', '10', '11')],
    // The staging numbers as first proposed: in-flight above the hour cap.
    [vars('20000000', '10000000', '8000000', '12000000')],
  ])('rejects invalid caps %j', (env) => {
    expect(searchBudgetCaps(env)).toBeNull();
  });

  it('applies the ladder to the global day and hour windows only', () => {
    const caps = { day: 200_000_000, hour: 60_000_000, client: 40_000_000, inflight: 20_000_000 };
    expect(ladderLimits(caps, 100)).toEqual({ day: 200_000_000, hour: 60_000_000 });
    expect(ladderLimits(caps, 60)).toEqual({ day: 120_000_000, hour: 36_000_000 });
    expect(ladderLimits({ ...caps, day: 7, hour: 3 }, 60)).toEqual({ day: 4, hour: 1 });
  });
});

describe('charge (F4)', () => {
  const usage = (rowsRead: number, pending = 0, unknown = 0) => ({ rowsRead, statements: 3, pending, unknown });
  it('charges the exact rows above the floor when every statement reported', () => {
    expect(chargeFor(6_000_000, 500_000, usage(100))).toEqual({ charge: 500_000, actual: 100 });
    expect(chargeFor(6_000_000, 500_000, usage(7_000_000))).toEqual({ charge: 7_000_000, actual: 7_000_000 });
    expect(chargeFor(150_000, 50_000, usage(0))).toEqual({ charge: 50_000, actual: 0 });
  });
  it('keeps the reservation when anything is pending, unknown or missing', () => {
    expect(chargeFor(6_000_000, 500_000, usage(100, 1))).toEqual({ charge: 6_000_000, actual: 100 });
    expect(chargeFor(6_000_000, 500_000, usage(100, 0, 1))).toEqual({ charge: 6_000_000, actual: 100 });
    expect(chargeFor(6_000_000, 500_000, usage(9_000_000, 0, 1))).toEqual({ charge: 9_000_000, actual: 9_000_000 });
    expect(chargeFor(6_000_000, 500_000, undefined)).toEqual({ charge: 6_000_000, actual: 0 });
  });
});

describe('static refusals', () => {
  it('serves a small noindex HTML page with a search form and browse links', async () => {
    const response = staticBusy('page-all', 503, 120);
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toMatch(/^text\/html/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(response.headers.get('retry-after')).toBe('120');
    const html = await response.text();
    expect(new TextEncoder().encode(html).length).toBeLessThan(4096);
    expect(html).toMatch(/<form[^>]*action="\/search"[^>]*method="get"|<form[^>]*method="get"[^>]*action="\/search"/);
    for (const href of ['/channels', '/streams', '/clips']) expect(html).toContain(`href="${href}"`);
    for (const lang of ['ja', 'en', 'zh-Hant', 'zh-Hans']) expect(html).toContain(`lang="${lang}"`);
  });

  it('serves the category directory its own small noindex page, without the search form', async () => {
    const response = staticBusy('category', 503, 90);
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toMatch(/^text\/html/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(response.headers.get('retry-after')).toBe('90');
    const html = await response.text();
    expect(new TextEncoder().encode(html).length).toBeLessThan(4096);
    expect(html).not.toContain('<form');
    expect(html).not.toMatch(/Search is busy/);
    expect(html).toMatch(/categor/i);
    for (const href of ['/streams', '/channels', '/clips']) expect(html).toContain(`href="${href}"`);
    for (const lang of ['ja', 'en', 'zh-Hant', 'zh-Hans']) expect(html).toContain(`lang="${lang}"`);
    expect(staticBusy('category', 429, 60).status).toBe(429);
  });

  it('answers the APIs in their own JSON shapes', async () => {
    for (const [name, body] of [
      ['suggest', { streams: [], error: 'busy' }], ['suggest-short', { streams: [], error: 'busy' }],
      ['palette', { channels: [], streams: [], error: 'busy' }], ['palette-short', { channels: [], streams: [], error: 'busy' }],
      ['index', { games: [], error: 'busy' }],
    ] as const) {
      const response = staticBusy(name, 503, 30);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBe('30');
      expect(await response.json()).toEqual(body);
    }
    const limited = staticBusy('suggest', 429, 60);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
  });
});

describe('client typeahead minimum', () => {
  it.each([
    ['', false], ['a', false], ['1', false], ['ab', true], ['a1', true],
    ['あ', true], ['猫', true], ['é', true], ['😀', true], ['ア', true],
  ])('%j fetches: %s', (value, expected) => {
    expect(shouldFetchTypeahead(value)).toBe(expected);
  });
});
