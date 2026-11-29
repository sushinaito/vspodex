import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const fixtures = { event: ['web-event-participation', 'f945331735a9f5f7ddd9387392becb33d5fa1adfa958006a8148e42907391a3c'], og: ['web-og-thumbnail', '2d0ca389c8401379923c35d66747564fbbc5c3c8e94514a72523fdb45113c2d5'] };
const fixture = n => root + 'scripts/d1-migration/fixtures/' + fixtures[n][0] + '-source.ts';
for (const [n, [, hash]] of Object.entries(fixtures)) assert.equal(createHash('sha256').update(readFileSync(fixture(n))).digest('hex'), hash);
const req = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url)), tools = createRequire(web.resolve('wrangler/package.json'));
const { PGlite } = req('@electric-sql/pglite'), { drizzle } = req('drizzle-orm/pglite');
const id = n => 'abcd0000-0000-4000-8000-' + String(n).padStart(12, '0');
const q = v => '"' + v.replaceAll('"', '""') + '"';
const NOW = '2026-09-29T12:00:00.000000Z';

test('actual public event and OG reads match frozen PostgreSQL on real local D1', async t => {
  const dir = mkdtempSync(tmpdir() + '/d1-public-event-og-'); let pg, mf, mutate, after, calls = 0, reads = 0, writes = 0, bytes = 0;
  const savedFetch = globalThis.fetch, savedCache = process.env.WEB_PUBLIC_READ_CACHE_ENABLED;
  try {
    globalThis.fetch = async () => { throw Error('Unadmitted provider request'); };
    process.env.WEB_PUBLIC_READ_CACHE_ENABLED = '0';
    const built = await tools('esbuild').build({ stdin: { resolveDir: root, contents: `
      export {createD1EventParticipationReadStore} from './apps/web/lib/events/d1-participation-store.ts';
      export {createPostgresEventParticipationReadStore} from './apps/web/lib/events/postgres-participation-store.ts';
      export {createD1OgReadStore} from './apps/web/lib/og/d1-read-store.ts';
      export {createPostgresOgReadStore} from './apps/web/lib/og/postgres-read-store.ts';
      export * as event from './apps/web/lib/events/queries.ts'; export * as og from './apps/web/lib/og/queries.ts';
      export * as originalEvent from 'source:event'; export * as originalOg from 'source:og';
      export {withQueryAbort} from './packages/db/src/query-abort.ts';` },
      bundle: true, write: false, format: 'esm', platform: 'node', tsconfig: root + 'apps/web/tsconfig.json',
      banner: { js: "import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);" },
      plugins: [{ name: 'offline-event-og', setup(b) {
        b.onResolve({ filter: /^source:/ }, a => ({ path: a.path.slice(7), namespace: 'source' }));
        b.onLoad({ filter: /.*/, namespace: 'source' }, a => ({ contents: readFileSync(fixture(a.path), 'utf8'), resolveDir: root + 'apps/web/lib/' + (a.path === 'event' ? 'events' : 'og'), loader: 'ts' }));
        const aliases = { '@/lib/events/participation-store': 'eventStore', '@/lib/og/read-store': 'ogStore', '@tsukimi/db': 'db', postgres: 'pg', '@/lib/db/build-time': 'build', '@/lib/quota-savings': 'quota' };
        b.onResolve({ filter: /.*/ }, a => aliases[a.path] ? { path: aliases[a.path], namespace: 'offline' } : null);
        b.onLoad({ filter: /.*/, namespace: 'offline' }, a => ({ resolveDir: root, contents: ({
          eventStore: 'export function getEventParticipationReadStore(){return globalThis.__eoEventStore}',
          ogStore: 'export function getOgReadStore(){return globalThis.__eoOgStore}',
          db: `export * from './packages/db/src/index.ts';export function getDb(){globalThis.__eoPgCalls++;if(!globalThis.__eoPg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__eoPg}`,
          pg: 'export default function(){throw Error("Forbidden PostgreSQL connection")}',
          build: 'export function skipBuildTimeQuery(){return globalThis.__eoBuild}',
          quota: 'export function webQuotaSavingsEnabled(){return true}',
        })[a.path] }));
      } }],
    });
    writeFileSync(dir + '/runtime.mjs', built.outputFiles[0].text); const r = await import(pathToFileURL(dir + '/runtime.mjs'));
    pg = new PGlite();
    await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$SELECT '${NOW}'::timestamptz$$;SET search_path=public,pg_catalog`);
    for (const e of catalog.enums) await pg.exec('CREATE TYPE ' + q(e.name) + ' AS ENUM(' + e.labels.map(v => "'" + v + "'").join(',') + ')');
    const guard = readFileSync(root + 'packages/db/migrations/0100_reject_wrong_kamito_account.sql', 'utf8'), guardStart = guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');
    await pg.exec(guard.slice(guardStart, guard.indexOf('$function$;', guardStart) + '$function$;'.length));
    const tables = ['channel', 'stream', 'stream_event', 'stream_event_stream', 'external_streamer', 'external_stream', 'clip_channel', 'clip_video'];
    for (const name of tables) {
      const table = catalog.tables.find(t => t.name === name), before = tables.slice(0, tables.indexOf(name));
      const defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
      for (const c of table.constraints.filter(c => ['p', 'u', 'c', 'f'].includes(c.kind) && (c.kind !== 'f' || before.includes(c.refTable)))) defs.push(c.definition.replace(/ NOT VALID$/, ''));
      await pg.exec('CREATE TABLE ' + q(name) + '(' + defs.join(',') + ')');
      for (const ix of table.indexes.filter(i => i.method === 'btree' && !i.primary && !table.constraints.some(c => c.name === i.name))) await pg.exec(ix.definition);
    }
    const pgDb = drizzle(pg), sourceDb = { execute: async (...args) => (await pgDb.execute(...args)).rows };
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'public-event-og', modules: true, script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'public-event-og-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) await d1.prepare(s.sql.replaceAll("'now'", "'" + NOW + "'")).run();
    const raw = new WeakMap(), wrap = s => { const w = { bind: (...v) => wrap(s.bind(...v)) }; raw.set(w, s); return w; };
    const binding = { prepare: sql => wrap(d1.prepare(sql.replaceAll("'now'", "'" + NOW + "'"))), batch: async ss => {
      calls++; const rows = await d1.batch(ss.map(s => raw.get(s))); for (const row of rows) { reads += row.meta.rows_read; writes += row.meta.rows_written; }
      bytes += Buffer.byteLength(JSON.stringify(rows)); await after?.(); return mutate ? mutate(rows) : rows;
    } };
    const eventStore = r.createD1EventParticipationReadStore(binding), ogStore = r.createD1OgReadStore(binding);
    const meter = () => { calls = reads = writes = bytes = 0; };
    const put = async (name, rows) => { for (const row of rows) {
      const keys = Object.keys(row), table = catalog.tables.find(t => t.name === name);
      await pg.query('INSERT INTO ' + name + '(' + keys.map(q).join(',') + ')VALUES(' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')', keys.map(k => row[k]));
      await d1.prepare('INSERT INTO public__' + name + '(' + keys.map(q).join(',') + ')VALUES(' + keys.map(() => '?').join(',') + ')').bind(...keys.map(k => table.columns.find(c => c.name === k).type === 'boolean' ? Number(row[k]) : row[k])).run();
    } };
    const source = async (kind, name, ...args) => { globalThis.__eoPg = sourceDb; try { return await r[kind === 'event' ? 'originalEvent' : 'originalOg'][name](...args); } finally { globalThis.__eoPg = undefined; } };
    const compare = async (kind, name, ...args) => { const expected = await source(kind, name, ...args); globalThis.__eoPgCalls = 0; const actual = await r[kind][name](...args); assert.equal(globalThis.__eoPgCalls, 0); assert.deepEqual(actual, expected); return actual; };
    const event = (...args) => compare('event', 'getStreamEventParticipation', ...args), og = (...args) => compare('og', 'getStreamPreviewThumbnail', ...args);
    const reset = async () => {
      mutate = after = null; globalThis.__eoBuild = false; process.env.WEB_PUBLIC_READ_CACHE_ENABLED = '0'; delete globalThis.__tsukimiPublicReadCacheV1;
      globalThis.__eoEventStore = eventStore; globalThis.__eoOgStore = ogStore;
      for (const name of [...tables].reverse()) { await d1.prepare('DELETE FROM public__' + name).run(); await pg.exec('DELETE FROM ' + name); }
      globalThis.__eoPgCalls = 0; meter();
    };
    const seedEvent = async (count = 40) => {
      await put('channel', Array.from({ length: count }, (_, n) => ({ id: id(n + 1), slug: 'channel-' + n, display_name: 'Channel ' + n, primary_platform: 'youtube', is_active: true, review_status: 'approved' })));
      await put('stream', Array.from({ length: count }, (_, n) => ({ id: id(100 + n), channel_id: id(n + 1), platform: 'youtube', platform_video_id: 'stream-' + n, title: 'Stream ' + n, status: n % 2 ? 'scheduled' : 'live', is_hidden: false, actual_start_at: n % 2 ? null : NOW, scheduled_start_at: NOW, created_at: NOW })));
      await put('stream_event', [{ id: id(500), slug: 'event', title: 'Event 日本語', detection_method: 'hashtag' }]);
      await put('stream_event_stream', Array.from({ length: count }, (_, n) => ({ stream_id: id(100 + n), event_id: id(500) })));
    };
    const update = async (table, column, value, key, rowId) => {
      await pg.query(`UPDATE ${table} SET ${column}=$1 WHERE ${key}=$2`, [value, rowId]);
      await d1.prepare(`UPDATE public__${table} SET ${column}=? WHERE ${key}=?`).bind(typeof value === 'boolean' ? Number(value) : value, rowId).run();
    };
    await t.test('event distinct-channel size, stable live-first top30 and source ownership match', async () => {
      await reset(); await seedEvent(); meter(); const result = await event(id(100).toUpperCase());
      assert.equal(result.totalChannels, 40); assert.equal(result.participants.length, 30); assert.equal(result.participants[0].channelSlug, 'channel-2');
      assert.equal(calls, 1); assert.equal(writes, 0); assert.ok(reads <= 1000, '40-member indexed query must not repeat event-size aggregation per participant'); assert.ok(bytes < 20000); t.diagnostic(JSON.stringify({ case: '40-channel event top30', calls, reads, writes, bytes }));
      await put('stream', [{ id: id(600), channel_id: id(2), platform: 'twitch', platform_video_id: 'live-duplicate', title: 'Same channel', status: 'live', actual_start_at: NOW }]);
      await put('stream_event_stream', [{ stream_id: id(600), event_id: id(500) }]);
      assert.equal((await event(id(100))).participants.find(p => p.channelSlug === 'channel-1').platform, 'twitch');
      assert.equal(await event(id(999)), null);
    });
    await t.test('small-event gate uses all channels but participant rows honor visibility, exact6h and organization policy', async () => {
      await reset(); await seedEvent(6); assert.equal(await event(id(100)), null);
      await reset(); await seedEvent(12);
      await update('channel', 'is_active', false, 'id', id(2)); await update('channel', 'review_status', 'pending', 'id', id(3));
      await update('stream', 'is_hidden', true, 'id', id(103)); await update('channel', 'slug', 'vspo-official', 'id', id(5));
      await update('stream', 'scheduled_start_at', '2026-09-29T18:00:00.000001Z', 'id', id(105));
      await update('stream', 'actual_start_at', '2026-09-29T06:00:00.000000Z', 'id', id(106));
      await update('stream', 'scheduled_start_at', '2026-09-29T05:59:59.999999Z', 'id', id(107));
      await update('stream', 'status', 'ended', 'id', id(108));
      const result = await event(id(100)); assert.equal(result.totalChannels, 12);
      assert.deepEqual(result.participants.map(p => p.channelSlug), ['channel-6', 'channel-10', 'channel-9', 'channel-11']);
    });
    await t.test('social cards keep roster-null precedence, moderation/expiry and case-sensitive Twitch schedule exclusion', async () => {
      await reset(); await seedEvent(1);
      await put('external_streamer', [{ id: id(700), raw_name: 'External', review_status: 'approved' }]);
      await put('external_stream', [{ id: id(701), external_streamer_id: id(700), platform: 'youtube', platform_video_id: 'stream-0', thumbnail_url: 'external', expires_at: '2026-09-29T12:00:00.000001Z' }]);
      await put('clip_channel', [{ id: id(800), platform_channel_id: 'clip-channel', review_status: 'approved' }]);
      await put('clip_video', [{ id: id(801), clip_channel_id: id(800), platform_video_id: 'stream-0', title: 'Clip', thumbnail_url: 'clip', status: 'visible' }]);
      assert.equal(await og('youtube', 'stream-0'), null);
      await update('stream', 'is_hidden', true, 'id', id(100)); assert.equal(await og('youtube', 'stream-0'), 'external');
      await update('external_stream', 'expires_at', NOW, 'id', id(701)); assert.equal(await og('youtube', 'stream-0'), 'clip');
      await update('clip_channel', 'review_status', 'pending', 'id', id(800)); assert.equal(await og('youtube', 'stream-0'), null);
      await update('stream', 'is_hidden', false, 'id', id(100)); await update('stream', 'platform', 'twitch', 'id', id(100)); await update('stream', 'thumbnail_url', 'roster', 'id', id(100));
      for (const [video, expected] of [['schedule:test', null], ['Schedule:test', 'roster']]) { await update('stream', 'platform_video_id', video, 'id', id(100)); assert.equal(await og('twitch', video), expected); }
    });
    await t.test('thumbnail clip lookup stays indexed with3000 unrelated clips and preserves either source platform', async () => {
      await reset(); await seedEvent(1);
      await put('clip_channel', [{ id: id(800), platform_channel_id: 'clip-channel', review_status: 'approved' }]);
      await pg.query(`INSERT INTO clip_video(id,clip_channel_id,platform,platform_video_id,title,status)
        SELECT ('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1::uuid,'youtube','unrelated-'||n,'Clip','visible' FROM generate_series(1,3000) ns(n)`, [id(800)]);
      await d1.prepare(`WITH RECURSIVE ns(n) AS(VALUES(1) UNION ALL SELECT n+1 FROM ns WHERE n<3000)
        INSERT INTO public__clip_video(id,clip_channel_id,platform,platform_video_id,title,status)
        SELECT '10000000-0000-4000-8000-'||printf('%012d',n),?,'youtube','unrelated-'||n,'Clip','visible' FROM ns`).bind(id(800)).run();
      await put('clip_video', [{ id: id(9000), clip_channel_id: id(800), platform: 'twitch', platform_video_id: 'twitch-clip-id', title: 'Other platform', status: 'visible', thumbnail_url: 'twitch-clip' }]);
      for (const [video, expected] of [['stream-0', null], ['missing-video', null], ['twitch-clip-id', 'twitch-clip']]) {
        meter(); assert.equal(await og('youtube', video), expected);
        assert.equal(calls, 1); assert.ok(reads <= 30, 'OG must use clip platform/video point lookups instead of scanning visible clips');
        t.diagnostic(JSON.stringify({ case: '3000 unrelated clips/' + video, calls, reads, writes, bytes }));
      }
    });
    await t.test('default extracted PostgreSQL, existing public cache and build skip retain behavior', async () => {
      await reset(); await seedEvent(8); const expected = await source('event', 'getStreamEventParticipation', id(100));
      globalThis.__eoPg = sourceDb; globalThis.__eoEventStore = r.createPostgresEventParticipationReadStore();
      assert.deepEqual(await r.event.getStreamEventParticipation(id(100)), expected); globalThis.__eoPg = undefined; globalThis.__eoEventStore = eventStore;
      process.env.WEB_PUBLIC_READ_CACHE_ENABLED = '1'; meter(); await r.event.getStreamEventParticipation(id(100)); await r.event.getStreamEventParticipation(id(100)); assert.equal(calls, 1);
      globalThis.__eoBuild = true; meter(); assert.equal(await r.og.getStreamPreviewThumbnail('youtube', 'stream-0'), null); assert.equal(calls, 0);
    });
    await t.test('receipt, abort and input failures do not retry, write or invoke PostgreSQL', async () => {
      await reset(); await seedEvent(8); meter(); await assert.rejects(eventStore.rows('bad')); await assert.rejects(ogStore.thumbnail('invalid', 'v'));
      await assert.rejects(r.withQueryAbort(AbortSignal.abort(), () => r.event.getStreamEventParticipation(id(100)))); assert.equal(calls, 0);
      for (const change of [rows => { delete rows[0].meta.size_after; return rows; }, rows => { rows[0].meta.rows_written = 1; return rows; }, rows => { rows[0].success = false; return rows; }]) {
        mutate = change; meter(); await assert.rejects(r.event.getStreamEventParticipation(id(100))); assert.equal(calls, 1);
      }
      mutate = null; after = () => { throw Error('Lost read acknowledgement'); }; meter(); await assert.rejects(r.og.getStreamPreviewThumbnail('youtube', 'stream-0')); assert.equal(calls, 1);
      after = null; await d1.prepare('UPDATE public__stream SET thumbnail_url=? WHERE id=?').bind('x'.repeat(140000), id(100)).run();
      meter(); await assert.rejects(r.og.getStreamPreviewThumbnail('youtube', 'stream-0')); assert.equal(calls, 1); assert.equal(writes, 0); assert.equal(globalThis.__eoPgCalls, 0);
    });
  } finally {
    await mf?.dispose(); await pg?.close(); globalThis.fetch = savedFetch;
    if (savedCache === undefined) delete process.env.WEB_PUBLIC_READ_CACHE_ENABLED; else process.env.WEB_PUBLIC_READ_CACHE_ENABLED = savedCache;
    delete globalThis.__tsukimiPublicReadCacheV1; for (const k of Object.keys(globalThis).filter(k => k.startsWith('__eo'))) delete globalThis[k];
    rmSync(dir, { recursive: true, force: true });
  }
});
