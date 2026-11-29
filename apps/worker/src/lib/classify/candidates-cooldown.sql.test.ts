import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { pickCandidates } from './candidates';
import { createClassifyAttemptCache } from '../classify-block-cache';

const { PGlite } = createRequire(
  new URL('../../../../../packages/db/package.json', import.meta.url),
)('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
let queries = 0;
const db = {
  execute: async (sql: SQL) => {
    queries += 1;
    const q = dialect.sqlToQuery(sql);
    return (await pg.query(q.sql, q.params)).rows;
  },
} as never;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE channel (id uuid PRIMARY KEY, display_name text, slug text);
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, title text, description text,
      game_name_raw text, scheduled_start_at timestamptz, actual_start_at timestamptz,
      actual_end_at timestamptz, status text, created_at timestamptz, thumbnail_url text, is_hidden boolean);
    CREATE TABLE stream_classification (stream_id uuid, classified_at timestamptz);
    CREATE TABLE stream_classify_block (stream_id uuid, model text, expires_at timestamptz);
  `);
  await pg.query('INSERT INTO channel VALUES ($1, $2, $2)', [id(100), 'host']);
  for (let n = 1; n <= 10; n++)
    await pg.query(
      `INSERT INTO stream
    (id, channel_id, title, description, status, created_at, is_hidden)
    VALUES ($1, $2, 'stream', repeat('x', 1000), 'live', now() - ($3::text || ' minutes')::interval, false)`,
      [id(n), id(100), n],
    );
});
afterAll(async () => {
  await pg.close();
});

describe('real candidate SQL with transient cooldowns', () => {
  it('returns healthy rows behind the five cooling-down leaders in one bounded read', async () => {
    const cache = createClassifyAttemptCache({ cooldownMs: 1000 });
    for (let n = 1; n <= 5; n++) cache.markAttempted(id(n), 1000);
    queries = 0;
    const rows = await pickCandidates(db, 5, 'test', true, cache.coolingDownIds(1999));
    expect(rows.map((r) => r.id)).toEqual([6, 7, 8, 9, 10].map(id));
    expect(queries).toBe(1);
    const recovered = await pickCandidates(db, 5, 'test', true, cache.coolingDownIds(2000));
    expect(recovered.map((r) => r.id)).toEqual([1, 2, 3, 4, 5].map(id));
  });
  it('handles an empty or duplicate exclusion list without extra reads', async () => {
    expect(await pickCandidates(db, 5, 'test', false, [])).toHaveLength(5);
    const excluded = Array.from({ length: 10 }, (_, n) => id(n + 1));
    expect(await pickCandidates(db, 5, 'test', false, [...excluded, ...excluded])).toEqual([]);
  });
});
