import { describe, it, expect } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  buildStreamCursorClause,
  nextStreamCursor,
  type StreamCursor,
} from './detect-events';

/**
 * Regression for the hashtag-backfill pagination skip: the scan used to page on
 * `s.created_at < cursor` alone. stream.created_at defaults to now() (transaction
 * start time) and ingest upserts a whole poll snapshot in ONE multi-VALUES
 * statement, so dozens of rows routinely share a byte-identical created_at. When
 * a 100-row batch ended in the middle of such a group, the strict `<` dropped the
 * remainder of that group for the rest of the run — silently, with no operator
 * signal. The cursor is now the compound (created_at, id).
 */
const dialect = new PgDialect();
const render = (cursor: StreamCursor | null) => dialect.sqlToQuery(buildStreamCursorClause(cursor));

describe('buildStreamCursorClause', () => {
  it('emits no predicate for the first batch', () => {
    expect(render(null).sql).toBe('');
  });

  it('compares (created_at, id) as a row value, not created_at alone', () => {
    const { sql } = render({ createdAt: '2026-05-29 00:00:00.123456+00', id: 'stream-1' });

    // Row-value comparison is what makes the tie-break work; a plain
    // `created_at < x AND id < y` would be wrong (it drops rows with a smaller
    // created_at but a larger id).
    expect(sql).toContain('(s.created_at, s.id) <');
    expect(sql).toContain('::timestamptz');
    expect(sql).toContain('::uuid');
  });

  it('binds both cursor halves as strings — raw execute cannot bind a Date', () => {
    // The prod failure mode this guards: a JS Date interpolated as a bind param
    // into `db.execute(sql`...`)` throws postgres-js ERR_INVALID_ARG_TYPE at
    // runtime (the query builder binds Dates fine; raw execute does not).
    const { params } = render({ createdAt: '2026-05-29 00:00:00.123456+00', id: 'stream-1' });

    expect(params).toEqual(['2026-05-29 00:00:00.123456+00', 'stream-1']);
    for (const p of params) expect(typeof p).toBe('string');
  });
});

describe('nextStreamCursor', () => {
  it('carries the last row through verbatim', () => {
    expect(
      nextStreamCursor([
        { id: 'a', createdAt: '2026-05-29 00:00:02+00' },
        { id: 'b', createdAt: '2026-05-29 00:00:01+00' },
      ]),
    ).toEqual({ id: 'b', createdAt: '2026-05-29 00:00:01+00' });
  });

  it('preserves sub-millisecond precision instead of truncating through Date', () => {
    // timestamptz is microsecond-precision; JS Date is millisecond. Round-tripping
    // the cursor through `new Date(...).toISOString()` would round .123456 down to
    // .123, re-opening the same skip window for rows inside that sub-ms range.
    const cursor = nextStreamCursor([{ id: 'a', createdAt: '2026-05-29 00:00:00.123456+00' }]);

    expect(cursor?.createdAt).toBe('2026-05-29 00:00:00.123456+00');
  });

  it('returns null for an empty batch', () => {
    expect(nextStreamCursor([])).toBeNull();
  });
});
