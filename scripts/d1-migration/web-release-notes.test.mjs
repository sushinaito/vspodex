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
const hashes = {
  read: '2cb8b7d299823dffc9d4d66ce5792b80abe4f5fffb0625e4d02c64edc7cc1ab7',
  actions: '6be021c328aaf6edebff19eb0d6ca20ea4a818be3a4f0f796d1751d9a0295909',
  'admin-list': '11f37a6d45c7ef8829fb743807ebd6dd939af673eaed2ce52af93a8769edd111',
  'admin-detail': '97a96fd0b07edba4646fbf258dbd483c02fd13d01d18107b3815ae941c78ca49',
};
const fixture = name => root + 'scripts/d1-migration/fixtures/web-release-notes-' + name + '-source.' + (name.startsWith('admin') ? 'tsx' : 'ts');
for (const [name, hash] of Object.entries(hashes)) assert.equal(createHash('sha256').update(readFileSync(fixture(name))).digest('hex'), hash);
const req = createRequire(new URL('../../packages/db/package.json', import.meta.url));
const web = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(web.resolve('wrangler/package.json'));
const { PGlite } = req('@electric-sql/pglite'), { drizzle } = req('drizzle-orm/pglite');
const id = n => 'a0000000-0000-4000-8000-' + String(n).padStart(12, '0');
const NOW = '2026-09-29T06:00:00.000000Z';
const q = value => '"' + value.replaceAll('"', '""') + '"';
const item = text => ({ kind: 'new', text: { en: text, ja: '更新 🎉' } });

test('release-note runtime matches frozen PostgreSQL on actual local workerd D1', async t => {
  const dir = mkdtempSync(tmpdir() + '/d1-release-notes-');
  let pg, mf, calls = 0, reads = 0, writes = 0, bytes = 0, after, mutate;
  const fetch = globalThis.fetch, editable = process.env.RELEASE_NOTES_EDITABLE;
  try {
    globalThis.fetch = async () => { throw Error('Unadmitted provider request'); };
    globalThis.__rnCacheEpoch = 0; globalThis.__rnCacheOptions = [];
    const built = await tools('esbuild').build({
      stdin: { resolveDir: root, contents: `
        export {createD1ReleaseNoteStore} from './apps/web/lib/release-notes/d1-store.ts';
        export {createPostgresReleaseNoteStore} from './apps/web/lib/release-notes/postgres-store.ts';
        export * as actions from './apps/web/lib/release-notes/actions.ts';
        export * as read from './apps/web/lib/release-notes/read.ts';
        export {default as adminList} from './apps/web/app/(account)/admin/updates/page.tsx';
        export {default as adminDetail} from './apps/web/app/(account)/admin/updates/[id]/page.tsx';
        export * as originalActions from 'source:actions'; export * as originalRead from 'source:read';
        export {default as originalAdminList} from 'source:admin-list';
        export {default as originalAdminDetail} from 'source:admin-detail';
        export * as sourceSchema from './packages/db/src/schema.ts';
        export {withQueryAbort} from './packages/db/src/query-abort.ts';`,
      }, bundle: true, write: false, format: 'esm', platform: 'node',
      banner: { js: "import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);" },
      tsconfig: root + 'apps/web/tsconfig.json',
      plugins: [{ name: 'offline-release-notes', setup(b) {
        b.onResolve({ filter: /^source:/ }, a => ({ path: a.path.slice(7), namespace: 'source' }));
        b.onLoad({ filter: /.*/, namespace: 'source' }, a => ({ contents: readFileSync(fixture(a.path), 'utf8'),
          resolveDir: root + (a.path === 'admin-list' ? 'apps/web/app/(account)/admin/updates' : a.path === 'admin-detail' ? 'apps/web/app/(account)/admin/updates/[id]' : 'apps/web/lib/release-notes'), loader: a.path.startsWith('admin') ? 'tsx' : 'ts' }));
        const aliases = { '@/lib/release-notes/store': 'store', '@tsukimi/db': 'db', postgres: 'pg',
          '@/lib/auth/session': 'auth', '@/lib/auth/admin': 'admin', 'next/cache': 'cache',
          '@/lib/cache/revalidate-public': 'public', '@/lib/db/build-time': 'build',
          '@/lib/cached-query': 'cached', 'server-only': 'empty', 'next/link': 'link', 'next/navigation': 'navigation' };
        b.onResolve({ filter: /_editor$/ }, () => ({ path: 'editor', namespace: 'offline' }));
        b.onResolve({ filter: /.*/ }, a => aliases[a.path] ? { path: aliases[a.path], namespace: 'offline' } : null);
        b.onLoad({ filter: /.*/, namespace: 'offline' }, a => ({ resolveDir: root, contents: ({
          store: 'export function getReleaseNoteStore(){return globalThis.__rnStore}',
          db: `export * from './packages/db/src/index.ts';export function getDb(){globalThis.__rnPgCalls++;if(!globalThis.__rnPg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__rnPg}`,
          pg: 'export default function(){throw Error("Forbidden PostgreSQL connection")}',
          auth: 'export async function getSession(){return globalThis.__rnSession}export function isAdmin(s){return !!s?.roles?.includes("admin")}',
          admin: 'export async function requireAdminPage(){globalThis.__rnAdminCalls++;if(!globalThis.__rnSession?.roles?.includes("admin"))throw Error("Not authorized.")}',
          cache: 'export function revalidateTag(...a){globalThis.__rnEffects.push(["tag",...a]);globalThis.__rnCacheEpoch++}export function revalidatePath(p){globalThis.__rnEffects.push(["private",p])}',
          public: 'export function revalidatePublicPath(p){globalThis.__rnEffects.push(["public",p])}',
          build: 'export function skipBuildTimeQuery(){return globalThis.__rnBuild}',
          cached: 'export function cachedQuery(fn,key,options){globalThis.__rnCacheOptions.push([key,options]);let epoch=-1,value;return ()=>{if(epoch!==globalThis.__rnCacheEpoch){epoch=globalThis.__rnCacheEpoch;value=fn()}return value}}',
          empty: '', link: 'export default "a"', navigation: 'export function notFound(){throw Error("Not found.")}',
          editor: 'export const ReleaseEditor="release-editor"',
        })[a.path] }));
      } }],
    });
    writeFileSync(dir + '/runtime.mjs', built.outputFiles[0].text);
    const r = await import(pathToFileURL(dir + '/runtime.mjs'));
    pg = new PGlite();
    // Match postgres.js constraint_name on the local PostgreSQL oracle driver.
    const pgQuery = pg.query.bind(pg);
    pg.query = async (...args) => { try { return await pgQuery(...args); } catch (error) { error.constraint_name = error.constraint; throw error; } };
    await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$SELECT '${NOW}'::timestamptz$$;SET search_path=public,pg_catalog`);
    const table = catalog.tables.find(t => t.name === 'release_note');
    const defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
    for (const c of table.constraints.filter(c => ['p', 'u', 'c'].includes(c.kind))) defs.push('CONSTRAINT ' + q(c.name) + ' ' + c.definition.replace(/ NOT VALID$/, ''));
    await pg.exec('CREATE TABLE release_note(' + defs.join(',') + ')');
    for (const ix of table.indexes.filter(i => i.method === 'btree' && !i.primary && !table.constraints.some(c => c.name === i.name))) await pg.exec(ix.definition);
    const sourceDb = drizzle(pg, { schema: r.sourceSchema });
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{ name: 'release-notes', modules: true,
      script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: { DB: 'release-notes-local' } }] }), telemetry: { enabled: false } });
    const d1 = await mf.getD1Database('DB');
    for (const s of buildSchema(catalog, { allowIncompleteForLocalTests: true }).statements) await d1.prepare(s.sql.replaceAll("'now'", "'" + NOW + "'")).run();
    const raw = new WeakMap();
    const wrap = statement => { const out = { bind: (...v) => wrap(statement.bind(...v)) }; raw.set(out, statement); return out; };
    const binding = { prepare: sql => wrap(d1.prepare(sql.replaceAll("'now'", "'" + NOW + "'"))), batch: async ss => {
      calls++; const rows = await d1.batch(ss.map(s => raw.get(s)));
      for (const row of rows) { reads += row.meta.rows_read; writes += row.meta.rows_written; }
      bytes += Buffer.byteLength(JSON.stringify(rows)); await after?.(); return mutate ? mutate(rows) : rows;
    } };
    globalThis.__rnStore = r.createD1ReleaseNoteStore(binding);
    const meter = () => { calls = reads = writes = bytes = 0; };
    const source = async fn => { globalThis.__rnPg = sourceDb; try { return await fn(); } finally { globalThis.__rnPg = undefined; } };
    const put = async values => { for (const row of values) {
      const keys = Object.keys(row), vals = keys.map(k => row[k]);
      await pg.query('INSERT INTO release_note(' + keys.map(q).join(',') + ')VALUES(' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')', vals);
      // The transfer retains PostgreSQL's canonical JSONB text, including locale key order.
      const canonicalItems = (await pg.query('SELECT items::text AS doc FROM release_note WHERE id=$1', [row.id])).rows[0].doc;
      await d1.prepare('INSERT INTO public__release_note(' + keys.map(q).join(',') + ')VALUES(' + keys.map(() => '?').join(',') + ')').bind(...keys.map(k => k === 'items' ? canonicalItems : row[k])).run();
    } };
    const normalize = rows => rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k,
      v === null ? null : k === 'items' ? typeof v === 'string' ? JSON.parse(v) : v : k.endsWith('_at') ? new Date(v).toISOString() : k === 'release_date' && v instanceof Date ? v.toISOString().slice(0, 10) : v])));
    const snapshot = async () => assert.deepEqual(normalize((await d1.prepare('SELECT * FROM public__release_note ORDER BY release_date').all()).results), normalize((await pg.query('SELECT * FROM release_note ORDER BY release_date')).rows));
    const action = async (name, ...args) => {
      globalThis.__rnEffects = []; const expected = await source(() => r.originalActions[name](...args)), effects = globalThis.__rnEffects;
      globalThis.__rnEffects = []; globalThis.__rnPgCalls = 0;
      const actual = await r.actions[name](...args); assert.equal(globalThis.__rnPgCalls, 0);
      if (name === 'saveReleaseNoteAction' && !args[0].id && expected.ok && actual.ok) {
        assert.match(actual.id, /^[0-9a-f-]{36}$/); await pg.query('UPDATE release_note SET id=$1 WHERE id=$2', [actual.id, expected.id]); expected.id = actual.id;
      }
      assert.deepEqual(actual, expected); assert.deepEqual(globalThis.__rnEffects, effects); await snapshot(); return actual;
    };
    const element = value => {
      if (value === null || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(element);
      if (value.$$typeof) return { type: typeof value.type === 'function' ? value.type.name : value.type, key: value.key, props: element(value.props) };
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, element(v)]));
    };
    const read = async (name, ...args) => {
      const original = name === 'published' ? r.originalRead.getPublishedReleaseNotes : r['original' + name[0].toUpperCase() + name.slice(1)];
      const actual = name === 'published' ? r.read.getPublishedReleaseNotes : r[name];
      const expected = await source(() => original(...args)); globalThis.__rnPgCalls = 0;
      const result = await actual(...args); assert.equal(globalThis.__rnPgCalls, 0); assert.deepEqual(element(result), element(expected)); return result;
    };
    const reset = async () => {
      after = mutate = null; await pg.exec('DELETE FROM release_note'); await d1.prepare('DELETE FROM public__release_note').run();
      globalThis.__rnSession = { roles: ['admin'] }; globalThis.__rnEffects = []; globalThis.__rnPgCalls = 0; globalThis.__rnAdminCalls = 0;
      globalThis.__rnBuild = false; globalThis.__rnCacheEpoch++; process.env.RELEASE_NOTES_EDITABLE = '1'; meter();
    };
    const input = overrides => ({ id: id(1), releaseDate: '2026-09-29', items: [item(' Update ')], publish: false, ...overrides });
    await t.test('public published visibility, malformed filtering, order, SQL limits and shared cache contract match source', async () => {
      await reset(); await put(Array.from({ length: 205 }, (_, n) => ({ id: id(n + 1), release_date: new Date(Date.UTC(2025, 0, n + 1)).toISOString().slice(0, 10), status: n === 204 ? 'draft' : 'published', items: n === 203 ? [{ invalid: true }] : [item('Release ' + n), { invalid: true }], published_at: n === 204 ? null : NOW })));
      const notes = await read('published'); assert.equal(notes.length, 59); assert.equal(notes[0].items.length, 1); assert.equal(calls, 1); assert.equal(writes, 0);
      t.diagnostic(JSON.stringify({ case: 'published60', calls, reads, writes, bytes }));
      await r.read.getPublishedReleaseNotes(); assert.equal(calls, 1);
      assert.ok(globalThis.__rnCacheOptions.every(([key, options]) => JSON.stringify([key, options]) === JSON.stringify([['release-notes:published:v1'], { revalidate: 86400, tags: ['release-notes'] }])));
      meter(); await read('adminList'); assert.equal(calls, 1); assert.equal(writes, 0); t.diagnostic(JSON.stringify({ case: 'admin200', calls, reads, writes, bytes }));
      const rows = await globalThis.__rnStore.list(); assert.equal(rows.length, 200); assert.equal(rows[0].status, 'draft');
      await read('adminDetail', { params: Promise.resolve({ id: id(205).toUpperCase() }) });
      meter(); await read('adminDetail', { params: Promise.resolve({ id: 'new' }) }); assert.equal(calls, 0);
    });
    await t.test('authorization, environment, invalid input and build-time guards dispatch no database work', async () => {
      await reset();
      for (const session of [null, { roles: ['moderator'] }, { roles: [] }]) { globalThis.__rnSession = session; await action('saveReleaseNoteAction', input()); await action('deleteReleaseNoteAction', id(1)); for (const page of [r.adminList, r.adminDetail]) await assert.rejects(page({ params: Promise.resolve({ id: 'new' }) }), /Not authorized/); }
      assert.equal(calls, 0); globalThis.__rnSession = { roles: ['admin'] }; process.env.RELEASE_NOTES_EDITABLE = '0'; await action('saveReleaseNoteAction', input()); await action('deleteReleaseNoteAction', id(1));
      process.env.RELEASE_NOTES_EDITABLE = '1';
      for (const bad of [{ id: 'bad' }, { releaseDate: '2026-02-30' }, { items: [] }, { items: [{ kind: 'new', text: { en: '  ', ja: '' } }] }, { items: [{ ...item('x'), links: [{ href: '//evil.invalid', label: { en: 'x' } }] }] }, { items: Array.from({ length: 30 }, () => ({ kind: 'new', text: { ja: '界'.repeat(600), en: '界'.repeat(600), 'zh-Hant': '界'.repeat(600), 'zh-Hans': '界'.repeat(600) } })) }]) await action('saveReleaseNoteAction', input(bad));
      await action('deleteReleaseNoteAction', 'bad'); assert.equal(calls, 0); assert.deepEqual(globalThis.__rnEffects, []);
      globalThis.__rnBuild = true; assert.deepEqual(await read('published'), []); await read('adminList'); await assert.rejects(r.adminDetail({ params: Promise.resolve({ id: id(1) }) }), /Not found/); assert.equal(calls, 0);
    });
    await t.test('create/edit/publish/unpublish/republish and deletion match source data and invalidations', async () => {
      await reset(); const created = await action('saveReleaseNoteAction', input({ id: undefined })); assert.equal(created.ok, true); const releaseId = created.id;
      assert.deepEqual(await read('published'), []);
      await action('saveReleaseNoteAction', input({ id: releaseId, publish: true })); assert.equal((await read('published')).length, 1);
      await put([{ id: id(2), release_date: '2026-09-28', status: 'published', items: [item('old')], published_at: '2026-09-01T00:00:00.123456Z' }]);
      await action('saveReleaseNoteAction', input({ id: id(2).toUpperCase(), releaseDate: '2026-09-28', publish: true }));
      assert.equal((await d1.prepare('SELECT published_at FROM public__release_note WHERE id=?').bind(id(2)).first()).published_at, '2026-09-01T00:00:00.123456Z');
      await action('saveReleaseNoteAction', input({ id: id(2), releaseDate: '2026-09-28', publish: false }));
      await action('saveReleaseNoteAction', input({ id: id(2), releaseDate: '2026-09-28', publish: true }));
      assert.equal((await d1.prepare('SELECT published_at FROM public__release_note WHERE id=?').bind(id(2)).first()).published_at, NOW);
      meter(); await action('deleteReleaseNoteAction', releaseId); assert.equal(calls, 1); t.diagnostic(JSON.stringify({ case: 'delete1', calls, reads, writes, bytes }));
      await action('deleteReleaseNoteAction', id(999)); await assert.rejects(r.adminDetail({ params: Promise.resolve({ id: releaseId }) }), /Not found/);
    });
    await t.test('clashes, missing edits and competing date writes preserve the unique-date boundary', async () => {
      await reset(); await put([{ id: id(1), release_date: '2026-09-29', items: [item('one')] }, { id: id(2), release_date: '2026-09-28', items: [item('two')] }]);
      await action('saveReleaseNoteAction', input({ id: undefined })); await action('saveReleaseNoteAction', input({ id: id(2) })); await action('saveReleaseNoteAction', input({ id: id(999), releaseDate: '2026-09-30' }));
      assert.deepEqual(globalThis.__rnEffects, []); meter();
      const results = await Promise.all([1, 2].map(n => r.actions.saveReleaseNoteAction(input({ id: id(n), releaseDate: '2026-10-01', publish: true }))));
      assert.equal(results.filter(r => r.ok).length, 1); assert.equal(results.filter(r => !r.ok && r.error === 'A release for 2026-10-01 already exists.').length, 1);
      assert.equal((await d1.prepare("SELECT COUNT(*) n FROM public__release_note WHERE release_date='2026-10-01'").first()).n, 1); assert.equal(calls, 4);
    });
    await t.test('database size constraints map to the editor error and unrelated statement failures never invalidate', async () => {
      await reset(); await put([{ id: id(1), release_date: '2026-09-29', items: [item('one')] }]);
      await pg.exec("ALTER TABLE release_note ADD CONSTRAINT fixture_failure CHECK(release_date<>'2026-10-02')");
      await d1.prepare("CREATE TRIGGER fixture_failure BEFORE UPDATE ON public__release_note WHEN NEW.release_date='2026-10-02' BEGIN SELECT RAISE(ABORT,'fixture_failure'); END").run();
      await assert.rejects(source(() => r.originalActions.saveReleaseNoteAction(input({ releaseDate: '2026-10-02' }))));
      await assert.rejects(r.actions.saveReleaseNoteAction(input({ releaseDate: '2026-10-02' }))); await snapshot(); assert.deepEqual(globalThis.__rnEffects, []);
      await pg.exec('ALTER TABLE release_note DROP CONSTRAINT fixture_failure'); await d1.prepare('DROP TRIGGER fixture_failure').run();
      await pg.exec("ALTER TABLE release_note DROP CONSTRAINT release_note_items_size_check;ALTER TABLE release_note ADD CONSTRAINT release_note_items_size_check CHECK(items::text NOT LIKE '%force-size%')");
      await d1.prepare("CREATE TRIGGER fixture_size BEFORE UPDATE ON public__release_note WHEN NEW.items LIKE '%force-size%' BEGIN SELECT RAISE(ABORT,'release_note_items_size_check'); END").run();
      const result = await action('saveReleaseNoteAction', input({ items: [item('force-size')] })); assert.equal(result.ok, false); assert.match(result.error, /too large/);
      await pg.exec('ALTER TABLE release_note DROP CONSTRAINT release_note_items_size_check;ALTER TABLE release_note ADD CONSTRAINT release_note_items_size_check CHECK(pg_column_size(items)<=65536)'); await d1.prepare('DROP TRIGGER fixture_size').run();
    });
    await t.test('lost or invalid write receipts never replay, fall back, or invalidate after committed writes', async () => {
      await reset(); await put([{ id: id(1), release_date: '2026-09-29', items: [item('one')] }]);
      after = () => { if (calls === 2) throw Error('Lost committed response'); };
      await assert.rejects(r.actions.saveReleaseNoteAction(input({ publish: true })), /Lost committed response/); assert.equal(calls, 2); assert.equal(globalThis.__rnPgCalls, 0); assert.deepEqual(globalThis.__rnEffects, []);
      assert.equal((await d1.prepare('SELECT status FROM public__release_note WHERE id=?').bind(id(1)).first()).status, 'published');
      after = null; meter(); mutate = rows => { delete rows[0].meta.rows_read; return rows; };
      await assert.rejects(r.actions.deleteReleaseNoteAction(id(1))); assert.equal(calls, 1); assert.deepEqual(globalThis.__rnEffects, []); assert.equal((await d1.prepare('SELECT COUNT(*) n FROM public__release_note').first()).n, 0);
      mutate = null; meter(); await assert.rejects(r.withQueryAbort(AbortSignal.abort(), () => r.actions.saveReleaseNoteAction(input()))); assert.equal(calls, 0);
    });
    await t.test('maximum application payloads retain the admin200 bound; one larger source-valid row exposes activation risk', async () => {
      await reset();
      const locales = ['ja', 'en', 'zh-Hant', 'zh-Hans'];
      const items = Array.from({ length: 30 }, () => ({ kind: 'improved', text: Object.fromEntries(locales.map(l => [l, '界'.repeat(100)])) }));
      for (const row of items) for (const locale of locales) {
        while (row.text[locale].length < 600) { row.text[locale] += '界'; if (Buffer.byteLength(JSON.stringify(items)) > 49152) { row.text[locale] = row.text[locale].slice(0, -1); break; } }
      }
      const inputBytes = Buffer.byteLength(JSON.stringify(items)); assert.ok(inputBytes <= 49152 && inputBytes >= 49150);
      await put(Array.from({ length: 200 }, (_, n) => ({ id: id(n + 1), release_date: new Date(Date.UTC(2025, 0, n + 1)).toISOString().slice(0, 10), items })));
      meter(); await read('adminList'); assert.equal(calls, 1); assert.equal(writes, 0);
      t.diagnostic(JSON.stringify({ case: 'admin200maximumApplicationJson', inputBytesPerRow: inputBytes, calls, reads, writes, bytes }));
      await reset();
      // Imported database-valid JSON may exceed the stricter 48KiB writer limit.
      // Do NOT treat this single-row parity check as a 200-row Worker memory proof.
      const sourceWide = Array.from({ length: 30 }, () => ({ kind: 'new', text: Object.fromEntries(locales.map(l => [l, '\u0001'.repeat(500)])) }));
      assert.ok(Buffer.byteLength(JSON.stringify(sourceWide)) > 49152);
      await put([{ id: id(1), release_date: '2026-09-29', items: sourceWide, status: 'published', published_at: NOW }]);
      meter(); assert.equal((await read('published'))[0].items.length, 30); assert.equal(calls, 1);
      t.diagnostic(JSON.stringify({ case: 'singleSourceValidControlCharacterRow', calls, reads, writes, bytes, extrapolated200ReceiptBytes: bytes * 200, full200MemoryVerified: false }));
    });
    await t.test('near-limit multilingual notes round-trip and a missing committed acknowledgement fails closed', async () => {
      await reset(); await put([{ id: id(1), release_date: '2026-09-29', items: [item('one')] }]);
      const items = Array.from({ length: 12 }, () => ({ kind: 'improved', text: { ja: '界'.repeat(300), en: '界'.repeat(300), 'zh-Hant': '界'.repeat(300), 'zh-Hans': '界'.repeat(300) } }));
      assert.ok(Buffer.byteLength(JSON.stringify(items)) > 43000);
      await action('saveReleaseNoteAction', input({ items, publish: true })); assert.equal(calls, 2);
      meter(); assert.equal((await read('published'))[0].items.length, 12); assert.equal(calls, 1); assert.equal(writes, 0);
      t.diagnostic(JSON.stringify({ case: 'near48KiBPublished', calls, reads, writes, bytes }));
      globalThis.__rnEffects = []; meter();
      mutate = rows => { if (calls === 2) rows[0].results = []; return rows; };
      await assert.rejects(r.actions.saveReleaseNoteAction(input({ publish: false })));
      assert.equal(calls, 2); assert.deepEqual(globalThis.__rnEffects, []); assert.equal(globalThis.__rnPgCalls, 0);
      assert.equal((await d1.prepare('SELECT status FROM public__release_note WHERE id=?').bind(id(1)).first()).status, 'draft');
      mutate = rows => { rows[0].results = Array.from({ length: 61 }, () => ({ release_date: '2026-09-29', items: '[]' })); return rows; };
      await assert.rejects(globalThis.__rnStore.published());
    });
    await t.test('bad read receipts and canceled writes never return a usable result or invalidate', async () => {
      await reset(); await put([{ id: id(1), release_date: '2026-09-29', items: [item('one')] }]);
      mutate = rows => { rows[0].meta.rows_written = 1; return rows; };
      await assert.rejects(globalThis.__rnStore.detail(id(1))); assert.equal(calls, 1);
      mutate = null; meter(); const abort = new AbortController(); after = () => { if (calls === 2) abort.abort(Error('request canceled')); };
      await assert.rejects(r.withQueryAbort(abort.signal, () => r.actions.saveReleaseNoteAction(input({ publish: true })))); assert.equal(calls, 2); assert.deepEqual(globalThis.__rnEffects, []); assert.equal(globalThis.__rnPgCalls, 0);
      assert.equal((await d1.prepare('SELECT status FROM public__release_note WHERE id=?').bind(id(1)).first()).status, 'published');
      // The PostgreSQL adapter remains the unconfigured default; compare its actual queries too.
      after = null; const native = globalThis.__rnStore; globalThis.__rnStore = r.createPostgresReleaseNoteStore(sourceDb);
      globalThis.__rnCacheEpoch++; await read('published'); globalThis.__rnStore = native;
    });
  } finally {
    await mf?.dispose(); await pg?.close(); globalThis.fetch = fetch;
    if (editable === undefined) delete process.env.RELEASE_NOTES_EDITABLE; else process.env.RELEASE_NOTES_EDITABLE = editable;
    for (const key of Object.keys(globalThis).filter(k => k.startsWith('__rn'))) delete globalThis[key];
    rmSync(dir, { recursive: true, force: true });
  }
});
