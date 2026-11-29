// @vitest-environment node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

it('workerd + D1 preserve exact admission under concurrent requests and expose only aggregates', async () => {
  // Fixture endpoints exist only in this test bundle; the production entrypoint
  // exports neither a public summary nor a rate-limit bypass.
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      contents: `import { collectProductUsage, recordBrowserUsage, readBrowserUsage } from './product-usage.ts';
        import { usageDay } from '../lib/usage/events.ts';
        export default { async fetch(request,env) {
          const path=new URL(request.url).pathname;
          if(path==='/fixture/record') return Response.json(await recordBrowserUsage(env.PRODUCT_USAGE_DB,'preview',await request.json()));
          if(path==='/fixture/summary') return Response.json(await readBrowserUsage(env.PRODUCT_USAGE_DB,'preview',usageDay()));
          return collectProductUsage(request,env);
        }};`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    cf: false,
    workers: [{ name: 'analytics-test',
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-09-01',
    d1Databases: { PRODUCT_USAGE_DB: 'product-usage-local-test' },
    bindings: { PRODUCT_USAGE_ENABLED: '1', PRODUCT_USAGE_SCOPE: 'preview' },
    ratelimits: { PRODUCT_USAGE_RATE_LIMITER: { namespace_id: '4102', simple: { limit: 30, period: 60 } } },
    }],
  }), telemetry: { enabled: false } });
  try {
    const db = await mf.getD1Database('PRODUCT_USAGE_DB');
    const schema = readFileSync(new URL('./migrations/product-usage/0001.sql', import.meta.url), 'utf8');
    // D1 exec accepts one statement per line. Preserve trigger bodies intact.
    const statements = schema.replace(/^--.*$/gm, '').split(/;\s*(?=CREATE|$)/).map(s => s.trim()).filter(Boolean);
    for (const statement of statements) await db.exec(statement.replace(/\n/g, ' '));
    const day = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const visitor = crypto.randomUUID();
    const value = { day, visitor, account: null, flags: { exposed: 0, attempted: 0, succeeded: 127, failed: 0, engaged: false }, limited: false };
    const post = (path, body = value, headers = {}) => mf.dispatchFetch(`https://staging.vspodex.app${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: { origin: 'https://staging.vspodex.app', ...headers },
    });
    const first = await post('/api/product-usage');
    expect(first.status).toBe(204);
    expect(first.headers.get('cache-control')).toBe('no-store');
    // 90 competing batches plus the first accepted batch: exactly75 admitted.
    const results = await Promise.all(Array.from({ length: 90 }, async () =>
      (await post('/fixture/record')).json()));
    expect(results.filter(Boolean)).toHaveLength(74);
    const snapshot = await (await mf.dispatchFetch('https://staging.vspodex.app/fixture/summary')).json();
    expect(snapshot.days[0]).toMatchObject({ browsers: 1, accounts: null, batches: 75, partial: true });
    expect(snapshot.days[0].features.every(f => f.succeeded === 1)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain(visitor);
    expect((await post('/api/product-usage')).status).toBe(429);
    // Cookie/account data never triggers the legacy authenticated collector.
    expect((await post('/api/product-usage', { ...value, account: visitor })).status).toBe(400);
    const state = await db.prepare('SELECT sum(batches) AS batches FROM usage_day').first();
    expect(state.batches).toBe(75);
  } finally { await mf.dispose(); }
}, 30000);
