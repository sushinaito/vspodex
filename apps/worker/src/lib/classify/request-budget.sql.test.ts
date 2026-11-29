import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { BUDGET_RECHECK_MS, createClassifierAdmission, resetClassifierAdmission } from './request-budget';
import { log } from '../log';

const { PGlite } = createRequire(new URL('../../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
const START = '2026-09-12T12:00:00.000Z';
let clockAt = Date.parse(START);
let queries = 0;
const db = { execute: async (query: SQL) => {
  queries += 1;
  const q = dialect.sqlToQuery(query);
  return (await pg.query(q.sql, q.params)).rows;
} } as never;
beforeAll(async () => {
  // Freeze only the database clock. The actual admission SQL, timezone
  // conversion, conflict predicate and counter updates all run unchanged.
  await pg.exec(`
    CREATE SCHEMA fixture_clock;
    CREATE TABLE fixture_clock.clock (clock_at timestamptz NOT NULL);
    INSERT INTO fixture_clock.clock VALUES ('${START}');
    CREATE FUNCTION fixture_clock.now() RETURNS timestamptz LANGUAGE sql STABLE
      AS 'SELECT clock_at FROM fixture_clock.clock';
    SET search_path TO public, fixture_clock, pg_catalog;
  `);
  await pg.exec('CREATE TABLE llm_request_budget (model text PRIMARY KEY, usage_date date NOT NULL, requests_reserved integer NOT NULL CHECK (requests_reserved >= 0), updated_at timestamptz NOT NULL DEFAULT now())');
});
beforeEach(async () => {
  resetClassifierAdmission();
  queries = 0;
  await setClock(START);
  vi.spyOn(Date, 'now').mockImplementation(() => clockAt);
  vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  await pg.exec('TRUNCATE llm_request_budget');
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await pg.close(); });

async function setClock(iso: string) {
  clockAt = Date.parse(iso);
  await pg.query('UPDATE fixture_clock.clock SET clock_at = $1::timestamptz', [iso]);
}

describe('durable classifier HTTP admission', () => {
  it('admits only the final primary slot across simultaneous callers and does not refund errors', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', (now() AT TIME ZONE 'America/Los_Angeles')::date, 499, now())");
    const a = createClassifierAdmission(db, 'primary', 'fallback');
    const b = createClassifierAdmission(db, 'primary', 'fallback');
    const results = await Promise.all([a('primary'), b('primary')]);
    expect(results.filter((r) => r.admitted)).toHaveLength(1);
    const before = queries;
    expect((await a('primary')).admitted).toBe(false);
    expect(queries).toBe(before);
    // A restart clears only the cache; the SQL reservation remains spent.
    resetClassifierAdmission();
    expect((await b('primary')).admitted).toBe(false);
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows[0].requests_reserved).toBe(500);
  });
  it('keeps fallback allowance separate and caps it at 1500', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', (now() AT TIME ZONE 'America/Los_Angeles')::date, 500, now()), ('fallback', (now() AT TIME ZONE 'America/Los_Angeles')::date, 1499, now())");
    const admit = createClassifierAdmission(db, 'primary', 'fallback');
    expect((await admit('primary')).admitted).toBe(false);
    expect((await admit('fallback')).admitted).toBe(true);
    expect((await admit('fallback')).admitted).toBe(false);
    expect((await admit('unconfigured')).admitted).toBe(false);
    expect((await pg.query('SELECT count(*)::int AS n FROM llm_request_budget')).rows[0].n).toBe(2);
  });
  it('caps a paid Claude model at the primary allowance even in the fallback role', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('claude-haiku-5-5', (now() AT TIME ZONE 'America/Los_Angeles')::date, 499, now())");
    const admit = createClassifierAdmission(db, 'gemini-3.5-flash-lite', 'claude-haiku-5-5');
    expect((await admit('claude-haiku-5-5')).admitted).toBe(true);
    expect((await admit('claude-haiku-5-5')).admitted).toBe(false);
    expect((await pg.query("SELECT requests_reserved FROM llm_request_budget WHERE model = 'claude-haiku-5-5'")).rows[0].requests_reserved).toBe(500);
    // A Gemini fallback keeps its 1500 allowance.
    await pg.exec("INSERT INTO llm_request_budget VALUES ('gemini-3.5-flash-lite', (now() AT TIME ZONE 'America/Los_Angeles')::date, 1499, now())");
    const defaults = createClassifierAdmission(db, 'claude-haiku-5-5', 'gemini-3.5-flash-lite');
    expect((await defaults('gemini-3.5-flash-lite')).admitted).toBe(true);
  });
  it('reuses the same row after the database Pacific day rolls over', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', (now() AT TIME ZONE 'America/Los_Angeles')::date - 1, 500, now())");
    expect((await createClassifierAdmission(db, 'primary')('primary')).admitted).toBe(true);
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows).toEqual([{requests_reserved: 1}]);
  });
  it('fails closed during DB failure and caches the denial for one minute', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('database unavailable'));
    const admit = createClassifierAdmission({ execute } as never, 'primary');
    const result = await admit('primary');
    expect(result).toMatchObject({ admitted: false, reason: 'budget_unavailable' });
    await admit('primary');
    expect(execute).toHaveBeenCalledTimes(1);
    await setClock('2026-09-12T12:00:59.999Z');
    expect((await admit('primary')).admitted).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    await setClock('2026-09-12T12:01:00.000Z');
    expect((await admit('primary')).admitted).toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('notices a verified operator correction after five minutes without clearing the counter or polling while cached', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', '2026-09-12', 500, now())");
    const admit = createClassifierAdmission(db, 'primary');
    const denied = await admit('primary');
    expect(denied).toEqual({ admitted: false, reason: 'daily_budget', retryAt: clockAt + BUDGET_RECHECK_MS });
    expect(log.warn).toHaveBeenCalledWith(
      'classify: local request budget denied; deferring API calls',
      { model: 'primary', reason: 'daily_budget', recheckAt: '2026-09-12T12:05:00.000Z' },
    );
    // An exact-match recovery of the known synthetic hold, not a reset by
    // the admission code. The first real reservation must increment 20→21.
    const corrected = await pg.query(`UPDATE llm_request_budget
      SET requests_reserved = 20, updated_at = now()
      WHERE model = 'primary' AND usage_date = '2026-09-12'
        AND requests_reserved = 500 AND updated_at = $1::timestamptz
      RETURNING model`, [START]);
    expect(corrected.rows).toHaveLength(1);
    await setClock('2026-09-12T12:04:59.999Z');
    expect((await admit('primary')).admitted).toBe(false);
    expect(queries).toBe(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    await setClock('2026-09-12T12:05:00.000Z');
    expect((await admit('primary')).admitted).toBe(true);
    expect(queries).toBe(2);
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows)
      .toEqual([{ requests_reserved: 21 }]);
  });

  it('rechecks a genuinely full counter once per five minutes and still refuses every request', async () => {
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', '2026-09-12', 500, now())");
    const admit = createClassifierAdmission(db, 'primary');
    expect((await admit('primary')).admitted).toBe(false);
    await setClock('2026-09-12T12:04:59.999Z');
    expect((await admit('primary')).admitted).toBe(false);
    expect(queries).toBe(1);
    await setClock('2026-09-12T12:05:00.000Z');
    expect((await admit('primary')).admitted).toBe(false);
    expect(queries).toBe(2);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows)
      .toEqual([{ requests_reserved: 500 }]);
  });

  it('does not reset a full Pacific-day counter at UTC midnight', async () => {
    await setClock('2026-09-13T00:00:00.000Z');
    await pg.exec("INSERT INTO llm_request_budget VALUES ('primary', '2026-09-12', 500, now())");
    expect(await createClassifierAdmission(db, 'primary')('primary'))
      .toMatchObject({ admitted: false, retryAt: Date.parse('2026-09-13T00:05:00.000Z') });
    expect((await pg.query('SELECT usage_date::text, requests_reserved FROM llm_request_budget')).rows)
      .toEqual([{ usage_date: '2026-09-12', requests_reserved: 500 }]);
  });

  it.each([
    ['2026-09-13T06:59:00.000Z', '2026-09-12', '2026-09-13T07:00:00.000Z'],
    ['2026-01-13T07:59:00.000Z', '2026-01-12', '2026-01-13T08:00:00.000Z'],
  ])('ends a denial at Pacific midnight even within five minutes (%s)', async (before, day, reset) => {
    await setClock(before);
    await pg.query("INSERT INTO llm_request_budget VALUES ('primary', $1::date, 500, now())", [day]);
    const admit = createClassifierAdmission(db, 'primary');
    expect(await admit('primary')).toMatchObject({ admitted: false, retryAt: Date.parse(reset) });
    await setClock(reset);
    expect(await admit('primary')).toEqual({ admitted: true });
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows)
      .toEqual([{ requests_reserved: 1 }]);
  });

  it('does not reuse a denial from another database or a different configured cap', async () => {
    const first = { execute: vi.fn().mockResolvedValue([]) } as never;
    const second = { execute: vi.fn().mockResolvedValue([{ reserved: 1 }]) } as never;
    expect((await createClassifierAdmission(first, 'same-model')('same-model')).admitted).toBe(false);
    expect((await createClassifierAdmission(second, 'same-model')('same-model')).admitted).toBe(true);

    await pg.exec("INSERT INTO llm_request_budget VALUES ('same-model', '2026-09-12', 500, now())");
    expect((await createClassifierAdmission(db, 'same-model')('same-model')).admitted).toBe(false);
    expect((await createClassifierAdmission(db, 'other-primary', 'same-model')('same-model')).admitted).toBe(true);
    expect((await pg.query('SELECT requests_reserved FROM llm_request_budget')).rows)
      .toEqual([{ requests_reserved: 501 }]);
  });
});
