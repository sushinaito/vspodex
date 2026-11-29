// @vitest-environment node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

it('workerd stores a complete streamed PNG once and reuses it across image aliases', async () => {
  const png = readFileSync(new URL('../public/brand/vspodex-mark-192.png', import.meta.url));
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { cachedPublicResponse } from './response-cache.mjs';
        let renders = 0;
        const png = Uint8Array.from(atob(${JSON.stringify(png.toString('base64'))}), c => c.charCodeAt(0));
        export default { async fetch(request, env, ctx) {
          const pending = [];
          const response = await cachedPublicResponse(request, env, {waitUntil(promise) {
            ctx.waitUntil(promise); pending.push(promise);
          }}, async () => {
            renders++;
            return new Response(new ReadableStream({start(controller) {
              controller.enqueue(png.subarray(0, 32));
              controller.enqueue(png.subarray(32));
              controller.close();
            }}), { headers: { 'content-type': 'image/png',
              'cache-control': 'public, max-age=0, s-maxage=600, stale-while-revalidate=86400',
              'x-fixture-render': String(renders) } });
          });
          // Test-only barrier: wait for the real put, not an arbitrary sleep.
          await Promise.all(pending);
          return response;
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'preview-cache-test', modules: true, script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-09-01',
      bindings: { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: 'fixture-version' } },
    }],
  }), telemetry: { enabled: false } });
  const base = 'https://staging.vspodex.app/ja/watch/youtube/fixture-id';
  try {
    const first = await mf.dispatchFetch(`${base}/twitter-image?6e0bbb809ba6fd3e`);
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(Buffer.from(await first.arrayBuffer())).toEqual(png);
    const hit = await mf.dispatchFetch(`${base}/opengraph-image?70483d7f07cb9d56`);
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(hit.headers.get('x-fixture-render')).toBe('1');
    expect(hit.headers.get('cache-control')).toContain('s-maxage=600');
    expect(Buffer.from(await hit.arrayBuffer())).toEqual(png);
    const head = await mf.dispatchFetch(`${base}/opengraph-image`, { method: 'HEAD' });
    expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await head.text()).toBe('');
  } finally { await mf.dispose(); }
}, 30000);

it('workerd stores a cookie-less first visit and stamps the negotiated locale on every reply', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { cachedPublicResponse } from './response-cache.mjs';
        let renders = 0;
        export default { async fetch(request, env, ctx) {
          const pending = [];
          const response = await cachedPublicResponse(request, env, {waitUntil(promise) {
            ctx.waitUntil(promise); pending.push(promise);
          }}, async (req) => {
            renders++;
            return new Response('<html>' + req.method + ' ' + req.url + ' ' + req.headers.get('cookie')
              + ' ' + req.cf?.country + ' ' + req.headers.get('x-fixture-header')
              + ' ' + (req.redirect === request.redirect) + ' ' + (req.signal instanceof AbortSignal), {
              headers: { 'content-type': 'text/html; charset=utf-8',
                'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate',
                'vercel-cdn-cache-control': 'public, s-maxage=60',
                vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
                'x-fixture-render': String(renders) } });
          });
          await Promise.all(pending);
          return response;
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'first-visit-cache-test', modules: true, script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-09-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      bindings: { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: 'fixture-version' } },
    }],
  }), telemetry: { enabled: false } });
  const url = 'https://staging.vspodex.app/channels';
  const japanese = { 'accept-language': 'ja,en;q=0.5' };
  try {
    const first = await mf.dispatchFetch(url, { headers: { ...japanese, 'x-fixture-header': 'kept' }, cf: { country: 'JP' } });
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    // The rebuilt origin request keeps method, URL, Cloudflare metadata and headers.
    expect(await first.text()).toBe(`<html>GET ${url} ts-locale=ja JP kept true true`);
    expect(first.headers.getSetCookie()).toEqual([expect.stringMatching(
      /^ts-locale=ja; Path=\/; Expires=[^;]+ GMT; Max-Age=31536000; SameSite=lax$/)]);
    const repeat = await mf.dispatchFetch(url, { headers: japanese });
    expect(repeat.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(repeat.headers.get('x-fixture-render')).toBe('1');
    expect(repeat.headers.get('cache-control')).toContain('no-store');
    expect(repeat.headers.getSetCookie()).toHaveLength(1);
    const returning = await mf.dispatchFetch(url, { headers: { cookie: 'ts-locale=ja' } });
    expect(returning.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(returning.headers.getSetCookie()).toEqual([]);
    const head = await mf.dispatchFetch(url, { method: 'HEAD', headers: japanese });
    expect(head.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await head.text()).toBe('');
    expect(head.headers.getSetCookie()).toHaveLength(1);
    const english = await mf.dispatchFetch(url, { headers: { 'accept-language': 'en-US' } });
    expect(english.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await english.text()).toMatch(/^<html>GET \S+ ts-locale=en /);
  } finally { await mf.dispose(); }
}, 30000);

it('workerd caches public RSS XML, iCalendar .ics, and canonicalized JSON routes', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { cachedPublicResponse } from './response-cache.mjs';
        let renders = 0;
        export default { async fetch(request, env, ctx) {
          const pending = [];
          const response = await cachedPublicResponse(request, env, {waitUntil(promise) {
            ctx.waitUntil(promise); pending.push(promise);
          }}, async (req) => {
            renders++;
            const path = new URL(req.url).pathname;
            if (path === '/feed.xml') {
              return new Response('<rss>' + req.headers.get('cookie') + '</rss>', {
                headers: { 'content-type': 'application/rss+xml; charset=utf-8',
                  'cache-control': 'public, max-age=300, s-maxage=300',
                  'x-fixture-render': String(renders) },
              });
            }
            if (path.endsWith('/schedule.ics')) {
              return new Response('BEGIN:VCALENDAR\\r\\nEND:VCALENDAR\\r\\n', {
                headers: { 'content-type': 'text/calendar; charset=utf-8',
                  'cache-control': 'public, max-age=3600, s-maxage=3600',
                  'x-fixture-render': String(renders) },
              });
            }
            return new Response(JSON.stringify({ ok: true, renders }), {
              headers: { 'content-type': 'application/json',
                'cache-control': 'public, max-age=0, s-maxage=300',
                'x-fixture-render': String(renders) },
            });
          });
          await Promise.all(pending);
          return response;
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'public-read-cache-test', modules: true, script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-09-01',
      bindings: { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: 'fixture-version' } },
    }],
  }), telemetry: { enabled: false } });
  try {
    const rss1 = await mf.dispatchFetch('https://staging.vspodex.app/feed.xml', { headers: { 'accept-language': 'ja' } });
    expect(rss1.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(rss1.headers.getSetCookie()).toEqual([]);
    expect(await rss1.text()).toBe('<rss>ts-locale=ja</rss>');
    const rss2 = await mf.dispatchFetch('https://staging.vspodex.app/feed.xml', { headers: { cookie: 'ts-locale=ja' } });
    expect(rss2.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(rss2.headers.get('x-fixture-render')).toBe('1');

    const ics1 = await mf.dispatchFetch('https://staging.vspodex.app/channel/kaga-sumire/schedule.ics');
    expect(ics1.headers.get('x-vspodex-response-cache')).toBe('MISS');
    const ics2 = await mf.dispatchFetch('https://staging.vspodex.app/ja/channel/kaga-sumire/schedule.ics');
    expect(ics2.headers.get('x-vspodex-response-cache')).toBe('HIT');

    const comments1 = await mf.dispatchFetch('https://staging.vspodex.app/api/youtube/comments/abcdefghijk');
    expect(comments1.headers.get('x-vspodex-response-cache')).toBe('MISS');
    const comments2 = await mf.dispatchFetch('https://staging.vspodex.app/api/youtube/comments/abcdefghijk?order=relevance');
    expect(comments2.headers.get('x-vspodex-response-cache')).toBe('HIT');
  } finally { await mf.dispose(); }
}, 30000);
