import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The D1 staging rehearsal (docs/runbook-d1-full-copy.md) gives the staging
// Worker an application database and the private copy transport. Cutover gate
// G7: staging serves the site from D1, pinned to the verified G5 copy. Gate G8:
// production serves its own D1, pinned to the cutover snapshot; this change is
// merged only after the flip it describes is live and accepted (plan §4.5).
const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { unstable_readConfig } = webRequire('wrangler');
const configPath = fileURLToPath(new URL('../../apps/web/wrangler.jsonc', import.meta.url));
const read = env => unstable_readConfig({ config: configPath, env });

test('staging has the rehearsal APP_DB binding and the transport settings', () => {
  const config = read('staging');
  const appDb = config.d1_databases.filter(d => d.binding === 'APP_DB');
  assert.equal(appDb.length, 1);
  assert.equal(appDb[0].database_name, 'vspodex-staging-app');
  // The rehearsal database created 2026-10-02 (wrangler d1 create, APAC). A
  // different id here would point the copy transport at another database.
  assert.equal(appDb[0].database_id, '00000000-0000-4000-8000-000000000012');
  assert.equal(config.d1_databases.filter(d => d.database_id === appDb[0].database_id).length, 1);
  assert.equal(config.vars.D1_WORKER_ENABLED, '1');
  assert.equal(config.vars.D1_WORKER_ORIGIN, 'https://staging.vspodex.app');
  assert.match(config.vars.D1_WORKER_NAMESPACE, /^[a-z][a-z0-9-]{0,63}$/);
  assert.equal(config.vars.APP_DB_NAMESPACE, config.vars.D1_WORKER_NAMESPACE);
  // The shared secret is a Wrangler secret, never a committed var.
  assert.equal('D1_WORKER_SECRET' in config.vars, false);
});

// Cutover gate G6 (production prep): production gets its application database
// and the signed copy transport, so the final copy can target it (the backend
// switch is the G8 test below).
test('production has the application D1 binding and the transport settings', () => {
  const config = read('');
  const appDb = config.d1_databases.filter(d => d.binding === 'APP_DB');
  assert.equal(appDb.length, 1);
  assert.equal(appDb[0].database_name, 'vspodex-app');
  // Created 2026-10-03 (cf d1 create, APAC hint). A different id here would
  // point the production copy transport at another database.
  assert.equal(appDb[0].database_id, '00000000-0000-4000-8000-000000000005');
  assert.equal(config.d1_databases.filter(d => d.database_id === appDb[0].database_id).length, 1);
  assert.notEqual(appDb[0].database_id, read('staging').d1_databases.find(d => d.binding === 'APP_DB').database_id);
  assert.equal(config.vars.D1_WORKER_ENABLED, '1');
  assert.equal(config.vars.D1_WORKER_ORIGIN, 'https://www.vspodex.app');
  assert.equal(config.vars.D1_WORKER_NAMESPACE, 'vspodex-app');
  assert.equal(config.vars.APP_DB_NAMESPACE, config.vars.D1_WORKER_NAMESPACE);
  assert.notEqual(config.vars.D1_WORKER_NAMESPACE, read('staging').vars.D1_WORKER_NAMESPACE);
  assert.equal('D1_WORKER_SECRET' in config.vars, false);
});

test('production carries its own search ledger, limiters and the documented caps', () => {
  const config = read(''), staging = read('staging');
  const ledger = config.d1_databases.find(d => d.binding === 'SEARCH_BUDGET_DB');
  assert.equal(ledger?.database_name, 'vspodex-search-budget');
  assert.equal(ledger.database_id, '00000000-0000-4000-8000-000000000006');
  assert.notEqual(ledger.database_id, staging.d1_databases.find(d => d.binding === 'SEARCH_BUDGET_DB').database_id);
  const ids = Object.fromEntries(config.ratelimits.map(r => [r.name, r.namespace_id]));
  assert.deepEqual([ids.SEARCH_PAGE_LIMITER, ids.SEARCH_TYPEAHEAD_LIMITER], ['4103', '4104']);
  const stagingIds = staging.ratelimits.map(r => r.namespace_id);
  for (const id of config.ratelimits.map(r => r.namespace_id)) assert.equal(stagingIds.includes(id), false, id);
  // docs/runbook-cloudflare-budget.md, "Production (at the D1 flip)".
  assert.deepEqual(CAPS.map(key => config.vars[key]), ['200000000', '60000000', '40000000', '20000000']);
});

// G8: the snapshot is the one the cutover of 2026-10-08 (03:00 JST) exports,
// imports and verifies into vspodex-app; the Worker refuses any other identity.
test('production serves the site from its own D1, pinned to the cutover snapshot', () => {
  const config = read('');
  assert.equal(config.vars.APP_DATABASE_BACKEND, 'd1');
  assert.equal(config.vars.D1_IMPORT_SNAPSHOT_ID, 'prod-20261008-a');
  assert.match(config.vars.D1_IMPORT_SNAPSHOT_ID, /^[A-Za-z0-9_-]{1,100}$/);
  const appDb = config.d1_databases.find(d => d.binding === 'APP_DB');
  assert.equal(appDb?.database_name, 'vspodex-app');
  assert.equal(config.vars.APP_DB_NAMESPACE, 'vspodex-app');
  assert.notEqual(config.vars.D1_IMPORT_SNAPSHOT_ID, read('staging').vars.D1_IMPORT_SNAPSHOT_ID);
});

// G7: the snapshot is the staging re-copy (G5', 2026-10-06) made under the catalog
// refreshed for 0119/0121 (886ddfdd); the G5 copy (staging-g5-20261005) is at the
// old catalog. The Worker refuses to serve any other import identity.
test('staging serves the site from its own D1, pinned to the verified G5\' copy', () => {
  const config = read('staging');
  assert.equal(config.vars.APP_DATABASE_BACKEND, 'd1');
  assert.equal(config.vars.D1_IMPORT_SNAPSHOT_ID, 'staging-g5b-20261006');
  assert.match(config.vars.D1_IMPORT_SNAPSHOT_ID, /^[A-Za-z0-9_-]{1,100}$/);
  const appDb = config.d1_databases.find(d => d.binding === 'APP_DB');
  assert.equal(appDb?.database_name, 'vspodex-staging-app');
  assert.notEqual(appDb.database_id, read('').d1_databases.find(d => d.binding === 'APP_DB').database_id);
  assert.equal(config.vars.APP_DB_NAMESPACE, 'vspodex-staging-app');
});

// The search rows-read guard (apps/web/cloudflare/search-budget.ts) refuses
// search on D1 without its ledger, so any Worker that can be switched to the
// application database must carry the ledger, both limiters and valid caps.
const CAPS = ['SEARCH_BUDGET_DAY_ROWS', 'SEARCH_BUDGET_HOUR_ROWS', 'SEARCH_BUDGET_CLIENT_DAY_ROWS', 'SEARCH_BUDGET_INFLIGHT_ROWS'];
test('every Worker with an application database has the search ledger, limiters and caps', () => {
  let checked = 0;
  for (const env of ['', 'staging']) {
    const config = read(env), name = env || 'production';
    const appDb = config.d1_databases.find(d => d.binding === 'APP_DB');
    if (!appDb) continue;
    checked++;
    const ledger = config.d1_databases.filter(d => d.binding === 'SEARCH_BUDGET_DB');
    assert.equal(ledger.length, 1, name);
    assert.equal(ledger[0].migrations_dir, 'cloudflare/migrations/search-budget', name);
    const usage = config.d1_databases.find(d => d.binding === 'PRODUCT_USAGE_DB');
    assert.notEqual(ledger[0].database_id, appDb.database_id, name);
    assert.notEqual(ledger[0].database_id, usage?.database_id, name);
    assert.equal(config.d1_databases.filter(d => d.database_id === ledger[0].database_id).length, 1, name);
    const limits = Object.fromEntries(config.ratelimits.map(r => [r.name, r]));
    assert.deepEqual(limits.SEARCH_PAGE_LIMITER?.simple, { limit: 10, period: 60 }, name);
    assert.deepEqual(limits.SEARCH_TYPEAHEAD_LIMITER?.simple, { limit: 60, period: 60 }, name);
    const namespaces = config.ratelimits.map(r => r.namespace_id);
    assert.equal(new Set(namespaces).size, namespaces.length, name);
    const [day, hour, client, inflight] = CAPS.map(key => {
      const value = config.vars[key];
      assert.match(String(value), /^[1-9]\d*$/, `${name} ${key}`);
      assert.ok(Number.isSafeInteger(Number(value)), `${name} ${key}`);
      return Number(value);
    });
    assert.ok(client <= day && hour <= day && inflight <= hour, name);
    assert.equal('SEARCH_BUDGET_KEY' in config.vars, false, name);
  }
  assert.equal(checked, 2, 'production and staging both carry the application database');
});

test('staging uses the created search ledger and the small staging caps', () => {
  const config = read('staging');
  const ledger = config.d1_databases.find(d => d.binding === 'SEARCH_BUDGET_DB');
  assert.equal(ledger.database_name, 'vspodex-staging-search-budget');
  assert.equal(ledger.database_id, '00000000-0000-4000-8000-000000000013');
  const limits = Object.fromEntries(config.ratelimits.map(r => [r.name, r.namespace_id]));
  assert.deepEqual([limits.SEARCH_PAGE_LIMITER, limits.SEARCH_TYPEAHEAD_LIMITER], ['4105', '4106']);
  assert.deepEqual(CAPS.map(key => config.vars[key]), ['20000000', '10000000', '8000000', '10000000']);
});

// Notes refuse a create once the database's own size plus reservations would
// pass NOTE_DATABASE_CEILING_BYTES (apps/web/lib/notes/limits.ts). The default,
// 460,000,000 bytes, guards the Supabase free tier. On D1 the sample is D1's own
// reported size: the G5 copy already measures 739 MB, so with the default every
// note create is refused as "capacity". A Worker that serves from D1 therefore
// sets the D1 ceiling (4 GiB, the subtitle publisher's D1 ceiling); a Worker
// still on PostgreSQL must not, or it would lift the Supabase guard.
const NOTE_D1_CEILING_BYTES = String(4 * 1024 ** 3);
test('the note storage ceiling follows the backend each Worker serves from', () => {
  for (const env of ['', 'staging']) {
    const vars = read(env).vars, name = env || 'production';
    if (vars.APP_DATABASE_BACKEND === 'd1') assert.equal(vars.NOTE_DATABASE_CEILING_BYTES, NOTE_D1_CEILING_BYTES, name);
    else assert.equal('NOTE_DATABASE_CEILING_BYTES' in vars, false, name);
  }
});
