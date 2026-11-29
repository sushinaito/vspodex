import { createRequire } from 'node:module';
const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { linkReverseMentions, resetReverseMentionDigest } from '../../../worker/src/lib/link-reverse-mentions';
import { collaboratorRevisionSql } from './revision';
import type { WorkerDb } from '../../../worker/src/lib/db';
const pg = new PGlite();
const orm = drizzle(pg);
const dialect = new PgDialect();
let transferred = 0;
const worker = new Proxy(orm, { get(target, property) {
  if (property === 'execute') return async (statement: SQL) => {
    const q = dialect.sqlToQuery(statement);
    const result = await pg.query(q.sql, q.params);
    transferred += Buffer.byteLength(JSON.stringify(result.rows));
    return result.rows;
  };
  const value = Reflect.get(target, property);
  return typeof value === 'function' ? value.bind(target) : value;
} }) as unknown as WorkerDb;
const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const sa = '00000000-0000-4000-8000-000000000011';
const sb = '00000000-0000-4000-8000-000000000012';
const ex = '00000000-0000-4000-8000-000000000021';
beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE channel(id uuid PRIMARY KEY, slug text, display_name text, aliases text[], is_active boolean DEFAULT true, review_status text DEFAULT 'approved');
    CREATE TABLE channel_platform_link(channel_id uuid,platform text,platform_channel_id text,platform_handle text);
    CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,title text DEFAULT '',description text,status text DEFAULT 'live',is_hidden boolean DEFAULT false, actual_start_at timestamptz DEFAULT now(),scheduled_start_at timestamptz,created_at timestamptz DEFAULT now(), concurrent_viewers integer);
    CREATE TABLE external_streamer(id uuid PRIMARY KEY,review_status text,platform text,platform_handle text,platform_channel_id text,secondary_platform text,secondary_handle text,secondary_channel_id text);
    CREATE TABLE external_stream(id uuid PRIMARY KEY,external_streamer_id uuid,status text,platform_video_id text,actual_start_at timestamptz,scheduled_start_at timestamptz,expires_at timestamptz,created_at timestamptz DEFAULT now());
    CREATE TABLE stream_collaborator(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,raw_name text,matched_channel_id uuid,external_streamer_id uuid,match_score real,confidence real,review_status text,source text,created_at timestamptz DEFAULT now(), UNIQUE(stream_id,raw_name));
    CREATE TABLE stream_classification(stream_id uuid,stream_type text,game_canonical text);
    CREATE TABLE stream_event(id uuid PRIMARY KEY,ends_at timestamptz);
    CREATE TABLE stream_event_stream(event_id uuid,stream_id uuid PRIMARY KEY,added_reason text);
    INSERT INTO channel VALUES ('${a}','ginjo-saine','Saine',ARRAY['saine']),('${b}','yumeno-akari','Akari',ARRAY['akarindao']);
    INSERT INTO channel_platform_link VALUES ('${b}','twitch',null,'akarindao');
    INSERT INTO external_streamer VALUES ('${ex}','approved','twitch','kamito_jp',null,null,null,null);
    INSERT INTO stream(id,channel_id,title,description) VALUES
      ('${sa}','${a}','Collaboration','https://twitch.tv/akarindao https://twitch.tv/kamito_jp ' || repeat('x',10000)),
      ('${sb}','${b}','Stream','');
  `);
});
afterAll(async () => { await pg.close(); });
it('links both roster directions and the known guest before any classification, then transfers only changed text', async () => {
  resetReverseMentionDigest();
  const result = await linkReverseMentions(worker);
  expect(result.linked).toBe(3);
  expect((await pg.query('select * from stream_classification')).rows).toHaveLength(0);
  expect((await pg.query('select * from stream_collaborator')).rows).toHaveLength(3);
  const firstBytes = transferred;
  transferred = 0;
  await pg.exec(`update stream set title='Changed stream title' where id='${sb}'`);
  await linkReverseMentions(worker);
  expect(transferred).toBeLessThan(firstBytes / 2);
  expect((await pg.query('select * from stream_collaborator')).rows).toHaveLength(3);
});
async function revision() {
  const q = dialect.sqlToQuery(sql`select ${collaboratorRevisionSql(sql`${sa}::uuid`)} as revision`);
  return (await pg.query(q.sql, q.params)).rows[0]!.revision;
}
it('changes the watch revision for link/status/review changes, never for viewer counts', async () => {
  const initial = await revision();
  await pg.exec(`update stream set concurrent_viewers=1234 where id='${sb}'`);
  expect(await revision()).toBe(initial);
  await pg.exec(`update stream set status='ended' where id='${sb}'`);
  const ended = await revision();
  expect(ended).not.toBe(initial);
  await pg.exec(`update stream_collaborator set review_status='rejected' where stream_id='${sa}' and matched_channel_id='${b}'`);
  expect(await revision()).not.toBe(ended);
});
it('never replaces a rejected identity under another spelling', async () => {
  await pg.exec(`update stream set title='Changed again' where id='${sb}'`);
  await linkReverseMentions(worker);
  const rows = await pg.query(`select review_status from stream_collaborator where stream_id='${sa}' and matched_channel_id='${b}'`);
  expect(rows.rows).toEqual([{review_status:'rejected'}]);
});

it('bounds changing-description traffic despite the faster dispatch interval', async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  resetReverseMentionDigest();
  transferred = 0;
  let deferred = 0;
  try {
    for (let i = 0; i < 12; i++) {
      await pg.query(`update stream set title=$1, description=repeat('z', 50000) where id=$2`, [String(i), sa]);
      if ((await linkReverseMentions(worker)).skipped) deferred++;
      now += 5000;
    }
    expect(deferred).toBeGreaterThan(0);
    // Three 96KiB startup reservations plus one minute's refill and compact probes.
    expect(transferred).toBeLessThan(3 * 96 * 1024 + 96 * 1024 / 3 + 4096);
  } finally { clock.mockRestore(); }
});

it('refreshes cached tokens for newly admitted channels and after expiry without stream changes', async () => {
  const c = '00000000-0000-4000-8000-000000000003';
  const sc = '00000000-0000-4000-8000-000000000013';
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    await pg.exec(`DELETE FROM stream_collaborator;
      UPDATE stream SET status='live',title='Solo stream',description='' WHERE id IN ('${sa}','${sb}');
      INSERT INTO channel VALUES ('${c}','new-host','New host',ARRAY['newhost'],true,'pending');
      INSERT INTO stream(id,channel_id,title,description) VALUES ('${sc}','${c}','With saine','');`);
    resetReverseMentionDigest();
    await linkReverseMentions(worker);
    now += 30_000;
    await pg.exec(`UPDATE channel SET review_status='approved' WHERE id='${c}'`);
    expect((await linkReverseMentions(worker)).linked).toBe(2);
    await pg.exec(`DELETE FROM stream WHERE id='${sc}'; DELETE FROM channel WHERE id='${c}';
      DELETE FROM stream_collaborator; UPDATE stream SET description='with freshalias' WHERE id='${sa}';`);
    await linkReverseMentions(worker);
    await pg.exec(`UPDATE channel SET aliases=ARRAY['freshalias'] WHERE id='${b}'`);
    now += 301_000;
    expect((await linkReverseMentions(worker)).linked).toBe(2);
  } finally { clock.mockRestore(); }
});

it('does not retract valid links when the supporting broadcast is outside the candidate cap', async () => {
  resetReverseMentionDigest();
  await pg.exec(`DELETE FROM stream_collaborator;
    UPDATE stream SET status='live',title='Solo stream',description='',scheduled_start_at=null;
    INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,review_status,source)
      VALUES('${sa}','Akari','${b}','approved','reverse_mention');
    INSERT INTO stream(id,channel_id,title,description)
      SELECT ('00000000-0000-4000-8001-'||lpad(i::text,12,'0'))::uuid,'${a}','Solo stream',''
      FROM generate_series(1,248) i;
    INSERT INTO stream(id,channel_id,title,description)
      VALUES('ffffffff-ffff-4fff-8fff-ffffffffffff','${b}','with saine','');`);
  const result = await linkReverseMentions(worker);
  expect(result.unlinked).toBe(0);
  expect((await pg.query(`SELECT id FROM stream_collaborator WHERE stream_id='${sa}' AND matched_channel_id='${b}'`)).rows).toHaveLength(1);
});
