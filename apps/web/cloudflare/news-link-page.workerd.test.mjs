// @vitest-environment node
// The writer's own read of a linked page (cloudflare/news-mcp.ts readLinkPageImage) in workerd,
// against stand-in sites. Event pages (event.vspo.jp) and ticket pages (vspo.zaiko.io) are read
// under the store's rules. Failure modes and expected outcomes:
//  - the Worker's fetch sends no User-Agent and a site refuses it → the honest bot User-Agent is sent
//  - a ticket page redirects to its language page on the same host → followed, its image found
//  - a page redirects to another host (a login or another site) → that host is never asked; no image
//  - a page redirects in a loop → at most two redirects are followed
//  - a huge page names its image past the first 64 KiB → only the start is read; no image
//  - a site refuses the read (403) → the routine is told which site and the status
//  - a missing page (404) → no image, not a failure
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const EVENT_IMAGE = 'https://event.vspo.jp/vspo-festival-2025/assets/images/common/ogp.jpg';
const TICKETS_IMAGE = 'https://media.zaiko.io/zaiko/pf_1/1_4bapudc3tx5k8ob80we2c';
const page = (image) => `<!doctype html><html><head><meta charset="utf-8"><meta property="og:image" content="${image}" /></head><body></body></html>`;
// What each stand-in URL answers.
const SITES = {
  'https://event.vspo.jp/vspo-festival-2025/': () => new Response(page(EVENT_IMAGE), { headers: { 'content-type': 'text/html' } }),
  'https://vspo.zaiko.io/e/tachibanahinano-p': () => new Response(null, { status: 302, headers: { location: '/ja/e/tachibanahinano-p' } }),
  'https://vspo.zaiko.io/ja/e/tachibanahinano-p': () => new Response(page(TICKETS_IMAGE), { headers: { 'content-type': 'text/html' } }),
  'https://vspo.zaiko.io/e/members-only': () => new Response(null, { status: 302, headers: { location: 'https://zaiko.io/login?next=/e/members-only' } }),
  'https://vspo.zaiko.io/e/loop': () => new Response(null, { status: 302, headers: { location: '/e/loop' } }),
  'https://event.vspo.jp/huge/': () => new Response(`<!doctype html><html><head>${' '.repeat(70_000)}<meta property="og:image" content="https://event.vspo.jp/huge/ogp.jpg"></head>`),
  'https://event.vspo.jp/refused/': () => new Response('denied', { status: 403 }),
  'https://vspo.zaiko.io/e/gone': () => new Response('missing', { status: 404 }),
  'https://store.vspo.jp/en/products/x': () => new Response(page('https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685')),
};
let asked = [];

let mf;
const read = async (url) => (await mf.dispatchFetch(`https://staging.vspodex.app/read?url=${encodeURIComponent(url)}`)).json();

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { readLinkPageImage } from './news-mcp.ts';
        import { lookupFailure } from '../lib/news/link-image.ts';
        export default { async fetch(request) {
          const url = new URL(request.url).searchParams.get('url');
          try { return Response.json({ image: await readLinkPageImage(url) }); }
          catch (error) { return Response.json({ failure: lookupFailure(error, url) }); }
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'news-link-page-test', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
      outboundService: async (request) => {
        asked.push({ url: request.url, userAgent: request.headers.get('user-agent'), accept: request.headers.get('accept') });
        const site = SITES[request.url];
        return site ? site() : new Response('no such stand-in', { status: 599 });
      } }],
  }), telemetry: { enabled: false } });
}, 60_000);
afterAll(async () => { await mf?.dispose(); });
beforeEach(() => { asked = []; });

describe('reading a linked event or ticket page', () => {
  it("reads an event page's own image with the honest bot User-Agent", async () => {
    expect(await read('https://event.vspo.jp/vspo-festival-2025/')).toEqual({ image: EVENT_IMAGE });
    expect(asked).toEqual([{ url: 'https://event.vspo.jp/vspo-festival-2025/', userAgent: 'VspoDexBot/1.0 (+https://www.vspodex.app/events)', accept: 'text/html' }]);
  });

  it("follows a ticket page's redirect to its language page on the same host", async () => {
    expect(await read('https://vspo.zaiko.io/e/tachibanahinano-p')).toEqual({ image: TICKETS_IMAGE });
    expect(asked.map((a) => a.url)).toEqual(['https://vspo.zaiko.io/e/tachibanahinano-p', 'https://vspo.zaiko.io/ja/e/tachibanahinano-p']);
  });

  it('never follows a redirect to another host, and stops after two redirects', async () => {
    expect(await read('https://vspo.zaiko.io/e/members-only')).toEqual({ image: null });
    expect(asked.map((a) => a.url)).toEqual(['https://vspo.zaiko.io/e/members-only']);
    asked = [];
    expect(await read('https://vspo.zaiko.io/e/loop')).toEqual({ image: null });
    expect(asked).toHaveLength(3);
  });

  it('reads only the first 64 KiB', async () => {
    expect(await read('https://event.vspo.jp/huge/')).toEqual({ image: null });
  });

  it('names the site and its status when it refuses, and treats a missing page as having no image', async () => {
    expect(await read('https://event.vspo.jp/refused/')).toEqual({ failure: 'event site answered 403' });
    expect(await read('https://vspo.zaiko.io/e/gone')).toEqual({ image: null });
  });

  it('still reads the store as before', async () => {
    expect(await read('https://store.vspo.jp/en/products/x')).toEqual({ image: 'https://store.vspo.jp/cdn/shop/files/1_kai.png?v=1790576685&width=960' });
  });
});
