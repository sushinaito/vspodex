// @vitest-environment node
// The search rows-read ledger in workerd with local D1: migration 0001, the
// admit/settle batches, and the Worker composition (classification, limiter,
// configuration and memo refusals, settle after a streamed body) in front of
// withWebBackend and a stub OpenNext. Fixture endpoints exist only in this test
// bundle; the production entry exports none of them.
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');
const { build } = wranglerRequire('esbuild');

const SECRET = 'fixture-search-budget-secret';
const SNAPSHOT = 'search-budget-fixture';
const NOW = Date.UTC(2026, 9, 2, 12, 30);
const DAY = 'd2026-10-02';
const HOUR = 'h2026-10-02T12';
const FIXTURE_ROWS = 40;
const BIG = 1_000_000_000;

const fixture = `
import { createSearchBudget, admitTicket, settleTicket, alertDenial } from './search-budget.ts';
import { withWebBackend } from './native-backend.ts';
import { cachedPublicResponse } from './response-cache.mjs';
import { assertNativeSearchAdmitted, currentNativeWebContext, getNativeWebStore } from '../lib/db/native-web-context.ts';
import { assertPostgresStorageAllowed } from '../../../packages/db/src/native-storage-context.ts';
const instances = new Map();
let ledgerCalls = 0, renders = 0, settles = 0, fixtureNow;
// Every console.error the Worker writes, for alert and configuration assertions.
const errors = [];
const consoleError = console.error.bind(console);
console.error = (...args) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
// Counts ledger calls and settle batches; 'settle-fail' makes the ledger refuse a settle.
const sqlOf = new WeakMap();
const counted = (db, failSettle = false) => db && {
  prepare(sql) {
    ledgerCalls++;
    const statement = db.prepare(sql);
    return { bind(...args) { const bound = statement.bind(...args); sqlOf.set(bound, sql); return bound; } };
  },
  async batch(list) {
    ledgerCalls++;
    if (list.some(s => (sqlOf.get(s) ?? '').startsWith('DELETE FROM search_budget_ticket WHERE id='))) {
      settles++;
      if (failSettle) throw new Error('fixture: the ledger refused the settle');
    }
    return db.batch(list);
  },
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// What OpenNext sends for the force-dynamic directory: private for browsers, public for the CDN.
const PAGE_HEADERS = { 'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate', 'vercel-cdn-cache-control': 'public, s-maxage=60' };
// x-fixture-rows-read: every batch receipt reports that many rows read, so a
// render can reach its ceiling against the 40-row fixture table.
function appDb(env, slow, rowsRead) {
  return { prepare: sql => env.APP_DB.prepare(sql), async batch(s) {
    let r = await env.APP_DB.batch(s);
    if (slow) await sleep(400);
    if (rowsRead !== null) r = r.map(receipt => ({ ...receipt, meta: { ...receipt.meta, rows_read: rowsRead } }));
    return r;
  } };
}
function envFor(request, env) {
  const variant = request.headers.get('x-fixture-env') ?? 'd1';
  const caps = JSON.parse(request.headers.get('x-fixture-caps') ?? 'null') ?? { day: ${BIG}, hour: ${BIG}, client: ${BIG}, inflight: ${BIG} };
  const result = {
    APP_DATABASE_BACKEND: variant === 'pg' ? undefined : 'd1',
    APP_DB: appDb(env, request.headers.has('x-fixture-slow'), request.headers.has('x-fixture-rows-read') ? Number(request.headers.get('x-fixture-rows-read')) : null), APP_DB_NAMESPACE: 'search-budget-fixture', D1_IMPORT_SNAPSHOT_ID: '${SNAPSHOT}',
    SEARCH_BUDGET_DB: variant === 'no-ledger' ? undefined : counted(variant === 'empty-ledger' ? env.EMPTY_LEDGER : env.SEARCH_BUDGET_DB, variant === 'settle-fail'),
    SEARCH_PAGE_LIMITER: env.SEARCH_PAGE_LIMITER, SEARCH_TYPEAHEAD_LIMITER: env.SEARCH_TYPEAHEAD_LIMITER,
    SEARCH_BUDGET_DAY_ROWS: String(caps.day), SEARCH_BUDGET_HOUR_ROWS: String(caps.hour),
    SEARCH_BUDGET_CLIENT_DAY_ROWS: String(caps.client), SEARCH_BUDGET_INFLIGHT_ROWS: String(caps.inflight),
    SEARCH_BUDGET_KEY: variant === 'no-key' ? undefined : variant === 'empty-key' ? '' : '${SECRET}',
  };
  if (variant === 'bad-caps') result.SEARCH_BUDGET_INFLIGHT_ROWS = 'many';
  return result;
}
async function render(request) {
  renders++;
  const mode = request.headers.get('x-fixture-render');
  if (!mode) return new Response('rendered');
  if (mode === 'admission') return Response.json(currentNativeWebContext()?.search ?? null);
  if (mode === 'static-page') return new Response('<html>static;', { headers: PAGE_HEADERS });
  const b = getNativeWebStore(binding => binding);
  if (mode === 'page') {
    // The directory's shape on D1: the store's gate before every read
    // (d1-category-directory-store.ts), a read, the loading shell, then a
    // read held until the shell went out. With x-fixture-rows-read that read
    // reaches the 2x ceiling and the next gate refuses; Next writes the error
    // into the 200 body it has already started.
    const text = new TextEncoder();
    assertNativeSearchAdmitted(true);
    await b.prepare('SELECT * FROM fixture_rows').all();
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(text.encode('<html>shell;'));
        try {
          assertNativeSearchAdmitted(true);
          await b.batch([b.prepare('SELECT * FROM fixture_rows')]);
          assertNativeSearchAdmitted(true);
          controller.enqueue(text.encode('wall;'));
        } catch (error) {
          controller.enqueue(text.encode('error:' + error.code + ';'));
        }
        controller.close();
      },
    }), { headers: PAGE_HEADERS });
  }
  if (mode === 'page-violation') {
    // An unported caller reaches PostgreSQL after the shell went out: the
    // native scope records the violation and the error goes into the 200 body.
    const text = new TextEncoder();
    assertNativeSearchAdmitted(true);
    await b.prepare('SELECT * FROM fixture_rows').all();
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(text.encode('<html>shell;'));
        try {
          await b.batch([b.prepare('SELECT * FROM fixture_rows')]);
          assertPostgresStorageAllowed();
          controller.enqueue(text.encode('wall;'));
        }
        catch (error) { controller.enqueue(text.encode('error:' + error.code + ';')); }
        controller.close();
      },
    }), { headers: PAGE_HEADERS });
  }
  if (mode === 'error' || mode === 'endless') {
    // One statement, then a body that errors on its second chunk, or one that
    // streams for 30 s unless the reader cancels it.
    const once = await b.prepare('SELECT * FROM fixture_rows').all();
    const text = new TextEncoder();
    let chunks = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (chunks++ === 0) { controller.enqueue(text.encode('rows:' + once.meta.rows_read + ';')); return; }
        if (mode === 'error') { controller.error(new Error('fixture body error')); return; }
        await sleep(20);
        if (chunks > 1500) controller.close(); else controller.enqueue(text.encode('.'));
      },
    }));
  }
  const first = await b.batch([b.prepare('SELECT count(*) n FROM fixture_rows'), b.prepare('SELECT n FROM fixture_rows WHERE n<10')]);
  let rows = first.reduce((sum, r) => sum + r.meta.rows_read, 0);
  const text = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(text.encode('shell;'));
      const second = await b.prepare('SELECT * FROM fixture_rows').all();
      rows += second.meta.rows_read;
      if (mode === 'slow') b.batch([b.prepare('SELECT * FROM fixture_rows')]).catch(() => {});
      controller.enqueue(text.encode('rows:' + rows));
      controller.close();
    },
  }));
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/fixture/admit') return Response.json(await admitTicket(env.SEARCH_BUDGET_DB, await request.json()));
    if (url.pathname === '/fixture/settle') return Response.json(await settleTicket(env.SEARCH_BUDGET_DB, await request.json()));
    if (url.pathname === '/fixture/alert-denial') return Response.json(await alertDenial(env.SEARCH_BUDGET_DB, (await request.json()).hour));
    if (url.pathname === '/fixture/counters') return Response.json({ ledgerCalls, renders });
    if (url.pathname === '/fixture/stats') return Response.json({ settles, errors });
    if (url.pathname === '/fixture/reset') { ledgerCalls = 0; renders = 0; settles = 0; errors.length = 0; return Response.json({}); }
    fixtureNow = Number(request.headers.get('x-fixture-now') ?? Date.now());
    const name = request.headers.get('x-fixture-instance') ?? 'default';
    if (!instances.has(name)) instances.set(name, createSearchBudget({
      now: () => fixtureNow, settleWaitMs: Number(request.headers.get('x-fixture-settle-wait') ?? 25000) }));
    const bindings = envFor(request, env);
    if (request.headers.has('x-fixture-cache')) {
      // The production entry's composition (worker.mjs): the response cache in
      // front of the ledger and the backend, one cache version per test.
      const pending = [];
      const tracked = { waitUntil(promise) { ctx.waitUntil(promise); pending.push(promise); } };
      const cacheEnv = { CF_RESPONSE_CACHE_ENABLED: '1', CF_VERSION_METADATA: { id: request.headers.get('x-fixture-cache') } };
      const response = await cachedPublicResponse(request, cacheEnv, tracked, (req, _env, context, withhold) =>
        instances.get(name)(req, bindings, context, admission => withWebBackend(bindings, () => render(req), admission, withhold)));
      // Test-only barrier: drain the body as a client would, then wait for the
      // put (if any) and the ledger settle before answering.
      const body = await response.arrayBuffer();
      await Promise.all(pending);
      return new Response(body, response);
    }
    const response = await instances.get(name)(request, bindings, ctx, admission => withWebBackend(bindings, () => render(request), admission));
    if (!request.headers.has('x-fixture-cancel')) return response;
    // What the runtime does when the client goes away: cancel the body after
    // its first chunk. (dispatchFetch buffers whole bodies, so a cancel from
    // the test process would never reach the Worker.)
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel(new Error('fixture: the client went away'));
    return new Response('cancelled after ' + first, { status: response.status });
  },
};`;

let mf, ledger, app;
const post = async (path, body) => (await mf.dispatchFetch(`https://staging.vspodex.app${path}`, { method: 'POST', body: JSON.stringify(body) })).json();
const get = (path, headers = {}) => mf.dispatchFetch(`https://staging.vspodex.app${path}`, {
  headers: { 'cf-connecting-ip': '192.0.2.10', 'x-fixture-now': String(NOW), ...headers },
});
const counters = async () => (await mf.dispatchFetch('https://staging.vspodex.app/fixture/counters')).json();
const reset = () => mf.dispatchFetch('https://staging.vspodex.app/fixture/reset');
const rows = async (sql, ...params) => (await ledger.prepare(sql).bind(...params).all()).results;
const windowRow = async (win, client = '') => (await rows('SELECT * FROM search_budget_window WHERE win=? AND client=?', win, client))[0];
const tickets = async () => (await rows('SELECT count(*) n FROM search_budget_ticket'))[0].n;
const outstanding = async () => (await rows('SELECT coalesce(sum(reserved),0) n FROM search_budget_ticket'))[0].n;
const stats = async () => (await mf.dispatchFetch('https://staging.vspodex.app/fixture/stats')).json();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, what) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await sleep(50); }
  throw new Error(`${what} did not happen`);
};
const settledLedger = async () => {
  for (let i = 0; i < 100; i++) { if (await tickets() === 0) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('settle did not complete');
};
const admitInput = (overrides = {}) => ({
  id: crypto.randomUUID(), day: DAY, hour: HOUR, client: '', reserve: 1000, dayLimit: BIG, hourLimit: BIG,
  inflight: BIG, clientCap: BIG, now: NOW, reclaimBefore: null, ...overrides,
});
const clientOf = (ip, date = '2026-10-02') => createHmac('sha256', SECRET).update(`${date}|${ip}`).digest('hex').slice(0, 32);

beforeAll(async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), contents: fixture, loader: 'js' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022',
    external: ['node:*'], mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'import'],
  });
  mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{
    name: 'search-budget-test', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-09-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { SEARCH_BUDGET_DB: 'search-budget-ledger', EMPTY_LEDGER: 'search-budget-empty', APP_DB: 'search-budget-app' },
    ratelimits: {
      SEARCH_PAGE_LIMITER: { namespace_id: '4105', simple: { limit: 10, period: 60 } },
      SEARCH_TYPEAHEAD_LIMITER: { namespace_id: '4106', simple: { limit: 60, period: 60 } },
    },
  }] }), telemetry: { enabled: false } });
  ledger = await mf.getD1Database('SEARCH_BUDGET_DB');
  app = await mf.getD1Database('APP_DB');
  const schema = readFileSync(new URL('./migrations/search-budget/0001.sql', import.meta.url), 'utf8');
  for (const statement of schema.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)) {
    await ledger.exec(statement.replace(/\s+/g, ' '));
  }
  const source = readFileSync(new URL('../../../packages/db/src/d1/native-identity.ts', import.meta.url), 'utf8');
  const constant = name => source.match(new RegExp(`export const ${name} = '([^']+)'`))[1];
  const ids = { NATIVE_CATALOG_HASH: constant('NATIVE_CATALOG_HASH'), NATIVE_TEXT_PROFILE_ID: constant('NATIVE_TEXT_PROFILE_ID') };
  await app.exec('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY, snapshot_id TEXT NOT NULL, catalog_hash TEXT NOT NULL)');
  await app.exec('CREATE TABLE app_postgres_text_profile(id TEXT PRIMARY KEY)');
  await app.exec('CREATE TABLE fixture_rows(n INTEGER PRIMARY KEY)');
  await app.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(SNAPSHOT, ids.NATIVE_CATALOG_HASH).run();
  await app.prepare('INSERT INTO app_postgres_text_profile VALUES(?)').bind(ids.NATIVE_TEXT_PROFILE_ID).run();
  await app.prepare('INSERT INTO fixture_rows SELECT value FROM json_each(?)').bind(JSON.stringify(Array.from({ length: FIXTURE_ROWS }, (_, n) => n))).run();
}, 60000);
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await ledger.exec('DELETE FROM search_budget_window');
  await ledger.exec('DELETE FROM search_budget_ticket');
  await reset();
});

describe('ledger batches', () => {
  it('admits exactly what fits under 50 concurrent requests (F2)', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () =>
      post('/fixture/admit', admitInput({ reserve: 1_000_000, inflight: 10_000_000 }))));
    expect(results.filter(r => r.admitted)).toHaveLength(10);
    expect(await tickets()).toBe(10);
    const sum = (await rows('SELECT sum(reserved) n FROM search_budget_ticket'))[0].n;
    expect(sum).toBe(10_000_000);
    expect(await windowRow(DAY)).toMatchObject({ reserved: sum, admitted: 10, charged: 0 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: sum, admitted: 10, charged: 0 });
  });

  it('denies on each window by itself and writes nothing on a denial', async () => {
    const R = 1000;
    const seed = (win, client, reserved, charged) => ledger.prepare(
      'INSERT INTO search_budget_window(win,client,reserved,charged) VALUES(?,?,?,?)').bind(win, client, reserved, charged).run();
    // In flight is every outstanding ticket, here one left from the previous UTC day.
    const seedTicket = reserved => ledger.prepare('INSERT INTO search_budget_ticket(id,day,hour,client,reserved,created_ms) VALUES(?,?,?,?,?,?)')
      .bind('seeded', 'd2026-10-01', 'h2026-10-01T23', '', reserved, NOW - 60_000).run();
    const cases = [
      ['day', [[DAY, '', 0, 10_000 - R + 1]], 0, { dayLimit: 10_000 }],
      ['hour', [[HOUR, '', 0, 5_000 - R + 1]], 0, { hourLimit: 5_000 }],
      ['inflight', [], 3_000 - R + 1, { inflight: 3_000 }],
      ['client', [[DAY, 'c'.repeat(32), 0, 2_000 - R + 1]], 0, { client: 'c'.repeat(32), clientCap: 2_000 }],
    ];
    for (const [name, seeds, ticket, limits] of cases) {
      await ledger.exec('DELETE FROM search_budget_window');
      await ledger.exec('DELETE FROM search_budget_ticket');
      for (const s of seeds) await seed(...s);
      if (ticket) await seedTicket(ticket);
      const before = JSON.stringify(await rows('SELECT * FROM search_budget_window ORDER BY win,client'));
      const ticketsBefore = await tickets();
      const result = await post('/fixture/admit', admitInput({ reserve: R, ...limits }));
      expect(result, name).toMatchObject({ admitted: false, rowsWritten: 0 });
      expect({ dayOk: result.dayOk, hourOk: result.hourOk, inflightOk: result.inflightOk, clientOk: result.clientOk }, name).toEqual({
        dayOk: name !== 'day', hourOk: name !== 'hour', inflightOk: name !== 'inflight', clientOk: name !== 'client',
      });
      expect(JSON.stringify(await rows('SELECT * FROM search_budget_window ORDER BY win,client')), name).toBe(before);
      expect(await tickets(), name).toBe(ticketsBefore);
      // One row less and the same request fits.
      const fits = await post('/fixture/admit', admitInput({ reserve: R - 1, ...limits }));
      expect(fits.admitted, name).toBe(true);
    }
  });

  it('tells a window spent by charged rows from one held by pending reservations (P3)', async () => {
    const R = 1000;
    const seed = (win, client, reserved, charged) => ledger.prepare(
      'INSERT INTO search_budget_window(win,client,reserved,charged) VALUES(?,?,?,?)').bind(win, client, reserved, charged).run();
    const cases = [
      ['day', DAY, '', 10_000, { dayLimit: 10_000 }],
      ['hour', HOUR, '', 5_000, { hourLimit: 5_000 }],
      ['client', DAY, 'c'.repeat(32), 2_000, { client: 'c'.repeat(32), clientCap: 2_000 }],
    ];
    for (const [name, win, client, limit, limits] of cases) {
      for (const held of ['charged', 'reserved']) {
        const label = `${name} ${held}`;
        await ledger.exec('DELETE FROM search_budget_window');
        await seed(win, client, held === 'reserved' ? limit - R + 1 : 0, held === 'charged' ? limit - R + 1 : 0);
        const result = await post('/fixture/admit', admitInput({ reserve: R, ...limits }));
        expect(result.admitted, label).toBe(false);
        expect(result[`${name}Ok`], label).toBe(false);
        // Spent only when the charged rows alone leave no room for the reservation.
        expect(result[`${name}Spent`], label).toBe(held === 'charged');
        expect(['day', 'hour', 'client'].filter(other => other !== name).map(other => result[`${other}Spent`]), label).toEqual([false, false]);
      }
    }
    // Admitted: nothing is spent.
    await ledger.exec('DELETE FROM search_budget_window');
    expect(await post('/fixture/admit', admitInput({ reserve: R }))).toMatchObject({ admitted: true, daySpent: false, hourSpent: false, clientSpent: false });
  });

  it('stays within its row budget: admit reads <= 20 and writes <= 6, settle writes <= 5', async () => {
    const client = 'a'.repeat(32);
    const warm = admitInput({ client });
    await post('/fixture/admit', warm);
    await post('/fixture/settle', { id: warm.id, day: DAY, charge: 500, actual: 500, dayCap: BIG });
    const steady = admitInput({ client });
    const admitted = await post('/fixture/admit', steady);
    expect(admitted.admitted).toBe(true);
    expect(admitted.rowsRead).toBeLessThanOrEqual(20);
    expect(admitted.rowsWritten).toBeLessThanOrEqual(6);
    const settled = await post('/fixture/settle', { id: steady.id, day: DAY, charge: 700, actual: 650, dayCap: BIG });
    expect(settled.rowsWritten).toBeLessThanOrEqual(5);
    expect(await windowRow(DAY, client)).toMatchObject({ reserved: 0, charged: 1200, actual: 1150, admitted: 2 });
  });

  it('settles idempotently and reclaims stale tickets at their full reservation (F3)', async () => {
    const client = 'b'.repeat(32);
    const a = admitInput({ reserve: 1000, client });
    await post('/fixture/admit', a);
    await post('/fixture/settle', { id: a.id, day: DAY, charge: 400, actual: 380, dayCap: BIG });
    const once = await rows('SELECT * FROM search_budget_window ORDER BY win,client');
    expect(await windowRow(DAY)).toMatchObject({ reserved: 0, charged: 400, actual: 380 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: 0, charged: 400, actual: 380 });
    expect(await windowRow(DAY, client)).toMatchObject({ reserved: 0, charged: 400, actual: 380 });
    const again = await post('/fixture/settle', { id: a.id, day: DAY, charge: 400, actual: 380, dayCap: BIG });
    expect(again.rowsWritten).toBe(0);
    expect(await rows('SELECT * FROM search_budget_window ORDER BY win,client')).toEqual(once);

    const stale = [admitInput({ reserve: 2000, client }), admitInput({ reserve: 3000 })];
    for (const t of stale) expect((await post('/fixture/admit', t)).admitted).toBe(true);
    const later = NOW + 600_001;
    const fresh = admitInput({ reserve: 100, now: later, reclaimBefore: later - 600_000 });
    expect((await post('/fixture/admit', fresh)).admitted).toBe(true);
    expect(await rows('SELECT id FROM search_budget_ticket')).toEqual([{ id: fresh.id }]);
    expect(await windowRow(DAY)).toMatchObject({ reserved: 100, charged: 400 + 2000 + 3000 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: 100, charged: 400 + 2000 + 3000 });
    expect(await windowRow(DAY, client)).toMatchObject({ reserved: 0, charged: 400 + 2000 });
  });

  it('elects one alert winner among 20 concurrent settles crossing 80% (F5)', async () => {
    const batch = Array.from({ length: 20 }, () => admitInput({ reserve: 10 }));
    for (const t of batch) expect((await post('/fixture/admit', t)).admitted).toBe(true);
    await ledger.prepare('UPDATE search_budget_window SET charged=790 WHERE win=? AND client=?').bind(DAY, '').run();
    const results = await Promise.all(batch.map(t => post('/fixture/settle', { id: t.id, day: DAY, charge: 10, actual: 10, dayCap: 1000 })));
    expect(results.filter(r => r.alert !== null).map(r => r.alert)).toEqual([80]);
    expect(await windowRow(DAY)).toMatchObject({ charged: 990, alerted: 80, reserved: 0 });
    const last = admitInput({ reserve: 10 });
    await post('/fixture/admit', last);
    expect((await post('/fixture/settle', { id: last.id, day: DAY, charge: 10, actual: 10, dayCap: 1000 })).alert).toBe(100);
    // The first global denial in an hour alerts once per window.
    expect((await post('/fixture/alert-denial', { hour: HOUR })).alerted).toBe(true);
    expect((await post('/fixture/alert-denial', { hour: HOUR })).alerted).toBe(false);
  });
});

describe('in flight across UTC midnight (P2)', () => {
  const late = Date.UTC(2026, 9, 2, 23, 59, 59), early = Date.UTC(2026, 9, 3, 0, 0, 1);
  const before = { day: 'd2026-10-02', hour: 'h2026-10-02T23', now: late };
  const after = { day: 'd2026-10-03', hour: 'h2026-10-03T00', now: early };

  it('refuses an admit at 00:00:01 beside 3 x 6M still pending from 23:59:59 (cap 20M)', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await post('/fixture/admit', admitInput({ ...before, reserve: 6_000_000, inflight: 20_000_000 }))).admitted).toBe(true);
    }
    const refused = await post('/fixture/admit', admitInput({ ...after, reserve: 6_000_000, inflight: 20_000_000 }));
    expect(refused).toMatchObject({ admitted: false, dayOk: true, hourOk: true, inflightOk: false, clientOk: true, rowsWritten: 0 });
    expect(await outstanding()).toBe(18_000_000);
    // The 2M still free in flight is admitted after midnight, and no more.
    const fits = await post('/fixture/admit', admitInput({ ...after, reserve: 2_000_000, inflight: 20_000_000 }));
    expect(fits.admitted).toBe(true);
    expect(await outstanding()).toBe(20_000_000);
  });

  it('keeps outstanding reservations within the cap when admissions are held across midnight', async () => {
    // 60 concurrent 1M admits, half stamped 23:59:59 and half 00:00:01, none settled.
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) =>
      post('/fixture/admit', admitInput({ ...(i % 2 ? after : before), reserve: 1_000_000, inflight: 20_000_000 }))));
    expect(results.filter(r => r.admitted)).toHaveLength(20);
    expect(await outstanding()).toBe(20_000_000);
    const windows = await rows("SELECT win,reserved FROM search_budget_window WHERE client='' AND win LIKE 'd%' ORDER BY win");
    expect(windows.reduce((sum, w) => sum + w.reserved, 0)).toBe(20_000_000);
  });
});

describe('Worker composition', () => {
  const page = '/search?q=apex';
  const caps = (day, hour, client, inflight) => ({ 'x-fixture-caps': JSON.stringify({ day, hour, client, inflight }) });

  it('passes PostgreSQL through with no ledger call', async () => {
    const response = await get(page, { 'x-fixture-env': 'pg', 'x-fixture-instance': 'pg' });
    expect(await response.text()).toBe('rendered');
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 1 });
  });

  it.each(['no-ledger', 'empty-ledger', 'bad-caps', 'no-key', 'empty-key'])('fails closed with %s and never calls the origin (F6, F10)', async (variant) => {
    for (const [path, json] of [[page, null], ['/api/search?q=apex', { streams: [], error: 'busy' }],
      ['/api/command-palette/search?q=apex', { channels: [], streams: [], error: 'busy' }], ['/api/categories/index', { games: [], error: 'busy' }]]) {
      const response = await get(path, { 'x-fixture-env': variant, 'x-fixture-instance': variant });
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      if (json) expect(await response.json()).toEqual(json);
      else expect(await response.text()).toContain('<form');
    }
    expect((await counters()).renders).toBe(0);
    // Pages that run no search statement still render.
    const other = await get('/channels', { 'x-fixture-env': variant, 'x-fixture-instance': variant });
    expect(await other.text()).toBe('rendered');
  });

  it.each(['no-key', 'empty-key'])('refuses search with %s before the ledger, with one error per isolate', async (variant) => {
    const headers = { 'x-fixture-env': variant, 'x-fixture-instance': `${variant}-errors` };
    for (const path of [page, '/api/search?q=apex', '/api/search?q=ap', '/api/command-palette/search?q=apex', '/api/categories/index', page]) {
      const response = await get(path, headers);
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
      expect(response.headers.get('retry-after'), path).toBe('60');
      await response.text();
    }
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });
    expect(await rows('SELECT count(*) n FROM search_budget_window')).toEqual([{ n: 0 }]);
    const { errors } = await stats();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/configuration invalid.*SEARCH_BUDGET_KEY/);
  });

  it('rejects input before the limiter or the ledger', async () => {
    const response = await get('/api/search?q=' + 'a'.repeat(65), { 'x-fixture-instance': 'input' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ streams: [], error: 'query_too_long' });
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });
  });

  it('memoizes a global denial per class and a client denial per client', async () => {
    const tiny = caps(1_000_000, 1_000_000, 1_000_000, 1_000_000);
    const first = await get(page, { ...tiny, 'x-fixture-instance': 'memo', 'cf-connecting-ip': '192.0.2.20' });
    expect(first.status).toBe(503);
    expect(Number(first.headers.get('retry-after'))).toBe(11.5 * 3600);
    await reset();
    const memo = await get(page, { ...tiny, 'x-fixture-instance': 'memo', 'cf-connecting-ip': '192.0.2.21' });
    expect(memo.status).toBe(503);
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });
    // Another class still reaches the ledger and is admitted.
    const index = await get('/api/categories/index', { ...tiny, 'x-fixture-instance': 'memo', 'cf-connecting-ip': '192.0.2.21' });
    expect(await index.text()).toBe('rendered');
    expect((await counters()).ledgerCalls).toBeGreaterThan(0);
    // The memo expires after 30 seconds.
    await reset();
    await (await get(page, { ...tiny, 'x-fixture-instance': 'memo', 'x-fixture-now': String(NOW + 30_001), 'cf-connecting-ip': '192.0.2.22' })).text();
    expect((await counters()).ledgerCalls).toBeGreaterThan(0);

    await settledLedger();
    await ledger.prepare('INSERT INTO search_budget_window(win,client,charged) VALUES(?,?,?)').bind(DAY, clientOf('192.0.2.30'), 39_000_000).run();
    const roomy = caps(200_000_000, 60_000_000, 40_000_000, 20_000_000);
    const denied = await get(page, { ...roomy, 'x-fixture-instance': 'client', 'cf-connecting-ip': '192.0.2.30' });
    expect(denied.status).toBe(503);
    await reset();
    const repeat = await get(page, { ...roomy, 'x-fixture-instance': 'client', 'cf-connecting-ip': '192.0.2.30' });
    expect(repeat.status).toBe(503);
    expect((await counters()).ledgerCalls).toBe(0);
    const neighbour = await get(page, { ...roomy, 'x-fixture-instance': 'client', 'cf-connecting-ip': '192.0.2.31' });
    expect(await neighbour.text()).toBe('rendered');
    await settledLedger();
  });

  it('refuses in-flight contention per class for 5 s only, without the exhaustion alert', async () => {
    const pending = admitInput({ reserve: 5_000_000 });
    expect((await post('/fixture/admit', pending)).admitted).toBe(true);
    const headers = { ...caps(BIG, BIG, BIG, 10_000_000), 'x-fixture-instance': 'inflight', 'cf-connecting-ip': '192.0.2.50' };
    const denied = await get(page, headers);
    expect(denied.status).toBe(503);
    expect(Number(denied.headers.get('retry-after'))).toBe(5);
    await denied.text();
    // A smaller class still fits beside the reservations.
    expect(await (await get('/api/command-palette/search?q=apex', headers)).text()).toBe('rendered');
    await until(async () => await tickets() === 1, 'the palette settle');
    expect((await windowRow(HOUR)).alerted).toBe(0);

    await reset();
    const memo = await get(page, { ...headers, 'x-fixture-now': String(NOW + 4_000) });
    expect(memo.status).toBe(503);
    expect(Number(memo.headers.get('retry-after'))).toBe(1);
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });
    // Once the reservations settle, the class is admitted after the short memo.
    await post('/fixture/settle', { id: pending.id, day: DAY, charge: 5_000_000, actual: 0, dayCap: BIG });
    expect(await (await get(page, { ...headers, 'x-fixture-now': String(NOW + 5_001) })).text()).toBe('rendered');
    await settledLedger();
  });

  it('alerts only when a full-budget class finds the day or hour window spent', async () => {
    const headers = { ...caps(100_000_000, 100_000_000, 100_000_000, 100_000_000), 'x-fixture-instance': 'alert', 'cf-connecting-ip': '192.0.2.60' };
    await ledger.prepare('INSERT INTO search_budget_window(win,client,charged) VALUES(?,?,?)').bind(HOUR, '', 59_000_000).run();
    // Typeahead stops at 60% of the hour: refused until the next hour, no alert.
    const suggest = await get('/api/search?q=apex', headers);
    expect(suggest.status).toBe(503);
    expect(Number(suggest.headers.get('retry-after'))).toBe(1800);
    // Pages still run.
    expect(await (await get(page, headers)).text()).toBe('rendered');
    await settledLedger();
    expect((await windowRow(HOUR)).alerted).toBe(0);

    // The hour window spent for pages: the first such denial in the hour alerts.
    await ledger.prepare('UPDATE search_budget_window SET charged=? WHERE win=? AND client=?').bind(99_000_000, HOUR, '').run();
    const denied = await get(page, headers);
    expect(denied.status).toBe(503);
    expect(Number(denied.headers.get('retry-after'))).toBe(1800);
    for (let i = 0; i < 100 && (await windowRow(HOUR)).alerted !== 1; i++) await new Promise(resolve => setTimeout(resolve, 20));
    expect((await windowRow(HOUR)).alerted).toBe(1);
  });

  it('settles after the streamed body ends with the rows the meter saw', async () => {
    const response = await get(page, { 'x-fixture-render': 'stream', 'x-fixture-instance': 'stream', 'cf-connecting-ip': '192.0.2.40' });
    const body = await response.text();
    const observed = Number(body.match(/rows:(\d+)$/)[1]);
    expect(body.startsWith('shell;')).toBe(true);
    expect(observed).toBeGreaterThan(FIXTURE_ROWS);
    await settledLedger();
    // Rows read while streaming (after the Response was returned) are included.
    expect(await windowRow(DAY)).toMatchObject({ actual: observed, charged: 500_000, reserved: 0, admitted: 1 });
    expect(await windowRow(DAY, clientOf('192.0.2.40'))).toMatchObject({ actual: observed, charged: 500_000, reserved: 0 });
  });

  it('keeps the full reservation when a statement is still pending after the wait', async () => {
    const response = await get(page, { 'x-fixture-render': 'slow', 'x-fixture-slow': '1', 'x-fixture-settle-wait': '50',
      'x-fixture-instance': 'slow', 'cf-connecting-ip': '192.0.2.41' });
    await response.text();
    await settledLedger();
    const day = await windowRow(DAY);
    expect(day.charged).toBe(6_000_000);
    expect(day.actual).toBeLessThan(6_000_000);
    expect(day.reserved).toBe(0);
  });

  it('answers the 11th page render in a minute with a static 429 before the ledger', async () => {
    const headers = { 'x-fixture-instance': 'limit' };
    const exercise = async prefix => {
      const minute = Math.floor(Date.now() / 60_000);
      for (let i = 0; i < 10; i++) {
        const response = await get(page, { ...headers, 'cf-connecting-ip': `${prefix}::${i + 1}` });
        expect(response.status).toBe(200);
        await response.text();
      }
      await settledLedger();
      await reset();
      const limited = await get(page, { ...headers, 'cf-connecting-ip': `${prefix}::1` });
      return { limited, crossedMinute: Math.floor(Date.now() / 60_000) !== minute };
    };
    let { limited, crossedMinute } = await exercise('2001:db8:aa:bb');
    // The native limiter uses the real clock, independently of x-fixture-now.
    // Retry once with a fresh /64 only if the fill crossed a minute boundary.
    if (limited.status === 200 && crossedMinute) {
      await limited.text();
      await settledLedger();
      ({ limited } = await exercise('2001:db8:aa:bd'));
    }
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });
    // Another /64 is unaffected.
    expect(await (await get(page, { ...headers, 'cf-connecting-ip': '2001:db8:aa:cc::1' })).text()).toBe('rendered');
    await settledLedger();
  });
});

const PAGE = '/search?q=apex';
const capsHeader = (day, hour, client, inflight) => ({ 'x-fixture-caps': JSON.stringify({ day, hour, client, inflight }) });
const PRODUCTION = capsHeader(200_000_000, 60_000_000, 40_000_000, 20_000_000);
const STAGING = capsHeader(20_000_000, 10_000_000, 8_000_000, 10_000_000);
// A denial alert runs in waitUntil; give it time to land before asserting it did not.
const noAlert = async () => {
  await sleep(200);
  expect(await rows('SELECT win FROM search_budget_window WHERE alerted>0')).toEqual([]);
  expect((await stats()).errors.filter(line => line.includes('exhausted'))).toEqual([]);
};

describe('Worker: in flight across UTC midnight (P2)', () => {
  it('refuses a page at 00:00:01 beside 3 x 6M pending from 23:59:59 as contention, then admits once they settle', async () => {
    const late = Date.UTC(2026, 9, 2, 23, 59, 59), early = Date.UTC(2026, 9, 3, 0, 0, 1);
    const pending = [];
    for (const ip of ['192.0.2.90', '192.0.2.91', '192.0.2.92']) {
      // The tickets the Worker's admission batch makes for three pages at 23:59:59.
      const ticket = admitInput({ day: 'd2026-10-02', hour: 'h2026-10-02T23', now: late, client: clientOf(ip), reserve: 6_000_000,
        dayLimit: 200_000_000, hourLimit: 60_000_000, inflight: 20_000_000, clientCap: 40_000_000 });
      expect((await post('/fixture/admit', ticket)).admitted).toBe(true);
      pending.push(ticket);
    }
    const headers = { ...PRODUCTION, 'x-fixture-instance': 'midnight', 'cf-connecting-ip': '192.0.2.93' };
    const refused = await get(PAGE, { ...headers, 'x-fixture-now': String(early) });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect(await refused.text()).toContain('<form');
    expect((await counters()).renders).toBe(0);
    expect(await tickets()).toBe(3);
    expect(await outstanding()).toBe(18_000_000);
    await noAlert();

    // They settle at their floor into the previous day's windows; after the
    // short memo the next page is admitted.
    for (const ticket of pending) await post('/fixture/settle', { id: ticket.id, day: 'd2026-10-02', charge: 500_000, actual: 0, dayCap: 200_000_000 });
    expect(await windowRow('d2026-10-02')).toMatchObject({ reserved: 0, charged: 1_500_000 });
    expect(await (await get(PAGE, { ...headers, 'x-fixture-now': String(early + 5_001) })).text()).toBe('rendered');
    await settledLedger();
    expect(await windowRow('d2026-10-03')).toMatchObject({ reserved: 0, charged: 500_000, admitted: 1 });
  });
});

describe('Worker: pending reservations are contention, not exhaustion (P3)', () => {
  it('answers a second page beside a pending 6M page with Retry-After 5, no alert and a 5 s memo (staging caps)', async () => {
    const ip = '192.0.2.70';
    const first = admitInput({ client: clientOf(ip), reserve: 6_000_000,
      dayLimit: 20_000_000, hourLimit: 10_000_000, inflight: 10_000_000, clientCap: 8_000_000 });
    expect((await post('/fixture/admit', first)).admitted).toBe(true);
    expect(await windowRow(DAY)).toMatchObject({ reserved: 6_000_000, charged: 0 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: 6_000_000, charged: 0 });
    const headers = { ...STAGING, 'x-fixture-instance': 'contention', 'cf-connecting-ip': ip };
    const t1 = NOW + 1_000;

    const second = await get(PAGE, { ...headers, 'x-fixture-now': String(t1) });
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('5');
    await second.text();
    expect((await counters()).renders).toBe(0);
    await noAlert();

    // The memo is the short one: 4 s later, refused without the ledger.
    await reset();
    const memo = await get(PAGE, { ...headers, 'x-fixture-now': String(t1 + 4_000) });
    expect(memo.status).toBe(503);
    expect(memo.headers.get('retry-after')).toBe('1');
    await memo.text();
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 0 });

    // The first page settles at its floor; the same isolate admits as soon as the memo ends.
    await post('/fixture/settle', { id: first.id, day: DAY, charge: 500_000, actual: 0, dayCap: 20_000_000 });
    expect(await (await get(PAGE, { ...headers, 'x-fixture-now': String(t1 + 5_001) })).text()).toBe('rendered');
    await settledLedger();
    expect(await windowRow(DAY)).toMatchObject({ reserved: 0, charged: 1_000_000, admitted: 2 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: 0, charged: 1_000_000, alerted: 0 });
    expect((await stats()).errors.filter(line => line.includes('exhausted'))).toEqual([]);
  });

  it('keeps a client\'s own pending reservation from refusing its smaller searches or its neighbours', async () => {
    const ip = '192.0.2.72';
    const first = admitInput({ client: clientOf(ip), reserve: 6_000_000,
      dayLimit: 200_000_000, hourLimit: 60_000_000, inflight: 20_000_000, clientCap: 8_000_000 });
    expect((await post('/fixture/admit', first)).admitted).toBe(true);
    const headers = { ...capsHeader(200_000_000, 60_000_000, 8_000_000, 20_000_000), 'x-fixture-instance': 'client-contention', 'cf-connecting-ip': ip };
    const second = await get(PAGE, headers);
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('5');
    await second.text();
    // Its palette (1.5M) fits beside the pending page; a neighbour's page is admitted.
    expect(await (await get('/api/command-palette/search?q=apex', headers)).text()).toBe('rendered');
    expect(await (await get(PAGE, { ...headers, 'cf-connecting-ip': '192.0.2.73' })).text()).toBe('rendered');
    await post('/fixture/settle', { id: first.id, day: DAY, charge: 500_000, actual: 0, dayCap: 200_000_000 });
    await settledLedger();
    await noAlert();
  });

  it('still answers a window spent by charged rows as exhausted, beside pending reservations', async () => {
    const pending = admitInput({ client: clientOf('192.0.2.74'), reserve: 6_000_000,
      dayLimit: 200_000_000, hourLimit: 60_000_000, inflight: 20_000_000, clientCap: 40_000_000 });
    expect((await post('/fixture/admit', pending)).admitted).toBe(true);
    await ledger.prepare('UPDATE search_budget_window SET charged=? WHERE win=? AND client=?').bind(55_000_000, HOUR, '').run();
    const denied = await get(PAGE, { ...PRODUCTION, 'x-fixture-instance': 'spent-beside-pending', 'cf-connecting-ip': '192.0.2.75' });
    expect(denied.status).toBe(503);
    expect(Number(denied.headers.get('retry-after'))).toBe(1800);
    await denied.text();
    await until(async () => (await windowRow(HOUR)).alerted === 1, 'the exhaustion alert');
    await post('/fixture/settle', { id: pending.id, day: DAY, charge: 500_000, actual: 0, dayCap: 200_000_000 });
  });
});

describe('Worker: a global denial memo ends with its window (P3)', () => {
  it('admits at 13:00:01 after an hour-window denial at 12:59:59 in the same isolate', async () => {
    await ledger.prepare('INSERT INTO search_budget_window(win,client,charged) VALUES(?,?,?)').bind(HOUR, '', 59_000_000).run();
    const headers = { ...PRODUCTION, 'x-fixture-instance': 'hour-reset', 'cf-connecting-ip': '192.0.2.80' };
    const denied = await get(PAGE, { ...headers, 'x-fixture-now': String(Date.UTC(2026, 9, 2, 12, 59, 59)) });
    expect(denied.status).toBe(503);
    expect(denied.headers.get('retry-after')).toBe('1');
    await denied.text();
    await reset();
    const next = await get(PAGE, { ...headers, 'x-fixture-now': String(Date.UTC(2026, 9, 2, 13, 0, 1)) });
    expect(await next.text()).toBe('rendered');
    expect((await counters()).ledgerCalls).toBeGreaterThan(0);
    await settledLedger();
    expect(await windowRow('h2026-10-02T13')).toMatchObject({ admitted: 1, charged: 500_000 });
  });

  it('admits at 00:00:01 after a day-window denial at 23:59:59 in the same isolate', async () => {
    await ledger.prepare('INSERT INTO search_budget_window(win,client,charged) VALUES(?,?,?)').bind(DAY, '', 199_000_000).run();
    const headers = { ...PRODUCTION, 'x-fixture-instance': 'day-reset', 'cf-connecting-ip': '192.0.2.81' };
    const denied = await get(PAGE, { ...headers, 'x-fixture-now': String(Date.UTC(2026, 9, 2, 23, 59, 59)) });
    expect(denied.status).toBe(503);
    expect(denied.headers.get('retry-after')).toBe('1');
    await denied.text();
    await reset();
    const next = await get(PAGE, { ...headers, 'x-fixture-now': String(Date.UTC(2026, 9, 3, 0, 0, 1)) });
    expect(await next.text()).toBe('rendered');
    expect((await counters()).ledgerCalls).toBeGreaterThan(0);
    await settledLedger();
    expect(await windowRow('d2026-10-03')).toMatchObject({ admitted: 1, charged: 500_000 });
  });
});

describe('Worker: settle on every way a body ends', () => {
  const selectRows = async () => (await app.prepare('SELECT * FROM fixture_rows').all()).meta.rows_read;

  it('settles exactly once at the metered rows when the body is cancelled', async () => {
    const response = await get(PAGE, { 'x-fixture-render': 'endless', 'x-fixture-cancel': '1', 'x-fixture-instance': 'cancel', 'cf-connecting-ip': '192.0.2.42' });
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/^cancelled after rows:\d+;$/);
    // The body would stream for 30 s; only the cancel can end it this soon.
    await settledLedger();
    const actual = await selectRows();
    expect(await windowRow(DAY)).toMatchObject({ admitted: 1, reserved: 0, charged: 500_000, actual });
    await sleep(100);
    expect((await stats()).settles).toBe(1);
  });

  it('settles exactly once at the metered rows when the body errors', async () => {
    const response = await get(PAGE, { 'x-fixture-render': 'error', 'x-fixture-instance': 'body-error', 'cf-connecting-ip': '192.0.2.43' });
    await response.text().catch(() => '');
    await settledLedger();
    const actual = await selectRows();
    expect(await windowRow(DAY)).toMatchObject({ admitted: 1, reserved: 0, charged: 500_000, actual });
    await sleep(100);
    expect((await stats()).settles).toBe(1);
  });

  it('leaves a ticket whose settle failed for reclaim at its full reservation, and a late settle never charges twice', async () => {
    const ip = '192.0.2.44';
    const headers = { 'x-fixture-instance': 'settle-fail', 'cf-connecting-ip': ip };
    const served = await get(PAGE, { ...headers, 'x-fixture-env': 'settle-fail' });
    expect(await served.text()).toBe('rendered');
    await until(async () => (await stats()).errors.some(line => line.includes('ledger unavailable')), 'the failed settle');
    expect((await stats()).settles).toBe(1);
    const [ticket] = await rows('SELECT * FROM search_budget_ticket');
    expect(ticket).toMatchObject({ day: DAY, hour: HOUR, client: clientOf(ip), reserved: 6_000_000, created_ms: NOW });
    expect(await windowRow(DAY)).toMatchObject({ reserved: 6_000_000, charged: 0, admitted: 1 });

    // Ten minutes later the next admission in the isolate reclaims it at the full reservation.
    const later = NOW + 600_001;
    expect(await (await get(PAGE, { ...headers, 'x-fixture-now': String(later) })).text()).toBe('rendered');
    await settledLedger();
    const reclaimed = { reserved: 0, charged: 6_000_000 + 500_000, admitted: 2 };
    expect(await windowRow(DAY)).toMatchObject(reclaimed);
    expect(await windowRow(HOUR)).toMatchObject(reclaimed);
    expect(await windowRow(DAY, clientOf(ip))).toMatchObject(reclaimed);

    // The original settle arriving late changes nothing.
    const before = await rows('SELECT * FROM search_budget_window ORDER BY win,client');
    const late = await post('/fixture/settle', { id: ticket.id, day: DAY, charge: 500_000, actual: 10, dayCap: BIG });
    expect(late.rowsWritten).toBe(0);
    expect(await rows('SELECT * FROM search_budget_window ORDER BY win,client')).toEqual(before);
  });
});

describe('ledger: a failed settle', () => {
  it('rolls back entirely when it fails part-way, leaving the ticket for reclaim; reclaim then a late settle charge once', async () => {
    const client = 'e'.repeat(32);
    const ticket = admitInput({ reserve: 3000, client });
    expect((await post('/fixture/admit', ticket)).admitted).toBe(true);
    // The client row has less `actual` than the global rows, so a negative
    // actual passes the day and hour updates and fails the client one (CHECK).
    await ledger.prepare("UPDATE search_budget_window SET actual=1000 WHERE client=''").run();
    const before = await rows('SELECT * FROM search_budget_window ORDER BY win,client');
    const failed = await mf.dispatchFetch('https://staging.vspodex.app/fixture/settle', {
      method: 'POST', body: JSON.stringify({ id: ticket.id, day: DAY, charge: 100, actual: -500, dayCap: BIG }) });
    expect(failed.status).toBe(500);
    await failed.text();
    expect(await rows('SELECT * FROM search_budget_window ORDER BY win,client')).toEqual(before);
    expect(await rows('SELECT id,reserved FROM search_budget_ticket')).toEqual([{ id: ticket.id, reserved: 3000 }]);

    const later = NOW + 600_001;
    expect((await post('/fixture/admit', admitInput({ reserve: 100, now: later, reclaimBefore: later - 600_000 }))).admitted).toBe(true);
    expect(await windowRow(DAY)).toMatchObject({ reserved: 100, charged: 3000 });
    expect(await windowRow(HOUR)).toMatchObject({ reserved: 100, charged: 3000 });
    expect(await windowRow(DAY, client)).toMatchObject({ reserved: 0, charged: 3000 });
    const reclaimed = await rows('SELECT * FROM search_budget_window ORDER BY win,client');
    const late = await post('/fixture/settle', { id: ticket.id, day: DAY, charge: 100, actual: 50, dayCap: BIG });
    expect(late.rowsWritten).toBe(0);
    expect(await rows('SELECT * FROM search_budget_window ORDER BY win,client')).toEqual(reclaimed);
  });
});

describe('Worker: category directory', () => {
  const admissionOf = async (path, headers = {}) => {
    const response = await get(path, { 'x-fixture-render': 'admission', ...headers });
    expect(response.status, path).toBe(200);
    return response.json();
  };

  it('admits every uncached render through the ledger and settles it at the 50K floor', async () => {
    const headers = { 'x-fixture-instance': 'category', 'cf-connecting-ip': '192.0.2.100' };
    for (const path of ['/category', '/ja/category?utm_source=feed', '/zh-Hans/category', '/category?game=']) {
      expect(await admissionOf(path, headers), path).toEqual({ state: 'admitted', ceilingRows: 600_000, retryAfterSeconds: 60 });
    }
    // An RSC navigation renders the page too.
    expect((await admissionOf('/category?_rsc=abc', { ...headers, rsc: '1' })).state).toBe('admitted');
    const streamed = await get('/category', { ...headers, 'x-fixture-render': 'stream' });
    const observed = Number((await streamed.text()).match(/rows:(\d+)$/)[1]);
    await settledLedger();
    expect(await windowRow(DAY)).toMatchObject({ admitted: 6, reserved: 0, charged: 6 * 50_000 });
    expect((await windowRow(DAY)).actual).toBeGreaterThanOrEqual(observed);
    expect(await windowRow(DAY, clientOf('192.0.2.100'))).toMatchObject({ admitted: 6, charged: 6 * 50_000 });
  });

  it('exempts auto prefetches and legacy ?game= redirects without the limiter or the ledger', async () => {
    const headers = { 'x-fixture-instance': 'category-exempt', 'cf-connecting-ip': '192.0.2.101' };
    const prefetch = { rsc: '1', 'next-router-prefetch': '1' };
    for (const [path, extra] of [['/category', prefetch], ['/ja/category?_rsc=x', prefetch], ['/category?game=apex', {}], ['/en/category?game=apex', {}]]) {
      expect((await admissionOf(path, { ...headers, ...extra })).state, path).toBe('exempt');
    }
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 4 });
    expect(await rows('SELECT count(*) n FROM search_budget_window')).toEqual([{ n: 0 }]);
  });

  it('exempts server actions posted to the directory or a search page from the limiter and the ledger', async () => {
    const ip = { 'x-fixture-instance': 'category-action', 'cf-connecting-ip': '192.0.2.103' };
    const action = { ...ip, 'x-fixture-now': String(NOW), 'x-fixture-render': 'admission', 'next-action': '7f00aa', 'content-type': 'text/plain;charset=UTF-8' };
    // Twelve rounds: more than the page limiter's 10 a minute for one address.
    for (let i = 0; i < 12; i++) {
      for (const path of ['/category', '/ja/search?q=apex']) {
        const response = await mf.dispatchFetch(`https://staging.vspodex.app${path}`, { method: 'POST', headers: action, body: '[]' });
        expect(response.status, path).toBe(200);
        expect((await response.json()).state, path).toBe('exempt');
      }
    }
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 24 });
    expect(await rows('SELECT count(*) n FROM search_budget_window')).toEqual([{ n: 0 }]);
    // The address still has its page tokens for a render.
    expect((await admissionOf('/category', ip)).state).toBe('admitted');
  });

  it.each([['no-ledger', 110], ['empty-ledger', 111], ['bad-caps', 112], ['no-key', 113], ['empty-key', 114]])('fails closed with %s: a static category page, the origin never called', async (variant, host) => {
    // Its own address: the page limiter runs first and other tests spend the default one's tokens.
    for (const path of ['/category', '/ja/category', '/category?x=1']) {
      const response = await get(path, { 'x-fixture-env': variant, 'x-fixture-instance': `category-${variant}`, 'cf-connecting-ip': `192.0.2.${host}` });
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
      expect(response.headers.get('content-type'), path).toMatch(/^text\/html/);
      const html = await response.text();
      expect(html, path).toContain('href="/streams"');
      expect(html, path).not.toContain('<form');
    }
    expect((await counters()).renders).toBe(0);
  });

  it('passes /category through on PostgreSQL with no ledger call', async () => {
    const response = await get('/category?x=1', { 'x-fixture-env': 'pg', 'x-fixture-instance': 'category-pg' });
    expect(await response.text()).toBe('rendered');
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 1 });
  });

  it('shares the windows with search: a spent hour refuses the directory too', async () => {
    await ledger.prepare('INSERT INTO search_budget_window(win,client,charged) VALUES(?,?,?)').bind(HOUR, '', 59_900_000).run();
    const denied = await get('/category', { ...PRODUCTION, 'x-fixture-instance': 'category-spent', 'cf-connecting-ip': '192.0.2.102' });
    expect(denied.status).toBe(503);
    expect(Number(denied.headers.get('retry-after'))).toBe(1800);
    expect(await denied.text()).toContain('href="/streams"');
    expect((await counters()).renders).toBe(0);
  });
});

// PR #1372 round 1, through the production composition (worker.mjs): the
// response cache in front of the ledger and the backend. Failure mode: an
// admitted /category render streams its loading shell (200, cacheable
// headers), a read held until then reaches the 2x ceiling, the store's next
// gate refuses and the error goes into the same body, which the response
// cache stores under the ordinary key: the next visitors get it as a HIT for
// 60 s. Expected: that response is never stored; the next request renders
// again, and a good render is stored and served as usual.
describe('Worker: a /category render refused after admission', () => {
  const visit = (version, ip, extra = {}) => get('/category', {
    'x-fixture-cache': version, 'x-fixture-instance': 'category-cache', 'cf-connecting-ip': ip,
    cookie: 'ts-locale=ja', 'x-fixture-render': 'page', ...extra,
  });

  it('is never stored: the next request reaches the origin, and a good render is stored', async () => {
    const refused = await visit('refused-1', '192.0.2.120', { 'x-fixture-rows-read': '600000' });
    expect(refused.status).toBe(200);
    expect(await refused.text()).toBe('<html>shell;error:SEARCH_BUSY;');
    // Drained and settled at what it read, past the ceiling.
    expect(await tickets()).toBe(0);
    expect((await windowRow(DAY)).actual).toBeGreaterThanOrEqual(600_000 + FIXTURE_ROWS);
    const next = await visit('refused-1', '192.0.2.120');
    expect(next.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await next.text()).toBe('<html>shell;wall;');
    const hit = await visit('refused-1', '192.0.2.120');
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await hit.text()).toBe('<html>shell;wall;');
    expect((await counters()).renders).toBe(2);
    expect((await windowRow(DAY)).admitted).toBe(2);
  });

  // Round 2 hardening: a PostgreSQL access attempted mid-stream inside a D1
  // request (an unported caller) leaves an error under 200 just like a refusal;
  // it must not be stored either.
  it('is never stored after a mid-stream PostgreSQL violation either', async () => {
    const violated = await visit('violation-1', '192.0.2.123', { 'x-fixture-render': 'page-violation' });
    expect(violated.status).toBe(200);
    expect(await violated.text()).toBe('<html>shell;error:NATIVE_STORAGE_UNAVAILABLE;');
    const next = await visit('violation-1', '192.0.2.123');
    expect(next.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await next.text()).toBe('<html>shell;wall;');
    expect((await counters()).renders).toBe(2);
  });

  it('stores a render that stays under its ceiling on the first visit', async () => {
    const first = await visit('admitted-1', '192.0.2.121');
    expect(first.headers.get('x-vspodex-response-cache')).toBe('MISS');
    expect(await first.text()).toBe('<html>shell;wall;');
    const hit = await visit('admitted-1', '192.0.2.121');
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect((await counters()).renders).toBe(1);
  });

  it('leaves PostgreSQL caching as it was', async () => {
    const pg = { 'x-fixture-env': 'pg', 'x-fixture-render': 'static-page' };
    expect((await visit('pg-1', '192.0.2.122', pg)).headers.get('x-vspodex-response-cache')).toBe('MISS');
    const hit = await visit('pg-1', '192.0.2.122', pg);
    expect(hit.headers.get('x-vspodex-response-cache')).toBe('HIT');
    expect(await hit.text()).toBe('<html>static;');
    expect(await counters()).toEqual({ ledgerCalls: 0, renders: 1 });
  });
});
