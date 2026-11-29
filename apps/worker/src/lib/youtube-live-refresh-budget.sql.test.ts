import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { quota } = vi.hoisted(() => ({ quota: vi.fn() }));
vi.mock('./quota', () => ({ getQuotaSnapshot: quota }));
vi.mock('./log', () => ({ log: { warn: vi.fn() } }));
import { D1DeadlineError } from '@tsukimi/db/d1';
import { admitYoutubeLiveRefresh, reserveYoutubeLiveRefresh, resetYoutubeLiveRefreshBudget } from './youtube-live-refresh-budget';

const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
const execute = vi.fn(async (statement: SQL) => {
  const query = dialect.sqlToQuery(statement);
  return (await pg.query(query.sql, query.params)).rows;
});
const db = { execute } as never;
const migration = readFileSync(new URL('../../../../packages/db/migrations/0071_youtube_live_refresh_budget.sql', import.meta.url), 'utf8');
const expandedMigration = readFileSync(new URL('../../../../packages/db/migrations/0082_youtube_live_refresh_budget_5000.sql', import.meta.url), 'utf8');
beforeAll(async () => {
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE grok_second_pass BYPASSRLS; CREATE ROLE subtitle_runner;');
  await pg.exec(migration);
  await pg.exec(expandedMigration);
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0084_external_refresh_viewer_budget.sql', import.meta.url),'utf8'));
});
beforeEach(async () => {
  await pg.exec('TRUNCATE youtube_live_refresh_budget,external_refresh_viewer_budget');
  resetYoutubeLiveRefreshBudget();
  execute.mockClear();
  quota.mockReset().mockResolvedValue({ mode: 'normal', pct: 0.35 });
});
afterAll(() => pg.close());

it('reserves at most 5000 units across callers and restarts, with no refund', async () => {
  await pg.exec("INSERT INTO youtube_live_refresh_budget VALUES (true,(now() AT TIME ZONE 'America/Los_Angeles')::date,4996,now())");
  const results = await Promise.all([admitYoutubeLiveRefresh(db), admitYoutubeLiveRefresh({ execute } as never)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  resetYoutubeLiveRefreshBudget();
  expect(await admitYoutubeLiveRefresh(db)).toBe(false);
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 5000 }]);
  const count = execute.mock.calls.length;
  expect(await admitYoutubeLiveRefresh(db)).toBe(false);
  expect(execute).toHaveBeenCalledTimes(count);
});

it('reuses one row after the database Pacific day changes', async () => {
  await pg.exec("INSERT INTO youtube_live_refresh_budget VALUES (true,(now() AT TIME ZONE 'America/Los_Angeles')::date-1,5000,now())");
  expect(await admitYoutubeLiveRefresh(db)).toBe(true);
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 4 }]);
});

it.each([
  { mode: 'normal', pct: 0.95 }, { mode: 'live-only', pct: 0.95 },
  { mode: 'normal' }, { mode: 'live-only', pct: NaN },
  { mode: 'live-only', pct: Infinity }, { mode: 'stop', pct: 0.9 },
  { mode: 'stop', pct: 1 },
])('fails closed at the shared quota guard: %j', async snapshot => {
  quota.mockResolvedValue(snapshot);
  expect(await admitYoutubeLiveRefresh(db)).toBe(false);
  expect(execute).not.toHaveBeenCalled();
});

it('fails closed and caches outages rather than creating a retry loop', async () => {
  const failing = { execute: vi.fn().mockRejectedValue(new Error('missing migration')) };
  expect(await admitYoutubeLiveRefresh(failing as never)).toBe(false);
  expect(await admitYoutubeLiveRefresh(failing as never)).toBe(false);
  expect(failing.execute).toHaveBeenCalledTimes(1);
});

it('tells a store that could not answer apart from a refusal, and asks the store again after a minute (Oct 23)', async () => {
  // Oct 23: a 1 s D1 commit deadline on this reservation read as "budget
  // exhausted" to the live drain for five minutes. A refusal is an answer;
  // a store that could not answer is not.
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const failing = { execute: vi.fn().mockRejectedValue(new D1DeadlineError(1000)) };
    expect(await reserveYoutubeLiveRefresh(failing as never)).toBe('unavailable');
    expect(await reserveYoutubeLiveRefresh(failing as never)).toBe('unavailable');
    expect(await admitYoutubeLiveRefresh(failing as never)).toBe(false);
    expect(failing.execute).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 61_000);
    failing.execute.mockResolvedValue([{ admitted: true }]);
    expect(await reserveYoutubeLiveRefresh(failing as never)).toBe('admitted');
    expect(failing.execute).toHaveBeenCalledTimes(2);
    // A refusal still holds its lane for five minutes.
    quota.mockResolvedValue({ mode: 'stop', pct: 1 });
    expect(await reserveYoutubeLiveRefresh(failing as never)).toBe('denied');
    quota.mockResolvedValue({ mode: 'normal', pct: 0.35 });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await reserveYoutubeLiveRefresh(failing as never)).toBe('denied');
    expect(failing.execute).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('answers denied, not unavailable, for a storage error that would only repeat (round 1, P1)', async () => {
  // A missing function or a malformed acknowledgement is not a blip: it keeps
  // the five-minute hold and the drain's failure backoff.
  const broken = { execute: vi.fn().mockRejectedValue(new Error('function reserve_external_refresh(unknown, integer, boolean) does not exist')) };
  expect(await reserveYoutubeLiveRefresh(broken as never)).toBe('denied');
  expect(await reserveYoutubeLiveRefresh(broken as never)).toBe('denied');
  expect(broken.execute).toHaveBeenCalledTimes(1);
});

it('keeps the migration idempotent and the singleton private', async () => {
  await admitYoutubeLiveRefresh(db);
  await pg.exec(migration);
  await pg.exec(expandedMigration);
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 4 }]);
  expect((await pg.query("SELECT relrowsecurity FROM pg_class WHERE oid='youtube_live_refresh_budget'::regclass")).rows)
    .toEqual([{ relrowsecurity: true }]);
  for (const role of ['anon', 'authenticated', 'grok_second_pass', 'subtitle_runner']) {
    expect((await pg.query("SELECT has_table_privilege($1,'youtube_live_refresh_budget','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows)
      .toEqual([{ allowed: false }]);
  }
  await expect(pg.exec('UPDATE youtube_live_refresh_budget SET units_reserved=5001')).rejects.toThrow();
  await expect(pg.exec('UPDATE youtube_live_refresh_budget SET id=false')).rejects.toThrow();
});

it.each([
  { mode: 'normal', pct: 0.75 }, { mode: 'normal', pct: 0.79 },
  { mode: 'live-only', pct: 0.8 }, { mode: 'live-only', pct: 0.94999 },
])('admits live refresh below 95%, including live-only mode: %j', async snapshot => {
  quota.mockResolvedValue(snapshot);
  expect(await admitYoutubeLiveRefresh(db, 1)).toBe(true);
});

it('preserves spent units during upgrade and replay, with mixed reservation sizes', async () => {
  await pg.exec('ALTER TABLE youtube_live_refresh_budget DROP CONSTRAINT youtube_live_refresh_budget_units_reserved_check; ALTER TABLE youtube_live_refresh_budget ADD CONSTRAINT youtube_live_refresh_budget_units_reserved_check CHECK (units_reserved BETWEEN 0 AND 300)');
  await pg.exec("INSERT INTO youtube_live_refresh_budget VALUES (true,(now() AT TIME ZONE 'America/Los_Angeles')::date,300,now())");
  await pg.exec(expandedMigration);
  await pg.exec(expandedMigration);
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 300 }]);
  expect(await admitYoutubeLiveRefresh(db, 4)).toBe(true);
  await pg.exec('UPDATE youtube_live_refresh_budget SET units_reserved=4999');
  expect(await admitYoutubeLiveRefresh(db, 1)).toBe(true);
  resetYoutubeLiveRefreshBudget();
  expect(await admitYoutubeLiveRefresh(db, 4)).toBe(false);
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 5000 }]);
});

it('covers 140 unique collaborators discovered once and rechecked twelve times', async () => {
  quota.mockResolvedValue({ mode: 'live-only', pct: 0.94 });
  for (let channel = 0; channel < 140; channel++) {
    expect(await admitYoutubeLiveRefresh(db, 4)).toBe(true);
    for (let check = 0; check < 12; check++) {
      expect(await admitYoutubeLiveRefresh(db, 1)).toBe(true);
    }
  }
  expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows).toEqual([{ units_reserved: 2240 }]);
});
