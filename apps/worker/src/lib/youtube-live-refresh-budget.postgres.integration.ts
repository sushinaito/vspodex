import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
vi.mock('./quota', () => ({ getQuotaSnapshot: async () => ({ mode: 'normal', pct: 0.35 }) }));
import { admitYoutubeLiveRefresh, resetYoutubeLiveRefreshBudget } from './youtube-live-refresh-budget';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw new Error('TSUKIMI_TEST_DATABASE_URL is required.');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) {
  throw new Error('Refusing non-loopback or unexpected integration database.');
}
const clients = Array.from({ length: 2 }, () => postgres(rawUrl, {
  max: 1, prepare: false, ssl: false, connect_timeout: 5,
  connection: { statement_timeout: 5000 },
}));
const admin = clients[0]!;
let created = false;
beforeAll(async () => {
  if ((await admin`SELECT to_regclass('youtube_live_refresh_budget') AS t`)[0]!.t)
    throw new Error('Disposable budget table already exists; refusing to overwrite it.');
  await admin.unsafe(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  END $$;`);
  await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0071_youtube_live_refresh_budget.sql', import.meta.url), 'utf8'));
  created = true;
  await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0082_youtube_live_refresh_budget_5000.sql', import.meta.url), 'utf8'));
  await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0084_external_refresh_viewer_budget.sql', import.meta.url), 'utf8'));
});
afterAll(async () => {
  try { if (created) await admin`DROP TABLE youtube_live_refresh_budget,external_refresh_viewer_budget`; }
  finally { await Promise.all(clients.map(c => c.end({ timeout: 1 }))); }
});
it('two independent sessions cannot both reserve the last four units', async () => {
  await admin`INSERT INTO youtube_live_refresh_budget VALUES
    (true, (now() AT TIME ZONE 'America/Los_Angeles')::date, 4996, now())`;
  const pids = await Promise.all(clients.map(c => c`SELECT pg_backend_pid() AS pid`));
  expect(new Set(pids.map(r => r[0]!.pid)).size).toBe(2);
  const results = await Promise.all(clients.map(c => admitYoutubeLiveRefresh(drizzle(c))));
  expect(results.filter(Boolean)).toHaveLength(1);
  resetYoutubeLiveRefreshBudget();
  expect(await admitYoutubeLiveRefresh(drizzle(admin))).toBe(false);
  expect((await admin`SELECT units_reserved FROM youtube_live_refresh_budget`)[0]!.units_reserved).toBe(5000);
});
