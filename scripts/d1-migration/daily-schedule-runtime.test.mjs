import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';
import { INGEST_CLOCK_SQL } from './ingest-schema.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const source = readFileSync(new URL('./fixtures/durable-schedule-source.ts', import.meta.url), 'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'), 'a5b643258b873cd2225af8f672e56159689c7ccfb5b405db42c9748d68e221a8');
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(web.resolve('wrangler/package.json'));
const { PGlite } = createRequire(new URL('../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const NOW = Date.parse('2026-09-28T15:30:00Z'), M = 60000, DAY = 86400000;
const stamp = n => new Date(n).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const slot = () => new Date('2026-09-28T15:00:00Z');
const spec = (run = async () => {}, extra = {}) => ({ name: 'music', atUtc: { hour: 15, minute: 0 }, run, ...extra });

test('actual durable scheduler preserves source ownership and daily budgets on native D1', async t => {
  const f = globalThis.__dailyJob = { now: NOW, pgCalls: 0, allowPg: false, logs: [], monitors: [], monitor: '', sentry: false };
  const dir = mkdtempSync(tmpdir() + '/d1-daily-schedule-');
  let mf, pg;
  try {
    const result = await tools('esbuild').build({
      stdin: { resolveDir: root, contents: [
        "export {tickDailyJob,mostRecentSlot} from './apps/worker/src/lib/durable-schedule.ts';",
        "export {createD1DailyJobStore} from './apps/worker/src/lib/d1-durable-schedule.ts';",
        "export {tickDailyJob as sourceTick,claimSlot as sourceClaim,finishSlot as sourceFinish} from 'source-scheduler';",
        "import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();",
      ].join('\n') },
      bundle: true, write: false, format: 'esm', platform: 'node',
      nodePaths: [root + 'packages/db/node_modules', root + 'apps/worker/node_modules'],
      define: { 'process.env.SENTRY_CRON_MONITOR_JOB': 'globalThis.__dailyJob.monitor' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__dailyJob.now]));}static now(){return globalThis.__dailyJob.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};" },
      plugins: [{ name: 'offline-scheduler', setup(b) {
        b.onResolve({ filter: /^source-scheduler$/ }, () => ({ path: 'source', namespace: 'oracle' }));
        b.onLoad({ filter: /.*/, namespace: 'oracle' }, () => ({ contents: source + '\nexport {claimSlot,finishSlot};', loader: 'ts', resolveDir: root + 'apps/worker/src/lib' }));
        b.onResolve({ filter: /^\.\/(?:db|log|sentry)$/ }, a => a.importer.includes('/apps/worker/') || a.namespace === 'oracle' ? { path: a.path, namespace: 'offline' } : undefined);
        b.onResolve({ filter: /^@sentry\/node$/ }, () => ({ path: 'monitor', namespace: 'offline' }));
        b.onLoad({ filter: /.*/, namespace: 'offline' }, a => ({ contents:
          a.path === './db' ? "export function db(){const f=globalThis.__dailyJob;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return {execute:q=>f.pgExecute(q)};}"
          : a.path === './log' ? "export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__dailyJob.logs.push({k,a})]));"
          : a.path === './sentry' ? "export const sentryEnabled=true;"
          : "export function withMonitor(name,run,options){globalThis.__dailyJob.monitors.push({name,options});return run();}" }));
      } }],
    });
    writeFileSync(dir + '/runtime.mjs', result.outputFiles[0].text);
    const r = await import(pathToFileURL(dir + '/runtime.mjs'));
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'daily-schedule', modules: true, script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'daily-schedule-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    const table = buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements.find(s => s.id === 'public.worker_job_run');
    await d1.prepare(table.sql).run();
    pg = new PGlite();
    await pg.exec('CREATE TABLE worker_job_run(job_name text PRIMARY KEY,slot_at timestamptz NOT NULL,last_started_at timestamptz NOT NULL,last_finished_at timestamptz,last_status text NOT NULL,last_error text,updated_at timestamptz NOT NULL DEFAULT now())');
    f.pgExecute = query => {
      const q = r.dialect.sqlToQuery(query);
      return pg.query(q.sql.replaceAll('now()', "TIMESTAMPTZ '" + stamp(f.now) + "'"), q.params).then(v => v.rows);
    };
    let calls = 0, bytes = 0, reads = 0, writes = 0, after = null, before = null, transform = null;
    const wrap = (s, sql) => ({
      bind: (...v) => { assert.ok(v.length <= 100); return wrap(s.bind(...v), sql); },
      all: async () => {
        calls++; await before?.(sql);
        const value = await s.all();
        bytes += Buffer.byteLength(JSON.stringify(value)); reads += value.meta.rows_read; writes += value.meta.rows_written;
        await after?.(sql); return transform ? transform(value, sql) : value;
      },
    });
    const binding = { prepare: sql => wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL, "'" + stamp(f.now) + "'")), sql) };
    const store = r.createD1DailyJobStore(binding);
    const at = async n => { f.now = n; };
    const reset = async () => {
      await at(NOW); await d1.prepare('DELETE FROM public__worker_job_run').run(); await pg.exec('DELETE FROM worker_job_run');
      calls = bytes = reads = writes = f.pgCalls = 0; f.allowPg = false; f.logs = []; f.monitors = []; f.monitor = ''; after = before = transform = null;
    };
    const rows = async () => (await d1.prepare('SELECT * FROM public__worker_job_run ORDER BY job_name').all()).results;
    const pgRows = async () => (await pg.query("SELECT job_name,to_char(slot_at,'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') slot_at,to_char(last_started_at,'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') last_started_at,to_char(last_finished_at,'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') last_finished_at,last_status,last_error,to_char(updated_at,'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') updated_at FROM worker_job_run ORDER BY job_name")).rows;
    const oracle = async run => { f.allowPg = true; try { return await run(); } finally { f.allowPg = false; } };
    const seed = async extra => {
      const value = { job_name: 'music', slot_at: stamp(slot()), last_started_at: stamp(NOW - 90 * M), last_finished_at: null, last_status: 'running', last_error: null, updated_at: stamp(NOW - 90 * M), ...extra };
      const keys = Object.keys(value), values = Object.values(value);
      await d1.prepare('INSERT INTO public__worker_job_run(' + keys.join(',') + ')VALUES(' + keys.map(() => '?').join(',') + ')').bind(...values).run();
      await pg.query('INSERT INTO worker_job_run(' + keys.join(',') + ')VALUES(' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')', values);
    };
    const signal = () => new AbortController().signal;
    await t.test('construction and already-aborted startup are inert; explicit incomplete storage never falls back', async () => {
      await reset(); assert.equal(store.storage, 'd1'); assert.equal(calls, 0);
      assert.throws(() => r.createD1DailyJobStore({}), /binding/i);
      await r.tickDailyJob(spec(() => { throw Error('must not run'); }), AbortSignal.abort(), store);
      await r.tickDailyJob(spec(() => { throw Error('must not run'); }), signal(), { storage: 'd1' });
      assert.equal(calls + f.pgCalls, 0);
    });
    await t.test('fresh actual caller, duplicate hold, next-slot success match exact source and preserve default PostgreSQL', async () => {
      await reset(); let nativeRuns = 0, sourceRuns = 0;
      const native = spec(async () => { nativeRuns++; }), original = spec(async () => { sourceRuns++; });
      for (const n of [NOW, NOW + M, NOW + DAY]) {
        await at(n); await r.tickDailyJob(native, signal(), store); await oracle(() => r.sourceTick(original, signal()));
        assert.deepEqual(await rows(), await pgRows());
      }
      assert.equal(nativeRuns, 2); assert.equal(sourceRuns, 2); assert.equal(calls, 5);
      await at(NOW + 2 * DAY); await oracle(() => r.tickDailyJob(original, signal()));
      assert.equal(sourceRuns, 3); assert.equal(calls, 5);
    });
    await t.test('overlapping daemons cannot execute the same slot twice', async () => {
      await reset(); let runs = 0;
      await Promise.all(Array.from({ length: 12 }, () => r.tickDailyJob(spec(async () => { runs++; }), signal(), store)));
      assert.equal(runs, 1); assert.equal(calls, 13); assert.equal((await rows())[0].last_status, 'ok'); assert.equal(f.pgCalls, 0);
    });
    await t.test('imported completed and failed slots are preserved on first native startup', async () => {
      for (const last_status of ['ok', 'failed']) {
        await reset(); await seed({ last_status, last_started_at: stamp(NOW - 3 * 3600000), last_error: 'saved', last_finished_at: stamp(NOW - 2 * 3600000) });
        let runs = 0; await r.tickDailyJob(spec(async () => { runs++; }), signal(), store); await oracle(() => r.sourceTick(spec(async () => { runs++; }), signal()));
        assert.equal(runs, 0); assert.deepEqual(await rows(), await pgRows()); assert.equal(calls, 1);
      }
    });
    await t.test('stale running uses strict SQL boundary and preserves source microseconds', async () => {
      for (const start of [stamp(NOW - 90 * M), '2026-09-28T13:59:59.999999Z', '2026-09-28T14:00:00.000001Z']) {
        await reset(); await seed({ last_started_at: start, last_error: 'old crash' });
        const native = await store.claim(spec(), slot(), signal());
        const old = await oracle(() => r.sourceClaim(spec(), slot()));
        assert.equal(!!native, !!old); assert.deepEqual(await rows(), await pgRows());
        assert.equal(!!native, start < stamp(NOW - 90 * M));
      }
    });
    await t.test('retry interval rounding matches source whole-second policy', async () => {
      for (const retryAfterMs of [1499, 1500, 90000]) {
        await reset(); await seed({ last_started_at: stamp(NOW - 1999) });
        const job = spec(undefined, { retryAfterMs });
        const native = await store.claim(job, slot(), signal()), original = await oracle(() => r.sourceClaim(job, slot()));
        assert.equal(!!native, !!original); assert.deepEqual(await rows(), await pgRows());
      }
    });
    await t.test('new slot clears an old error but keeps the previous completion time until finishing', async () => {
      await reset(); await seed({ slot_at: stamp(slot().getTime() - DAY), last_status: 'failed', last_error: 'prior', last_finished_at: stamp(NOW - DAY) });
      await store.claim(spec(), slot(), signal()); await oracle(() => r.sourceClaim(spec(), slot()));
      assert.deepEqual(await rows(), await pgRows()); assert.equal((await rows())[0].last_finished_at, stamp(NOW - DAY));
    });
    await t.test('superseded completion cannot alter the replacement; exact imported token is accepted', async () => {
      await reset(); const first = await store.claim(spec(), slot(), signal());
      await at(NOW + 90 * M + 1); const next = await store.claim(spec(), slot(), signal()); assert.ok(next && next !== first);
      assert.equal(await store.finish('music', slot(), first, 'ok', undefined, signal()), false);
      assert.equal((await rows())[0].last_status, 'running');
      assert.equal(await store.finish('music', slot(), next, 'failed', Error('replacement failed'), signal()), true);
      await reset(); const token = '2026-09-28T15:01:02.123456Z'; await seed({ last_started_at: token });
      assert.equal(await store.finish('music', slot(), token, 'ok', undefined, signal()), true);
      assert.equal(await oracle(() => r.sourceFinish('music', slot(), token, 'ok')), true); assert.deepEqual(await rows(), await pgRows());
    });
    await t.test('thrown job records failure once and cannot rerun until the next slot', async () => {
      await reset(); let runs = 0; const job = spec(async () => { runs++; throw Error('job failed'); });
      await r.tickDailyJob(job, signal(), store); await r.tickDailyJob(job, signal(), store);
      await oracle(() => r.sourceTick(spec(async () => { throw Error('job failed'); }), signal()));
      assert.equal(runs, 1); assert.equal(calls, 3); assert.deepEqual(await rows(), await pgRows());
    });
    await t.test('aborted returned or rejected jobs stay running and later become reclaimable', async () => {
      for (const rejects of [false, true]) {
        await reset(); const controller = new AbortController();
        await r.tickDailyJob(spec(async () => { controller.abort(); if (rejects) throw Error('shutdown'); }), controller.signal, store);
        assert.equal((await rows())[0].last_status, 'running'); assert.equal(calls, 1);
        await at(NOW + 90 * M + 1); let runs = 0; await r.tickDailyJob(spec(async () => { runs++; }), signal(), store);
        assert.equal(runs, 1); assert.equal((await rows())[0].last_status, 'ok');
      }
    });
    await t.test('an abort during the claim acknowledgement cannot launch work', async () => {
      await reset(); const controller = new AbortController(); let runs = 0;
      after = async () => controller.abort();
      await r.tickDailyJob(spec(async () => { runs++; }), controller.signal, store);
      assert.equal(runs, 0); assert.equal(calls, 1); assert.equal((await rows())[0].last_status, 'running');
    });
    await t.test('lost claim acknowledgement is retained; next tick cannot reissue the job', async () => {
      await reset(); let runs = 0; after = async () => { throw Error('lost claim receipt'); };
      await r.tickDailyJob(spec(async () => { runs++; }), signal(), store); after = null;
      await r.tickDailyJob(spec(async () => { runs++; }), signal(), store);
      assert.equal(runs, 0); assert.equal(calls, 2); assert.equal((await rows())[0].last_status, 'running');
    });
    await t.test('lost completion receipt cannot cause a contradictory second completion or job replay', async () => {
      for (const rejects of [false, true]) {
        await reset(); let runs = 0; after = async sql => { if (sql.trimStart().startsWith('UPDATE')) throw Error('lost finish receipt'); };
        await r.tickDailyJob(spec(async () => { runs++; if (rejects) throw Error('job failed'); }), signal(), store);
        assert.equal(calls, 2); assert.equal((await rows())[0].last_status, rejects ? 'failed' : 'ok');
        after = null; await r.tickDailyJob(spec(async () => { runs++; }), signal(), store);
        assert.equal(runs, 1); assert.equal(calls, 3);
      }
    });
    await t.test('uncommitted completion failure leaves one running record and sends no second write', async () => {
      await reset(); before = async sql => { if (sql.trimStart().startsWith('UPDATE')) throw Error('transport unavailable'); };
      await r.tickDailyJob(spec(), signal(), store);
      assert.equal(calls, 2); assert.equal((await rows())[0].last_status, 'running');
    });
    await t.test('malformed claims reject before job dispatch; malformed completion stays unknown', async () => {
      for (const malformed of [v => ({ ...v, success: false }), v => ({ ...v, results: [{}] }), v => ({ ...v, results: [...v.results, ...v.results] })]) {
        await reset(); transform = malformed; let runs = 0;
        await r.tickDailyJob(spec(async () => { runs++; }), signal(), store);
        assert.equal(runs, 0); assert.equal(calls, 1); assert.equal((await rows())[0].last_status, 'running');
      }
      await reset(); transform = (v, sql) => sql.trimStart().startsWith('UPDATE') ? { ...v, success: false } : v;
      await r.tickDailyJob(spec(), signal(), store); assert.equal(calls, 2); assert.equal((await rows())[0].last_status, 'ok');
    });
    await t.test('four existing daily slots retain 15-minute evaluation and only opted-in monitoring', async () => {
      await reset(); let runs = 0;
      const jobs = [
        spec(async () => { runs++; }, { name: 'sync-music-playlist', atUtc: { hour: 15, minute: 0 } }),
        spec(async () => { runs++; }, { name: 'refresh-channel-playlists', atUtc: { hour: 8, minute: 30 } }),
        spec(async () => { runs++; }, { name: 'poll-clips', atUtc: { hour: 9, minute: 10 } }),
        spec(async () => { runs++; }, { name: 'refresh-category-art', atUtc: { hour: 10, minute: 20 } }),
      ];
      f.monitor = 'sync-music-playlist';
      for (const job of jobs) await r.tickDailyJob(job, signal(), store);
      // Once boot catches up, seed prior daily runs exactly as transfer must do.
      const base = NOW + DAY; await at(base);
      for (const job of jobs) {
        const s = r.mostRecentSlot(new Date(base), job.atUtc);
        await d1.prepare('UPDATE public__worker_job_run SET slot_at=? WHERE job_name=?').bind(stamp(s), job.name).run();
      }
      calls = bytes = reads = writes = runs = 0; f.monitors = [];
      for (let i = 1; i <= 96; i++) {
        await at(base + i * 15 * M);
        for (const job of jobs) await r.tickDailyJob(job, signal(), store);
      }
      assert.equal(runs, 4); assert.equal(calls, 388); assert.equal(f.pgCalls, 0);
      assert.equal(f.monitors.length, 1); assert.equal(f.monitors[0].options.schedule.value, '0 15 * * *');
      t.diagnostic(JSON.stringify({ case: 'four-jobs-one-day', calls, responseBytes: bytes, rowsRead: reads, rowsWritten: writes, providerRequests: 0 }));
      assert.ok(reads <= 1200); assert.ok(writes <= 32); assert.ok(bytes < 400000);
    });
  } finally {
    await pg?.close(); await mf?.dispose(); rmSync(dir, { recursive: true, force: true }); delete globalThis.__dailyJob;
  }
});
