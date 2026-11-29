import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SqlExecutor } from '@tsukimi/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attachReverseNamedOrphans } from './group-events';

const pg = new PGlite();
const dialect = new PgDialect();
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const event = id(100);
const host = id(10);
const upcoming = id(2);
const execute: SqlExecutor['execute'] = async (query) => {
  const compiled = dialect.sqlToQuery(query);
  return (await pg.query(compiled.sql, compiled.params)).rows;
};
const db: SqlExecutor = { execute };

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, status text,
      is_hidden boolean DEFAULT false, actual_start_at timestamptz,
      scheduled_start_at timestamptz, actual_end_at timestamptz,
      created_at timestamptz DEFAULT now());
    CREATE TABLE stream_event (id uuid PRIMARY KEY, starts_at timestamptz,
      ends_at timestamptz, updated_at timestamptz DEFAULT now());
    CREATE TABLE stream_event_stream (stream_id uuid PRIMARY KEY, event_id uuid,
      added_reason text);
    CREATE TABLE stream_collaborator (stream_id uuid, matched_channel_id uuid,
      review_status text);
  `);
}, 30000);
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec('TRUNCATE stream, stream_event, stream_event_stream, stream_collaborator');
  await pg.query('INSERT INTO stream_event(id) VALUES ($1)', [event]);
  // Lisa's current VALORANT POV plus three teammates. All three name Lisa
  // and each other, so all are trusted reverse namers.
  for (let n = 1; n <= 5; n++) {
    const channel = n <= 2 ? host : id(n + 10);
    await pg.query(`INSERT INTO stream(id,channel_id,status,scheduled_start_at,actual_start_at)
      VALUES ($1,$2,$3,$4,$5)`, [id(n), channel, n === 2 ? 'scheduled' : 'live',
      n === 2 ? '2026-09-17T10:00:00Z' : '2026-09-17T07:00:00Z',
      n === 2 ? null : '2026-09-17T07:08:00Z']);
    if (n !== 2) await pg.query('INSERT INTO stream_event_stream VALUES ($1,$2,$3)',
      [id(n), event, 'collab_overlap:4_shared']);
    if (n >= 3) for (const partner of [host, id(13), id(14), id(15)]) {
      if (partner !== channel) await pg.query('INSERT INTO stream_collaborator VALUES ($1,$2,$3)',
        [id(n), partner, 'approved']);
    }
  }
});

async function targetMembership() {
  return (await pg.query('SELECT * FROM stream_event_stream WHERE stream_id=$1', [upcoming])).rows;
}

describe('reverse-name broadcast isolation', () => {
  it('does not pull the next scheduled broadcast into the current team, even on repeated sweeps', async () => {
    for (let tick = 0; tick < 3; tick++) expect(await attachReverseNamedOrphans(db)).toBe(0);
    expect(await targetMembership()).toEqual([]);
  });

  it('still attaches a real unnamed POV when that channel has no broadcast in the event', async () => {
    await pg.query('DELETE FROM stream_event_stream WHERE stream_id=$1', [id(1)]);
    await pg.query('DELETE FROM stream WHERE id=$1', [id(1)]);
    expect(await attachReverseNamedOrphans(db)).toBe(1);
    expect(await targetMembership()).toEqual([{ stream_id: upcoming, event_id: event,
      added_reason: 'reverse_named:3_trusted' }]);
    expect(await attachReverseNamedOrphans(db)).toBe(0);
  });

  it('rechecks membership if the current POV joins between candidate selection and insert', async () => {
    await pg.query('DELETE FROM stream_event_stream WHERE stream_id=$1', [id(1)]);
    // Keep the current POV out of the orphan candidates for this timing test.
    await pg.query("UPDATE stream SET status='ended' WHERE id=$1", [id(1)]);
    let selected = false;
    const racingDb: SqlExecutor = { execute: async (query) => {
      const result = await execute(query);
      if (!selected) {
        selected = true;
        await pg.query('INSERT INTO stream_event_stream VALUES ($1,$2,$3)',
          [id(1), event, 'manual:grok-review']);
      }
      return result;
    } };
    expect(await attachReverseNamedOrphans(racingDb)).toBe(0);
    expect(await targetMembership()).toEqual([]);
  });

  it('does not remove an explicitly grouped restart or multi-part broadcast', async () => {
    await pg.query('INSERT INTO stream_event_stream VALUES ($1,$2,$3)',
      [upcoming, event, 'hashtag:explicit-event']);
    expect(await attachReverseNamedOrphans(db)).toBe(0);
    expect(await targetMembership()).toEqual([{ stream_id: upcoming, event_id: event,
      added_reason: 'hashtag:explicit-event' }]);
  });

  it('preserves the overlap check for a lone scheduled POV outside the broadcast window', async () => {
    await pg.query('DELETE FROM stream_event_stream WHERE stream_id=$1', [id(1)]);
    await pg.query('DELETE FROM stream WHERE id=$1', [id(1)]);
    await pg.query("UPDATE stream SET scheduled_start_at='2026-09-18T10:00:00Z' WHERE id=$1", [upcoming]);
    expect(await attachReverseNamedOrphans(db)).toBe(0);
    expect(await targetMembership()).toEqual([]);
  });
});
