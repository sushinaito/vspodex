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
const fixture = root + 'scripts/d1-migration/fixtures/web-channel-playlists-source.ts';
assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'), 'b5b92e483bb04c7782d9c583b8b2aaa5c80b8a7adbb4145cce7be91a8e96e697');
const req = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(web.resolve('wrangler/package.json'));
const { PGlite } = req('@electric-sql/pglite'), { drizzle } = req('drizzle-orm/pglite');
const id = n => 'abcd0000-0000-4000-8000-' + String(n).padStart(12, '0');
const q = v => '"' + v.replaceAll('"', '""') + '"';

test('actual channel-playlist readers preserve frozen PostgreSQL on real local D1', async t => {
  const dir = mkdtempSync(tmpdir() + '/d1-web-channel-playlists-');
  let pg, mf, calls = 0, reads = 0, writes = 0, bytes = 0, mutate, after;
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw Error('Unadmitted provider request'); };
    const bundle = await tools('esbuild').build({ stdin: { resolveDir: root, contents: `
      export {createD1ChannelPlaylistReadStore} from './apps/web/lib/channel-playlists/d1-read-store.ts';
      export {createPostgresChannelPlaylistReadStore} from './apps/web/lib/channel-playlists/postgres-read-store.ts';
      export * as queries from './apps/web/lib/channel-playlists/queries.ts';
      export * as original from 'source:queries';
      export * as sourceSchema from './packages/db/src/schema.ts';
      export {withQueryAbort} from './packages/db/src/query-abort.ts';` },
      bundle: true, write: false, format: 'esm', platform: 'node', tsconfig: root + 'apps/web/tsconfig.json',
      banner: { js: "import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);" },
      plugins: [{ name: 'offline-channel-playlists', setup(b) {
        b.onResolve({ filter: /^source:queries$/ }, () => ({ path: 'queries', namespace: 'source' }));
        b.onLoad({ filter: /.*/, namespace: 'source' }, () => ({ contents: readFileSync(fixture, 'utf8'), resolveDir: root + 'apps/web/lib/channel-playlists', loader: 'ts' }));
        const aliases = { '@/lib/channel-playlists/read-store': 'store', '@tsukimi/db': 'db', postgres: 'pg', '@/lib/db/build-time': 'build' };
        b.onResolve({ filter: /.*/ }, a => aliases[a.path] ? { path: aliases[a.path], namespace: 'offline' } : null);
        b.onLoad({ filter: /.*/, namespace: 'offline' }, a => ({ resolveDir: root, contents: ({
          store: 'export function getChannelPlaylistReadStore(){return globalThis.__cpStore}',
          db: `export * from './packages/db/src/index.ts';export function getDb(){globalThis.__cpPgCalls++;if(!globalThis.__cpPg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__cpPg}`,
          pg: 'export default function(){throw Error("Forbidden PostgreSQL connection")}',
          build: 'export function skipBuildTimeQuery(){return globalThis.__cpBuild}',
        })[a.path] }));
      } }],
    });
    writeFileSync(dir + '/runtime.mjs', bundle.outputFiles[0].text);
    const r = await import(pathToFileURL(dir + '/runtime.mjs'));
    pg = new PGlite();
    for (const e of catalog.enums) await pg.exec('CREATE TYPE ' + q(e.name) + ' AS ENUM(' + e.labels.map(v => "'" + v + "'").join(',') + ')');
    const tables = ['channel', 'stream', 'channel_playlist', 'channel_playlist_item'];
    for (const name of tables) {
      const table = catalog.tables.find(t => t.name === name), before = tables.slice(0, tables.indexOf(name));
      const defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
      for (const c of table.constraints.filter(c => ['p', 'u', 'c', 'f'].includes(c.kind) && (c.kind !== 'f' || before.includes(c.refTable)))) defs.push(c.definition.replace(/ NOT VALID$/, ''));
      await pg.exec('CREATE TABLE ' + q(name) + '(' + defs.join(',') + ')');
      for (const ix of table.indexes.filter(i => i.method === 'btree' && !i.primary && !table.constraints.some(c => c.name === i.name))) await pg.exec(ix.definition);
    }
    assert.equal((await pg.query('SELECT datcollate FROM pg_database WHERE datname=current_database()')).rows[0].datcollate, 'C');
    const sourceDb = drizzle(pg, { schema: r.sourceSchema });
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'web-channel-playlists', modules: true,
      script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'web-channel-playlists-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) await d1.prepare(s.sql).run();
    const raw = new WeakMap(), wrap = s => { const w = { bind: (...v) => wrap(s.bind(...v)) }; raw.set(w, s); return w; };
    const binding = { prepare: sql => wrap(d1.prepare(sql)), batch: async ss => {
      calls++; const rows = await d1.batch(ss.map(s => raw.get(s)));
      for (const row of rows) { reads += row.meta.rows_read; writes += row.meta.rows_written; }
      bytes += Buffer.byteLength(JSON.stringify(rows)); await after?.(); return mutate ? mutate(rows) : rows;
    } };
    const native = r.createD1ChannelPlaylistReadStore(binding);
    globalThis.__cpStore = native;
    const meter = () => { calls = reads = writes = bytes = 0; };
    const put = async (name, rows) => { for (const row of rows) {
      const keys = Object.keys(row), table = catalog.tables.find(t => t.name === name);
      await pg.query('INSERT INTO ' + name + '(' + keys.map(q).join(',') + ')VALUES(' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')', keys.map(k => row[k]));
      await d1.prepare('INSERT INTO public__' + name + '(' + keys.map(q).join(',') + ')VALUES(' + keys.map(() => '?').join(',') + ')').bind(...keys.map(k => table.columns.find(c => c.name === k).type === 'boolean' ? Number(row[k]) : row[k])).run();
    } };
    const source = async (name, ...args) => { globalThis.__cpPg = sourceDb; try { return await r.original[name](...args); } finally { globalThis.__cpPg = undefined; } };
    const compare = async (name, ...args) => {
      const expected = await source(name, ...args); globalThis.__cpPgCalls = 0;
      const actual = await r.queries[name](...args); assert.equal(globalThis.__cpPgCalls, 0); assert.deepEqual(actual, expected); return actual;
    };
    const reset = async () => {
      after = mutate = null; globalThis.__cpBuild = false; globalThis.__cpStore = native;
      for (const name of [...tables].reverse()) { await d1.prepare('DELETE FROM public__' + name).run(); await pg.exec('DELETE FROM ' + name); }
      globalThis.__cpPgCalls = 0; meter();
    };
    const seed = async () => {
      await put('channel', [1, 2].map(n => ({ id: id(n), slug: 'channel-' + n, display_name: 'Channel ' + n, primary_platform: 'youtube' })));
      await put('stream', [{ id: id(9), channel_id: id(1), platform: 'youtube', platform_video_id: 'linked', title: 'Linked stream', status: 'ended' }]);
      await put('channel_playlist', [
        { id: id(10), channel_id: id(1), platform: 'youtube', platform_playlist_id: 'a', title: 'a', description: 'Description 日本語', thumbnail_url: 'https://example.test/a', item_count: 200, is_hidden: false, refreshed_at: '2026-09-29T01:02:03.123456Z' },
        { id: id(11), channel_id: id(1), platform: 'youtube', platform_playlist_id: 'b', title: 'A', description: null, thumbnail_url: null, item_count: 200, is_hidden: false, refreshed_at: '2026-09-28T01:02:03.000000Z' },
        { id: id(12), channel_id: id(1), platform: 'youtube', platform_playlist_id: 'c', title: 'Hidden', description: null, thumbnail_url: null, item_count: 999, is_hidden: true, refreshed_at: '2026-09-27T01:02:03.000000Z' },
        { id: id(13), channel_id: id(2), platform: 'youtube', platform_playlist_id: 'd', title: 'Foreign channel', description: null, thumbnail_url: null, item_count: 999, is_hidden: false, refreshed_at: '2026-09-27T01:02:03.000000Z' },
        { id: id(14), channel_id: id(1), platform: 'twitch', platform_playlist_id: 'e', title: 'Other platform', description: null, thumbnail_url: null, item_count: 999, is_hidden: false, refreshed_at: '2026-09-27T01:02:03.000000Z' },
      ]);
      await put('channel_playlist_item', Array.from({ length: 200 }, (_, n) => ({ playlist_id: id(10), position: 199 - n,
        platform_video_id: 'v-' + n, title: n % 2 ? null : 'Title 日本語 ' + n, thumbnail_url: n % 2 ? null : 'https://example.test/' + n, stream_id: n === 0 ? id(9) : null })));
    };
    await t.test('list and 200-item detail preserve order, projection, nullable values and exact source Date DTO', async () => {
      await reset(); await seed();
      const list = await compare('listChannelPlaylists', id(1).toUpperCase()); assert.deepEqual(list.map(r => r.id), [id(11), id(10)]);
      meter(); const detail = await compare('getPlaylistForChannel', id(1).toUpperCase(), id(10).toUpperCase());
      assert.equal(detail.items.length, 200); assert.equal(detail.items[0].position, 0); assert.ok(detail.refreshedAt instanceof Date);
      assert.equal(detail.refreshedAt.toISOString(), '2026-09-29T01:02:03.123Z'); assert.equal(calls, 1); assert.equal(writes, 0);
      assert.ok(reads <= 1000); assert.ok(bytes <= 65536); t.diagnostic(JSON.stringify({ case: '200-item detail', calls, reads, writes, bytes }));
    });
    await t.test('wrong channel, hidden, empty and platform distinctions match source without leaking item rows', async () => {
      await reset(); await seed();
      for (const [channel, playlist] of [[1, 12], [1, 13], [2, 10], [1, 999]]) {
        meter(); assert.equal(await compare('getPlaylistForChannel', id(channel), id(playlist)), null); assert.ok(bytes < 1024); assert.equal(writes, 0);
      }
      assert.deepEqual((await compare('getPlaylistForChannel', id(1), id(11))).items, []);
      assert.ok(await compare('getPlaylistForChannel', id(1), id(14))); // detail is intentionally platform-agnostic
      assert.deepEqual(await compare('listChannelPlaylists', id(999)), []);
      await pg.query('UPDATE channel_playlist SET is_hidden=true WHERE id=$1', [id(10)]);
      await d1.prepare('UPDATE public__channel_playlist SET is_hidden=1 WHERE id=?').bind(id(10)).run();
      assert.equal(await compare('getPlaylistForChannel', id(1), id(10)), null);
    });
    await t.test('extracted PostgreSQL default remains source-equivalent and build skip makes no database call', async () => {
      await reset(); await seed(); const expected = await source('getPlaylistForChannel', id(1), id(10));
      globalThis.__cpStore = r.createPostgresChannelPlaylistReadStore(); globalThis.__cpPg = sourceDb;
      assert.deepEqual(await r.queries.getPlaylistForChannel(id(1), id(10)), expected); globalThis.__cpPg = undefined;
      globalThis.__cpBuild = true; meter(); globalThis.__cpPgCalls = 0;
      assert.deepEqual(await r.queries.listChannelPlaylists('bad'), []); assert.equal(await r.queries.getPlaylistForChannel('bad', 'bad'), null);
      assert.equal(calls, 0); assert.equal(globalThis.__cpPgCalls, 0);
    });
    await t.test('abort and invalid inputs reject before dispatch; invalid, over-byte and unknown receipts never retry or fallback', async () => {
      await reset(); await seed(); meter();
      await assert.rejects(r.queries.listChannelPlaylists('bad'));
      await assert.rejects(r.queries.getPlaylistForChannel(id(1), 'bad'));
      await assert.rejects(r.withQueryAbort(AbortSignal.abort(), () => r.queries.listChannelPlaylists(id(1)))); assert.equal(calls, 0);
      for (const change of [rows => { delete rows[0].meta.rows_read; return rows; }, rows => { rows[0].success = false; return rows; }, rows => { rows[0].meta.rows_written = 1; return rows; }, rows => rows.slice(0, 1)]) {
        mutate = change; meter(); await assert.rejects(r.queries.getPlaylistForChannel(id(1), id(10))); assert.equal(calls, 1);
      }
      mutate = null; after = () => { throw Error('Lost read acknowledgement'); }; meter();
      await assert.rejects(r.queries.listChannelPlaylists(id(1)), /Lost read acknowledgement/); assert.equal(calls, 1);
      after = null; await d1.prepare('UPDATE public__channel_playlist SET description=? WHERE id=?').bind('x'.repeat(4500000), id(10)).run();
      meter(); await assert.rejects(r.queries.listChannelPlaylists(id(1))); assert.equal(calls, 1); assert.equal(writes, 0); assert.equal(globalThis.__cpPgCalls, 0);
    });
    await t.test('cardinality sentinels reject overflow rather than truncate source data', async () => {
      await reset(); await seed();
      await d1.prepare(`WITH RECURSIVE ns(n) AS(VALUES(1) UNION ALL SELECT n+1 FROM ns WHERE n<1000)
        INSERT INTO public__channel_playlist(id,channel_id,platform,platform_playlist_id,title)
        SELECT '10000000-0000-4000-8000-'||printf('%012d',n),?,'youtube','extra-'||n,'Extra '||n FROM ns`).bind(id(1)).run();
      meter(); await assert.rejects(r.queries.listChannelPlaylists(id(1))); assert.equal(calls, 1);
      await d1.prepare(`WITH RECURSIVE ns(n) AS(VALUES(200) UNION ALL SELECT n+1 FROM ns WHERE n<10000)
        INSERT INTO public__channel_playlist_item(playlist_id,position,platform_video_id) SELECT ?,n,'extra-'||n FROM ns`).bind(id(10)).run();
      meter(); await assert.rejects(r.queries.getPlaylistForChannel(id(1), id(10))); assert.equal(calls, 1); assert.equal(writes, 0);
    });
  } finally {
    await mf?.dispose(); await pg?.close(); globalThis.fetch = savedFetch;
    for (const k of Object.keys(globalThis).filter(k => k.startsWith('__cp'))) delete globalThis[k];
    rmSync(dir, { recursive: true, force: true });
  }
});
