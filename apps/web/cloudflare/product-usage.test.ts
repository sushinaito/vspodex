// @vitest-environment node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectProductUsage, readBrowserUsage, recordBrowserUsage } from './product-usage';
import type { D1Database } from '@cloudflare/workers-types';

// Execute the actual statements and triggers in SQLite, including transaction
// rollback. Hosted workerd acceptance separately verifies Cloudflare bindings.
interface SQLiteDb {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: (string | number | null)[]): Record<string, unknown>[] };
  close(): void;
}
// Node24 supplies SQLite; createRequire avoids Vite5's older builtin module list.
const DatabaseSync: new (path: string) => SQLiteDb = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
let sqlite: SQLiteDb;
let db: D1Database;
let calls: number;
const visitor = '11111111-1111-4111-8111-111111111111';
const day = '2026-09-27';
const flags = { exposed: 0, attempted: 0, succeeded: 2, failed: 0, engaged: false };
const body = () => ({ day, visitor, account: null, flags, limited: false });
const env = () => ({ PRODUCT_USAGE_DB: db, PRODUCT_USAGE_ENABLED: '1', PRODUCT_USAGE_SCOPE: 'preview',
  PRODUCT_USAGE_RATE_LIMITER: { limit: async () => ({ success: true }) } });
const request = (value: unknown = body(), headers: Record<string, string> = {}) => new Request(
  'https://staging.vspodex.app/api/product-usage', {
    method: 'POST', headers: { origin: 'https://staging.vspodex.app', ...headers },
    body: JSON.stringify(value),
  },
);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-27T01:00:00Z'));
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('./migrations/product-usage/0001.sql', import.meta.url), 'utf8'));
  calls = 0;
  // A minimal D1 API boundary; SQL is never replaced by mocked result rows.
  function prepare(sql: string) {
    let params: (string | number | null)[] = [];
    const execute = () => {
      calls++;
      const stmt = sqlite.prepare(sql);
      const results = stmt.all(...params);
      return { success: true, results, meta: {} };
    };
    return {
      bind(...values: typeof params) { params = values; return this; },
      all: async () => execute(), run: async () => execute(),
      first: async () => execute().results[0] ?? null,
      execute,
    };
  }
  db = {
    prepare: vi.fn().mockImplementation(prepare),
    batch: vi.fn().mockImplementation(async (statements: ReturnType<typeof prepare>[]) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    }),
    exec: vi.fn(), dump: vi.fn(), withSession: vi.fn(),
  };
});
afterEach(() => { sqlite.close(); vi.useRealTimers(); });

it('deduplicates browser-days, merges phases and marks rollout/limited days partial', async () => {
  expect(await recordBrowserUsage(db, 'preview', body())).toBe(true);
  expect(await recordBrowserUsage(db, 'preview', { ...body(), flags: { ...flags, failed: 4 }, limited: true })).toBe(true);
  const snapshot = await readBrowserUsage(db, 'preview', day);
  expect(snapshot.identityMode).toBe('browser');
  expect(snapshot.trackingSince).toBe(day);
  expect(snapshot.days).toHaveLength(1);
  expect(snapshot.days[0]).toMatchObject({ browsers: 1, accounts: null, batches: 2, partial: true });
  expect(snapshot.days[0]!.features[1]).toEqual({ exposed: 1, attempted: 1, succeeded: 1, failed: 0 });
  expect(snapshot.days[0]!.features[2]).toEqual({ exposed: 1, attempted: 1, succeeded: 0, failed: 1 });
});
it('enforces the exact batch cap even for duplicate deliveries', async () => {
  for (let i = 0; i < 75; i++) expect(await recordBrowserUsage(db, 'preview', body())).toBe(true);
  expect(await recordBrowserUsage(db, 'preview', body())).toBe(false);
  const snapshot = await readBrowserUsage(db, 'preview', day);
  expect(snapshot.days[0]).toMatchObject({ batches: 75, browsers: 1, partial: true });
});
it('enforces identity admission without changing an already counted browser', async () => {
  for (let i = 0; i < 50; i++) await recordBrowserUsage(db, 'preview', { ...body(), visitor: crypto.randomUUID() });
  expect(await recordBrowserUsage(db, 'preview', body())).toBe(false);
  const snapshot = await readBrowserUsage(db, 'preview', day);
  expect(snapshot.days[0]).toMatchObject({ batches: 50, browsers: 50, partial: true });
});
it('isolates scope, keeps 31 dates and never manufactures missing days', async () => {
  for (let i = 0; i < 33; i++) {
    const date = new Date(Date.parse('2026-08-26T01:00:00Z') + i * 86400000);
    vi.setSystemTime(date);
    await recordBrowserUsage(db, 'preview', { ...body(), day: date.toISOString().slice(0, 10) });
  }
  const snapshot = await readBrowserUsage(db, 'preview', day);
  expect(snapshot.days).toHaveLength(31);
  expect(snapshot.days[0]!.date).toBe('2026-08-28');
  expect(snapshot.days.at(-1)!.date).toBe(day);
  expect((await readBrowserUsage(db, 'production', day)).days).toEqual([]);
});
it('returns a bounded aggregate without exposing browser identifiers', async () => {
  await recordBrowserUsage(db, 'preview', body());
  const snapshot = await readBrowserUsage(db, 'preview', day);
  expect(JSON.stringify(snapshot)).not.toContain(visitor);
  expect(JSON.stringify(snapshot).length).toBeLessThan(32000);
  expect(snapshot.periods).toEqual({ 7: [], 30: [] });
});
it('accepts a valid lightweight request without authentication', async () => {
  expect((await collectProductUsage(request(), env())).status).toBe(204);
  expect(calls).toBeGreaterThan(0);
});
it('stops throttled requests before D1 and fails closed if the limiter fails', async () => {
  const limited = { ...env(), PRODUCT_USAGE_RATE_LIMITER: { limit: async () => ({ success: false }) } };
  expect((await collectProductUsage(request(), limited)).status).toBe(429);
  const unavailable = { ...env(), PRODUCT_USAGE_RATE_LIMITER: { limit: async () => { throw new Error('offline'); } } };
  expect((await collectProductUsage(request(), unavailable)).status).toBe(503);
  expect(calls).toBe(0);
});
it.each([
  [{ ...body(), account: visitor }, {}],
  [{ ...body(), extra: 'never retain arbitrary fields' }, {}],
  [{ ...body(), day: '2026-09-26' }, {}],
  [{ ...body(), flags: { ...flags, exposed: 128 } }, {}],
  [body(), { origin: 'https://attacker.invalid' }],
  [body(), { dnt: '1' }],
  [body(), { 'sec-gpc': '1' }],
])('rejects invalid/private input before storage', async (value, headers) => {
  expect((await collectProductUsage(request(value, headers), env())).status).toBeGreaterThanOrEqual(400);
  expect(calls).toBe(0);
});
it('rejects oversize streaming bodies and disabled configuration before storage', async () => {
  expect((await collectProductUsage(request('x'.repeat(2048)), env())).status).toBe(413);
  expect((await collectProductUsage(request(), { ...env(), PRODUCT_USAGE_ENABLED: '0' })).status).toBe(403);
  expect(calls).toBe(0);
});
