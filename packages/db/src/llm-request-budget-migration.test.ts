import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

const db = new PGlite();
const migration = readFileSync(new URL('../migrations/0068_llm_request_budget.sql',import.meta.url),'utf8');
beforeAll(async () => {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE grok_second_pass BYPASSRLS; CREATE ROLE subtitle_runner;');
  await db.exec(migration);
},30000);
beforeEach(async () => { await db.exec('TRUNCATE llm_request_budget'); await db.exec(migration); });
afterAll(() => db.close());

test('creating the ledger does not invent spent requests or disable working models', async () => {
  expect((await db.query('SELECT model, requests_reserved FROM llm_request_budget')).rows).toEqual([]);
});
test('reapplying preserves live usage and does not add per-day historical rows', async () => {
  await db.exec("INSERT INTO llm_request_budget (model, usage_date, requests_reserved) VALUES ('gemini-3.5-flash-lite','2026-01-01',42), ('gemma-4-26b-a4b-it','2026-01-01',7)");
  await db.exec(migration);
  expect((await db.query("SELECT requests_reserved,usage_date::text FROM llm_request_budget WHERE model='gemini-3.5-flash-lite'")).rows)
    .toEqual([{ requests_reserved: 42, usage_date: '2026-01-01' }]);
  expect((await db.query('SELECT count(*)::int AS n FROM llm_request_budget')).rows).toEqual([{ n: 2 }]);
  await expect(db.exec('UPDATE llm_request_budget SET requests_reserved=-1')).rejects.toThrow();
});
test('API and scoped automation roles have no access to the RLS-protected control rows', async () => {
  expect((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid='public.llm_request_budget'::regclass")).rows)
    .toEqual([{ relrowsecurity: true }]);
  for (const role of ['anon','authenticated','grok_second_pass','subtitle_runner']) {
    expect((await db.query('SELECT has_table_privilege($1,\'public.llm_request_budget\',\'SELECT,INSERT,UPDATE,DELETE\') AS allowed',[role])).rows)
      .toEqual([{ allowed: false }]);
  }
});
