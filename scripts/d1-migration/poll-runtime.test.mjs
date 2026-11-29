import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';
import { INGEST_CLOCK_SQL } from './ingest-schema.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const wr = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(wr.resolve('wrangler/package.json'));
const { build } = tools('esbuild');
const NOW = '2026-09-28T14:30:00.000Z';
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const stamp = n => new Date(n).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const stream = (n = 1, extra = {}) => ({ platformVideoId: 'video' + String(n).padStart(6, '0'), title: '配信 ' + n,
  description: null, status: 'live', scheduledStartAt: null, actualStartAt: new Date(Date.parse(NOW) - 60000),
  actualEndAt: null, concurrentViewers: 42, thumbnailUrl: null, isMembersOnly: false, hasArchive: true, gameNameRaw: null, ...extra });

// The actual poll executor, selection, native storage and classifier wake logic
// run here. Only providers, logging/revalidation transport and the forbidden PG
// factory are fixtures. Workerd owns every database effect.
test('actual full-snapshot poll lane with native D1 storage', async t => {
  const f = { now: Date.parse(NOW), pgCalls: 0, providerCalls: [], logs: [], pushes: [], fetch: null };
  globalThis.__d1PollRuntime = f;
  const dir = mkdtempSync(tmpdir() + '/d1-poll-runtime-');
  let mf;
  try {
    const code = await build({ stdin: { resolveDir: root, contents: `
      export {pollOneChannel,pollNextBatch,drainWebsubEvents} from './apps/worker/src/cli/poll.ts';
      export {createD1PollStore} from './apps/worker/src/lib/d1-poll-store.ts';
      export {classifierDispatch} from './apps/worker/src/lib/classify/dispatch.ts';
      export {pollCapacityMonitor} from './apps/worker/src/lib/poll-capacity.ts';
      export {PlatformError} from '@tsukimi/platform';
    ` }, bundle: true, write: false, format: 'esm', platform: 'node', nodePaths: [root + 'packages/db/node_modules'],
      define: { 'process.env.POLL_BATCH_SIZE': '"20"', 'process.env.POLL_TICK_MS': '"5000"', 'process.env.POLL_LEASES_ENABLED': '"0"' },
      banner: { js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__d1PollRuntime.now]));}static now(){return globalThis.__d1PollRuntime.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};` },
      plugins: [{ name: 'offline-poll', setup(b) {
        b.onResolve({ filter: /^(?:\.\.\/|\.\/)+(?:lib\/)?db$/ }, a => a.importer.includes('/apps/worker/') ? { path: 'db', namespace: 'fixture' } : undefined);
        b.onResolve({ filter: /\/log$/ }, a => a.importer.includes('/apps/worker/') ? { path: 'log', namespace: 'fixture' } : undefined);
        b.onResolve({ filter: /\/revalidate$/ }, a => a.importer.includes('/apps/worker/') ? { path: 'revalidate', namespace: 'fixture' } : undefined);
        b.onResolve({ filter: /^@tsukimi\/platform$/ }, () => ({ path: 'platform', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({ resolveDir: root, contents: a.path === 'db'
          ? `export function db(){globalThis.__d1PollRuntime.pgCalls++;throw Error('PostgreSQL fallback forbidden');}export async function closeDb(){}`
          : a.path === 'log' ? `export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...args)=>globalThis.__d1PollRuntime.logs.push({k,args})]));export async function sleep(){}`
          : a.path === 'revalidate' ? `export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(tags){globalThis.__d1PollRuntime.pushes.push(tags);}`
          : `export * from './packages/platform/src/index.ts';const adapter=platform=>({async fetchChannelSnapshot(key,options,request){const f=globalThis.__d1PollRuntime;f.providerCalls.push({platform,key,options,signal:request.signal});return f.fetch(platform,key,options,request);}});export const youtubeAdapter=adapter('youtube'),twitchAdapter=adapter('twitch');` }));
      } }] });
    writeFileSync(dir + '/runtime.mjs', code.outputFiles[0].text);
    const runtime = await import(pathToFileURL(dir + '/runtime.mjs'));
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'poll-runtime', modules: true,
      script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'poll-runtime-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(now TEXT NOT NULL)').run();
    await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(stamp(f.now)).run();
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) {
      await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL, /^CREATE TRIGGER/i.test(s.sql) ? '(SELECT now FROM fixture_clock)' : "'" + stamp(f.now) + "'")).run();
    }
    let calls, metrics, responseBytes, lostClaim, lostApply, quotaCalls, quota;
    const originals = new WeakMap();
    const collect = r => { metrics.push(r.meta); responseBytes += Buffer.byteLength(JSON.stringify(r)); return r; };
    const wrap = (s, sql) => {
      const w = { bind: (...v) => wrap(s.bind(...v), sql), all: async () => {
        calls++; const r = collect(await s.all()); if (lostClaim && sql.startsWith('UPDATE public__channel_platform_link') && r.results.length) throw Error('lost claim acknowledgement'); return r;
      } };
      originals.set(w, s); return w;
    };
    const binding = { prepare: sql => {
      let fixtureSQL = sql.replaceAll(INGEST_CLOCK_SQL, '(SELECT now FROM fixture_clock)');
      // SQLite defaults cannot read a fixture clock table. Supply the dispatch
      // clock explicitly for this receipt, whose production default is DB time.
      if (fixtureSQL.includes('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)')) {
        fixtureSQL = fixtureSQL.replace('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)',
          'INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll,created_at)')
          .replace('SELECT ?,?,?,?,?', 'SELECT ?,?,?,?,?,(SELECT now FROM fixture_clock)');
      }
      return wrap(d1.prepare(fixtureSQL), sql);
    },
      batch: async statements => { calls++; const rows = await d1.batch(statements.map(s => originals.get(s))); rows.forEach(collect); if (lostApply) throw Error('lost apply acknowledgement'); return rows; } };
    const advance = async ms => { f.now += ms; await d1.prepare('UPDATE fixture_clock SET now=?').bind(stamp(f.now)).run(); };
    const seed = async (n = 1, platform = 'youtube') => {
      await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES(?,?,?, ?,1,'approved')").bind(id(n), 'fixture-' + n, 'fixture ' + n, platform).run();
      await d1.prepare('INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds)VALUES(?,?,?,?,300)').bind(id(100 + n), id(n), platform, 'provider-' + n).run();
      return { link_id: id(100 + n), channel_id: id(n), platform, platform_channel_id: 'provider-' + n, last_polled_at: null, poll_interval_seconds: 300 };
    };
    const rowState = async row => d1.prepare('SELECT last_polled_at,last_successful_poll_at,poll_interval_seconds,poll_lease_owner,poll_lease_expires_at FROM public__channel_platform_link WHERE id=?').bind(row.link_id).first();
    const count = async table => d1.prepare('SELECT count(*) n FROM ' + table).first('n');
    let store;
    const setup = async () => {
      for (const table of ['websub_event','clip_channel','stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control']) await d1.prepare('DELETE FROM public__' + table).run();
      await d1.prepare('DELETE FROM app_ingest_operation').run();
      await d1.prepare("INSERT INTO public__youtube_status_control(id,mode)VALUES(1,'legacy')").run();
      f.now = Date.parse(NOW); await advance(0); f.pgCalls = 0; f.providerCalls = []; f.logs = []; f.pushes = [];
      calls = 0; metrics = []; responseBytes = 0; lostClaim = false; lostApply = false; quotaCalls = 0;
      quota = { mode: 'normal', limit: 60000, unitsUsed: 0, backgroundUnitsUsed: 0, usageDate: '2026-09-28' };
      store = runtime.createD1PollStore(binding, async () => { quotaCalls++; return quota; });
      f.fetch = async (_platform, key) => ({ channel: {}, streams: [stream(Number(key.split('-')[1]))] });
    };
    const poll = (row, signal = new AbortController().signal) => runtime.pollOneChannel(row, signal, store);

    await t.test('real provider call observes a committed lease and native apply updates streams, success and cadence', async () => {
      for (const platform of ['youtube', 'twitch']) {
        await setup(); const row = await seed(1, platform);
        f.fetch = async (_p, key, options, request) => {
          assert.ok((await rowState(row)).poll_lease_owner); assert.equal(key, row.platform_channel_id); assert.equal(options.lastPolledAt, null); assert.ok(request.signal instanceof AbortSignal);
          return { channel: { description: 'native caller' }, streams: [stream()] };
        };
        const verdict = await poll(row); assert.deepEqual(verdict, { covered: true, visible: true, outcome: 'success' });
        const state = await rowState(row); assert.equal(state.last_polled_at, stamp(f.now)); assert.equal(state.last_successful_poll_at, stamp(f.now)); assert.equal(state.poll_lease_owner, null);
        assert.equal(await count('public__stream'), 1); assert.equal(await count('app_ingest_operation'), 1); assert.equal(calls, 2); assert.equal(f.pgCalls, 0);
      }
      t.diagnostic(JSON.stringify({case:'one-native-full-poll',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes}));
    });
    await t.test('quota, provider and pre-dispatch data failures retain attempt cadence without inventing success', async () => {
      for (const kind of ['quota', 'provider', 'data']) {
        await setup(); const row = await seed();
        f.fetch = async () => { if (kind === 'quota') throw new runtime.PlatformError('quota',null,'quota_exceeded'); if(kind === 'provider') throw Error('provider unavailable'); return {channel:{},streams:[stream(1,{actualStartAt:new Date(NaN)})]}; };
        const result = await poll(row); assert.equal(result.outcome, kind === 'quota' ? 'quota_deferred' : kind === 'provider' ? 'adapter_failed' : 'write_failed');
        const state = await rowState(row); assert.equal(state.last_polled_at, stamp(f.now)); assert.equal(state.last_successful_poll_at, null); assert.equal(state.poll_lease_owner, null);
        assert.equal(await count('public__stream'), 0); assert.equal(calls, 2); assert.equal(f.pgCalls, 0);
      }
    });
    await t.test('concurrent actual pollers have one provider dispatch for the same channel', async () => {
      await setup(); const row = await seed(); const results = await Promise.all([poll(row),poll(row)]);
      assert.equal(f.providerCalls.length,1); assert.equal(results.filter(r=>r.outcome==='success').length,1); assert.equal(results.filter(r=>r.outcome==='locked').length,1); assert.equal(await count('app_ingest_operation'),1); assert.equal(f.pgCalls,0);
    });
    await t.test('expired, replaced or disapproved ownership cannot apply the fetched snapshot', async () => {
      for(const kind of ['expired','replaced','disapproved']) {
        await setup(); const row=await seed(); f.fetch=async()=>{
          if(kind==='expired')await d1.prepare('UPDATE public__channel_platform_link SET poll_lease_expires_at=?').bind(stamp(f.now)).run();
          if(kind==='replaced')await d1.prepare('UPDATE public__channel_platform_link SET poll_lease_owner=?').bind(id(999)).run();
          if(kind==='disapproved')await d1.prepare("UPDATE public__channel SET review_status='pending'").run();
          return {channel:{},streams:[stream()]};
        };
        assert.equal((await poll(row)).outcome,'locked'); assert.equal(await count('public__stream'),0); assert.equal((await rowState(row)).last_polled_at,null); assert.equal(f.pgCalls,0);
      }
    });
    await t.test('lost claim acknowledgement sends no provider HTTP and never retries the claim', async () => {
      await setup(); const row=await seed(); lostClaim=true;
      assert.equal((await poll(row)).outcome,'write_failed'); assert.equal(f.providerCalls.length,0); assert.equal(calls,1); assert.ok((await rowState(row)).poll_lease_owner); assert.equal((await rowState(row)).last_polled_at,null);
    });
    await t.test('lost apply acknowledgement preserves its committed receipt without retry or replacement failure command', async () => {
      await setup(); const row=await seed(); lostApply=true;
      assert.equal((await poll(row)).outcome,'write_failed'); assert.equal(f.providerCalls.length,1); assert.equal(calls,2); assert.equal(await count('app_ingest_operation'),1); assert.equal(await count('public__stream'),1); assert.equal((await rowState(row)).last_successful_poll_at,stamp(f.now));
    });
    await t.test('a failing ingestion batch rolls back effects and does not issue another cadence command', async () => {
      await setup(); const row=await seed(); await d1.prepare("CREATE TRIGGER fixture_fail_poll BEFORE INSERT ON public__stream BEGIN SELECT RAISE(ABORT,'fixture apply failure');END").run();
      try { assert.equal((await poll(row)).outcome,'write_failed'); assert.equal(await count('app_ingest_operation'),0); assert.equal(await count('public__stream'),0); assert.equal((await rowState(row)).last_polled_at,null); assert.equal(calls,2); }
      finally { await d1.prepare('DROP TRIGGER fixture_fail_poll').run(); }
    });
    await t.test('shutdown before access sends no SQL; shutdown during provider fetch abandons ownership safely', async () => {
      await setup(); const row=await seed(),ac=new AbortController(); ac.abort();
      assert.equal((await poll(row,ac.signal)).outcome,'locked'); await runtime.pollNextBatch(ac.signal,store); await runtime.drainWebsubEvents(ac.signal,store);
      assert.equal(calls,0); assert.equal(quotaCalls,0); assert.equal(f.providerCalls.length,0); assert.equal(f.pgCalls,0);
      const mid=new AbortController();f.fetch=async()=>{mid.abort();return {channel:{},streams:[stream()]};};
      assert.equal((await poll(row,mid.signal)).outcome,'locked'); assert.equal(calls,1); assert.equal((await rowState(row)).last_polled_at,null); assert.equal(await count('public__stream'),0);
    });
    await t.test('actual batch caps selection at twenty and concurrency at two, then wakes classifier and invalidates once', async () => {
      await setup();for(let n=1;n<=23;n++)await seed(n,'twitch');let active=0,maximum=0;
      f.fetch=async(_p,key)=>{active++;maximum=Math.max(maximum,active);try{await delay(10);return {channel:{},streams:[stream(Number(key.split('-')[1]))]};}finally{active--;}};
      const before=runtime.classifierDispatch.snapshot().wakeups;await runtime.pollNextBatch(new AbortController().signal,store);
      assert.equal(f.providerCalls.length,20);assert.equal(maximum,2);assert.equal(quotaCalls,1);assert.equal(f.pgCalls,0);assert.equal(calls,41);
      assert.equal(runtime.pollCapacityMonitor.snapshot().selected,20);assert.equal(runtime.pollCapacityMonitor.snapshot().dueEligibleLinks,23);
      assert.equal(runtime.classifierDispatch.snapshot().wakeups-before,20);assert.deepEqual(f.pushes,[['streams','list-all-channels']]);
      assert.equal(await count('public__stream'),20);
      t.diagnostic(JSON.stringify({case:'twenty-channel-native-batch',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes}));
    });
    await t.test('quota pacing keeps Twitch eligible while YouTube is stopped; stats-only ticks keep the cache floor', async () => {
      await setup();await seed(1,'youtube');const row=await seed(2,'twitch');quota.unitsUsed=quota.backgroundUnitsUsed=57000;quota.mode='stop';
      await advance(5000);await runtime.pollNextBatch(new AbortController().signal,store);assert.deepEqual(f.providerCalls.map(r=>r.platform),['twitch']);assert.equal(f.pushes.length,1);
      await advance(61000);await runtime.pollNextBatch(new AbortController().signal,store);assert.equal(f.providerCalls.length,2);assert.equal(f.pushes.length,1);assert.equal((await rowState(row)).last_successful_poll_at,stamp(f.now),JSON.stringify(f.logs.filter(l=>l.k==='error').map(l=>l.args.map(a=>a instanceof Error?a.message:a))).slice(0,2000));assert.equal(f.pgCalls,0);
    });
    await t.test('actual stream drain preserves shared and clip-only pushes and retires old orphans', async () => {
      await setup();const streamOnly=await seed(1),shared=await seed(2);
      await d1.prepare('UPDATE public__channel_platform_link SET last_polled_at=?').bind(stamp(f.now)).run();
      for(const n of [2,3])await d1.prepare("INSERT INTO public__clip_channel(id,platform,platform_channel_id,review_status)VALUES(?,'youtube',?,'approved')").bind(id(300+n),'provider-'+n).run();
      for(const n of [1,2,3,4,5])await d1.prepare("INSERT INTO public__websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES(?,'youtube',?,?,?)").bind(id(400+n),'provider-'+n,'event-'+n,stamp(f.now-(n===4?31*60000:0))).run();
      await runtime.drainWebsubEvents(new AbortController().signal,store);
      assert.equal((await rowState(streamOnly)).last_polled_at,null);assert.equal((await rowState(shared)).last_polled_at,null);
      const rows=(await d1.prepare('SELECT platform_channel_id,processed_at FROM public__websub_event ORDER BY platform_channel_id').all()).results;
      assert.deepEqual(rows.filter(r=>r.processed_at!==null).map(r=>r.platform_channel_id),['provider-1','provider-4']);assert.equal(calls,1);assert.equal(f.pgCalls,0);
      // A separate old-orphan page cannot settle more than the existing fifty.
      await d1.prepare('DELETE FROM public__websub_event').run();
      for(let n=1;n<=55;n++)await d1.prepare("INSERT INTO public__websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES(?,'youtube','ownerless',?,?)").bind(id(500+n),'orphan-'+n,stamp(f.now-31*60000)).run();
      await runtime.drainWebsubEvents(new AbortController().signal,store);
      assert.equal(await d1.prepare('SELECT count(*) n FROM public__websub_event WHERE processed_at IS NOT NULL').first('n'),50);
    });
  } finally { await mf?.dispose(); delete globalThis.__d1PollRuntime; rmSync(dir,{recursive:true,force:true}); }
});
