// @vitest-environment node
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';

// Since the Sep 27 Workers cutover every object-backed subtitle track answered
// 503: workerd rejects `fetch(..., { redirect: 'error' })` before any request
// is sent, and the reader's catch turned that into "unavailable". Node accepts
// the option, so only a workerd run with production's compatibility settings
// catches it.
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const { parseConfigFileTextToJson } = require('typescript');
const wrangler = parseConfigFileTextToJson('wrangler.jsonc', readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')).config;
const compatibilityDate = wrangler.compatibility_date;
const compatibilityFlags = wrangler.compatibility_flags;
// The project's public URL (it ships in every browser bundle). The reader
// resolves it from process.env at runtime, which on Workers holds only the
// Worker's vars and secrets: Next does not inline `env.NEXT_PUBLIC_*`.
const PROJECT_ORIGIN = 'https://projectrefplaceholdr.supabase.co';

const origin = 'https://abcdefghijklmnopqrst.supabase.co';
const config = { origin, key: 'sb_secret_' + 'x'.repeat(40) };
const cues = [{ id: 1, start: 0, end: 1500, text: 'こんにちは' }];
const body = Buffer.from(JSON.stringify(cues));
const sha = createHash('sha256').update(body).digest('hex');
const metadata = { payloadKey: `v1/${sha}.json`, payloadSha256: sha, payloadBytes: body.byteLength, cueCount: 1 };
const objectUrl = (key) => `${origin}/storage/v1/object/authenticated/subtitle-cues-private-v1/${key}`;
const moved = 'f'.repeat(64);

const outbound = [];
let mf;
beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { readSubtitleObject } from '@tsukimi/db/subtitle-objects';
        export default { async fetch(request) {
          const { metadata, config } = await request.json();
          try { return Response.json({ cues: (await (config ? readSubtitleObject(metadata, config) : readSubtitleObject(metadata))).cues }); }
          catch (error) { return Response.json({ error: error.message }); }
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022', external: ['node:*'],
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'subtitle-object-test', modules: true, script: bundle.outputFiles[0].text,
      compatibilityDate, compatibilityFlags,
      outboundService: (request) => {
        outbound.push({ url: request.url, apikey: request.headers.get('apikey'), authorization: request.headers.get('authorization') });
        if (request.url === objectUrl(metadata.payloadKey)) return new Response(body, { headers: { 'content-type': 'application/json' } });
        if (request.url === objectUrl(`v1/${moved}.json`)) return new Response(null, { status: 302, headers: { location: objectUrl(metadata.payloadKey) } });
        return new Response('not found', { status: 404 });
      } },
    ...[['production', wrangler.vars], ['staging', wrangler.env.staging.vars]].map(([name, vars]) => ({
      name: `runtime-${name}`, modules: true, script: bundle.outputFiles[0].text, compatibilityDate, compatibilityFlags,
      bindings: { ...vars, SUPABASE_STORAGE_SECRET_KEY: 'sb_secret_' + 'y'.repeat(40) },
      outboundService: (request) => {
        outbound.push({ url: request.url, apikey: request.headers.get('apikey'), authorization: request.headers.get('authorization') });
        return request.url === `${PROJECT_ORIGIN}/storage/v1/object/authenticated/subtitle-cues-private-v1/${metadata.payloadKey}`
          ? new Response(body, { headers: { 'content-type': 'application/json' } })
          : new Response('not found', { status: 404 });
      },
    }))],
  }), telemetry: { enabled: false } });
});
afterAll(async () => { await mf?.dispose(); });

const read = async (meta) => (await mf.dispatchFetch('https://worker.test/', {
  method: 'POST', body: JSON.stringify({ metadata: meta, config }),
})).json();

it('reads a private object under the production Workers runtime', async () => {
  outbound.length = 0;
  expect(await read(metadata)).toEqual({ cues });
  // One authenticated GET; an opaque sb_secret key goes on apikey only.
  expect(outbound).toEqual([{ url: objectUrl(metadata.payloadKey), apikey: config.key, authorization: null }]);
});

it('rejects a redirect without following it', async () => {
  outbound.length = 0;
  expect(await read({ ...metadata, payloadKey: `v1/${moved}.json`, payloadSha256: moved }))
    .toEqual({ error: 'Private subtitle object unavailable or invalid' });
  expect(outbound.map((r) => r.url)).toEqual([objectUrl(`v1/${moved}.json`)]);
});

it.each(['production', 'staging'])('resolves Storage from the %s Worker runtime env (vars plus secret)', async (name) => {
  outbound.length = 0;
  const worker = await mf.getWorker(`runtime-${name}`);
  const response = await worker.fetch('https://worker.test/', { method: 'POST', body: JSON.stringify({ metadata }) });
  expect(await response.json()).toEqual({ cues });
  expect(outbound.map((r) => r.url)).toEqual([
    `${PROJECT_ORIGIN}/storage/v1/object/authenticated/subtitle-cues-private-v1/${metadata.payloadKey}`,
  ]);
});
