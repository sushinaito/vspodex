import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const wr = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(wr.resolve('wrangler/package.json'));
const { build } = tools('esbuild');
const NOW = '2026-09-28T14:30:00.000Z';
const DAY = '2026-09-28';
const clock = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('actual singleton YouTube adapter with native worker admission and accounting', async t => {
  const dir = mkdtempSync(tmpdir() + '/d1-youtube-runtime-');
  let mf;
  const f = globalThis.__d1YouTubeRuntime = { now: Date.parse(NOW), pgCalls: 0, fetch: null, logs: [] };
  try {
    const code = await build({
      stdin: { resolveDir: root, contents: `
        export {createD1WorkerQuotaRuntime} from './apps/worker/src/lib/d1-youtube-quota-runtime.ts';
        export {createPostgresWorkerQuotaRuntime,installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';
        export {youtubeAdapter,YouTubeClient} from '@tsukimi/platform';
      ` },
      bundle: true, write: false, platform: 'node', format: 'esm', nodePaths: [root + 'packages/db/node_modules'],
      define: { 'process.env.YOUTUBE_API_KEYS': JSON.stringify('fixture-key001,fixture-key002'), 'process.env.YOUTUBE_DAILY_QUOTA_LIMIT': '"60000"' },
      banner: { js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);
        const NativeDate=globalThis.Date;
        const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__d1YouTubeRuntime.now]));}static now(){return globalThis.__d1YouTubeRuntime.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};
        const fetch=(...args)=>globalThis.__d1YouTubeRuntime.fetch(...args);` },
      plugins: [{ name: 'offline-runtime', setup(b) {
        b.onResolve({ filter: /^\.\/db$/ }, a => /\/apps\/worker\/src\/lib\//.test(a.importer) ? { path: 'db', namespace: 'fixture' } : undefined);
        b.onResolve({ filter: /^\.\/log$/ }, a => /\/apps\/worker\/src\/lib\//.test(a.importer) ? { path: 'log', namespace: 'fixture' } : undefined);
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({ contents: a.path === 'db'
          ? 'export function db(){globalThis.__d1YouTubeRuntime.pgCalls++;throw Error("PostgreSQL fallback");}'
          : 'export const log={error:(...args)=>globalThis.__d1YouTubeRuntime.logs.push(args),warn:()=>{},info:()=>{}};' }));
      } }],
    });
    writeFileSync(dir + '/runtime.mjs', code.outputFiles[0].text);
    const runtime = await import(pathToFileURL(dir + '/runtime.mjs'));
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'youtube-runtime', modules: true, script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'youtube-runtime-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) await d1.prepare(s.sql.replaceAll(clock, String(f.now))).run();
    const originals = new WeakMap();
    let calls, metrics, requests, statuses, lost, late, writeLost, writeHold, releaseWrite, afterBatch, quota;
    const wrap = (statement, sql) => {
      const value = {
        bind: (...args) => wrap(statement.bind(...args), sql),
        all: async () => { calls++; const r = await statement.all(); metrics.push(r.meta); return r; },
        run: async () => {
          calls++;
          const r = await statement.run(); metrics.push(r.meta);
          if (writeHold) await new Promise(resolve => { releaseWrite = resolve; });
          if (writeLost) throw Error('fixture lost accounting acknowledgement');
          return r;
        },
        raw: async () => { calls++; const r = await statement.all(); metrics.push(r.meta); return r.results.map(Object.values); },
      };
      originals.set(value, statement); return value;
    };
    const binding = {
      prepare: sql => wrap(d1.prepare(sql.replaceAll(clock, String(f.now))), sql),
      batch: async statements => {
        calls++;
        const r = await d1.batch(statements.map(s => originals.get(s))); metrics.push(...r.map(x => x.meta));
        if (afterBatch) await afterBatch();
        if (late) await delay(1100);
        if (lost) throw Error('fixture lost admission acknowledgement');
        return r;
      },
    };
    const ledger = () => d1.prepare('SELECT ordinary,status,search,last_key_suffix FROM public__youtube_admission_day WHERE usage_date=?').bind(DAY).first();
    const observations = async () => (await d1.prepare('SELECT usage_date,api_key_suffix,units_used,calls_count FROM public__youtube_quota_usage ORDER BY api_key_suffix').all()).results;
    const setup = async (legacy = false) => {
      await quota?.drain();
      for (const table of ['youtube_admission_day', 'youtube_quota_usage', 'youtube_status_control']) await d1.prepare('DELETE FROM public__' + table).run();
      await d1.prepare('INSERT INTO public__youtube_status_control(id,mode,generation,strict_since,entered_at)VALUES(1,?,6,?,?)').bind(legacy ? 'legacy' : 'fast', legacy ? null : '2026-09-01', NOW.replace('.000Z', '.000000Z')).run();
      calls = 0; metrics = []; requests = []; statuses = []; lost = false; late = false; writeLost = false; writeHold = false; releaseWrite = null; afterBatch = null; f.logs = []; f.pgCalls = 0;
      quota = runtime.createD1WorkerQuotaRuntime(binding, 60000);
      assert.equal(runtime.installWorkerYouTubeQuotaRuntime(quota), quota);
      f.fetch = async (url, options) => {
        assert.equal(new URL(url).origin, 'https://www.googleapis.com');
        assert.equal(options.method, 'GET');
        requests.push({ suffix: new URL(url).searchParams.get('key').slice(-6), ledger: await ledger() });
        const status = statuses.shift() ?? 200;
        return Response.json(status === 200 ? { items: [] } : { error: { errors: [{ reason: 'rateLimitExceeded' }] } }, { status });
      };
    };
    const videos = options => runtime.youtubeAdapter.fetchVideosByIds(['abcdef12345'], options);

    await t.test('startup registration is inert and every real adapter dispatch sees its native committed debit', async () => {
      await setup(); assert.equal(calls, 0); assert.equal(f.pgCalls, 0);
      runtime.createPostgresWorkerQuotaRuntime(); assert.equal(f.pgCalls, 0);
      await videos(); await videos(); await quota.drain();
      assert.deepEqual(requests.map(r => [r.suffix, r.ledger.ordinary]), [['key001', 1], ['key002', 2]]);
      assert.deepEqual(await observations(), []); assert.equal(f.pgCalls, 0); assert.equal(calls, 2);
      t.diagnostic(JSON.stringify({ case: 'two-strict-adapter-requests', calls, rowsRead: metrics.reduce((n, m) => n + m.rows_read, 0), rowsWritten: metrics.reduce((n, m) => n + m.rows_written, 0) }));
    });
    await t.test('strict failure stays charged and search uses its separate attempt bucket', async () => {
      await setup(); statuses = [429]; await assert.rejects(videos(), /rate limited/);
      assert.equal((await ledger()).ordinary, 1); assert.deepEqual(await observations(), []);
      await runtime.youtubeAdapter.searchVideos('fixture', { maxPages: 1 });
      assert.equal((await ledger()).ordinary, 1); assert.equal((await ledger()).search, 1); assert.equal(requests.length, 2);
    });
    await t.test('legacy success reports once per key and failure never becomes a success observation', async () => {
      await setup(true); await videos(); statuses = [429]; await assert.rejects(videos(), /rate limited/); await quota.drain();
      assert.equal(await ledger(), null);
      assert.deepEqual(await observations(), [{ usage_date: DAY, api_key_suffix: 'key001', units_used: 1, calls_count: 1 }]);
      assert.equal(f.pgCalls, 0);
    });
    await t.test('missing, paused or exhausted admission and per-feature refusal prevent HTTP', async () => {
      for (const update of ["DELETE FROM public__youtube_status_control", "UPDATE public__youtube_status_control SET dispatch_paused=1", "INSERT INTO public__youtube_admission_day(usage_date,ordinary)VALUES('2026-09-28',50980)"]) {
        await setup(); await d1.prepare(update).run(); await assert.rejects(videos(), /admission unavailable or exhausted/); assert.equal(requests.length, 0);
      }
      await setup(); await assert.rejects(videos({ beforeRequest: async () => { throw Error('fixture feature cap'); } }), /feature cap/); assert.equal(calls, 0); assert.equal(requests.length, 0);
    });
    await t.test('concurrent final ordinary unit admits one adapter request across keys', async () => {
      await setup(); await d1.prepare('INSERT INTO public__youtube_admission_day(usage_date,ordinary)VALUES(?,50679)').bind(DAY).run();
      const results = await Promise.allSettled([videos(), videos()]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(requests.length, 1); assert.equal((await ledger()).ordinary, 50680);
    });
    await t.test('lost and late admission acknowledgements send no HTTP and retain one debit without retry', async () => {
      for (const mode of ['lost', 'late']) {
        await setup(); lost = mode === 'lost'; late = mode === 'late';
        await assert.rejects(videos(), /lost admission|exceeded 1000ms/);
        await delay(mode === 'late' ? 150 : 0);
        assert.equal(calls, 1); assert.equal(requests.length, 0); assert.equal((await ledger()).ordinary, 1);
      }
    });
    await t.test('caller abort before dispatch prevents work, including abort after committed admission', async () => {
      await setup(); const ac = new AbortController(); ac.abort(Error('fixture abort'));
      await assert.rejects(videos({ signal: ac.signal }), /fixture abort/); assert.equal(calls, 0);
      const after = new AbortController(); afterBatch = () => after.abort(Error('fixture postcommit abort'));
      await assert.rejects(videos({ signal: after.signal }), /postcommit abort/);
      assert.equal(requests.length, 0); assert.equal((await ledger()).ordinary, 1); assert.equal(calls, 1);
    });
    await t.test('legacy accounting is independent of caller cancellation and drains existing writes', async () => {
      await setup(true); writeHold = true; const caller = new AbortController();
      await videos({ signal: caller.signal }); caller.abort();
      while (!releaseWrite) await delay(5);
      let drained = false; const wait = quota.drain().then(() => { drained = true; });
      await delay(20); assert.equal(drained, false); releaseWrite(); await wait;
      assert.equal((await observations())[0].units_used, 1); assert.deepEqual(f.logs, []); assert.equal(calls, 2);
    });
    await t.test('unknown legacy write logs once, does not crash the adapter and is not retried', async () => {
      await setup(true); writeLost = true; await videos(); await quota.drain();
      assert.equal((await observations())[0].units_used, 1); assert.equal(f.logs.length, 1); assert.match(f.logs[0][0], /recordQuota failed/); assert.equal(calls, 2);
    });
    await t.test('fixed shutdown grace stops waiting for D1 without undoing or retrying a dispatched increment', async () => {
      await setup(true); writeHold = true; await videos(); while (!releaseWrite) await delay(5);
      const began = performance.now(); await quota.drain(); const elapsed = performance.now() - began;
      assert.ok(elapsed >= 4900 && elapsed < 7000); assert.equal((await observations())[0].units_used, 1); assert.equal(calls, 2);
      releaseWrite(); await delay(10); assert.equal(f.logs.length, 1);
    });
    await t.test('runtime snapshot retains shared Pacific-day and thirty-second cache semantics', async () => {
      await setup(); assert.equal((await quota.snapshot()).mode, 'normal'); const first = calls;
      await quota.snapshot(); assert.equal(calls, first);
      await d1.prepare('INSERT INTO public__youtube_admission_day(usage_date,ordinary)VALUES(?,50000)').bind(DAY).run();
      f.now += 30001; assert.equal((await quota.snapshot()).mode, 'stop'); assert.equal(calls, first + 1); assert.equal(f.pgCalls, 0);
    });
  } finally {
    await mf?.dispose(); delete globalThis.__d1YouTubeRuntime; rmSync(dir, { recursive: true, force: true });
  }
});

// The deployed default must not initialize the unused native schema merely
// because its adapter registration was extracted into a runtime factory.
test('PostgreSQL default registration does not bundle native D1 initialization', async () => {
  const compiled = await build({
    stdin: { resolveDir: root, contents: `export {createPostgresWorkerQuotaRuntime,installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';` },
    bundle: true, write: false, metafile: true, format: 'esm', platform: 'node', nodePaths: [root + 'packages/db/node_modules'],
  });
  const included = Object.values(compiled.metafile.outputs).flatMap(output => Object.entries(output.inputs).filter(([, detail]) => detail.bytesInOutput > 0).map(([name]) => name));
  assert.deepEqual(included.filter(name => /packages\/db\/src\/d1\//.test(name)), []);
});
