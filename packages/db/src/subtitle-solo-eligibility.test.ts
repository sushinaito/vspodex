import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('solo gate excludes pending, approved and unresolved guests but permits self and rejected credits', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE subtitle_runner;
      CREATE SCHEMA subtitle_runner_api; GRANT USAGE ON SCHEMA subtitle_runner_api TO subtitle_runner;
      CREATE TABLE stream(id int, platform text, platform_video_id text, channel_id int, is_hidden boolean DEFAULT false, is_members_only boolean DEFAULT false);
      CREATE TABLE stream_collaborator(stream_id int, matched_channel_id int, external_streamer_id int, review_status text);
      CREATE TABLE external_streamer(id int, review_status text);
      INSERT INTO stream(id,platform,platform_video_id,channel_id) VALUES (1,'youtube','test-video',10);
      INSERT INTO external_streamer VALUES (20,'approved'),(21,'rejected');`);
    await db.exec(readFileSync(new URL('../migrations/0070_subtitle_solo_eligibility.sql', import.meta.url), 'utf8'));
    async function solo() {
      await db.exec('SET ROLE subtitle_runner');
      try { return (await db.query<{solo: boolean}>("SELECT subtitle_runner_api.is_solo_stream('test-video') AS solo")).rows[0]?.solo; }
      finally { await db.exec('RESET ROLE'); }
    }
    expect(await solo()).toBe(true);
    for (const [matched, external, status, expected] of [
      [11, null, 'approved', false], [11, null, 'pending', false],
      [null, null, 'pending', false], [null, 20, 'approved', false],
      [11, null, 'rejected', true], [10, null, 'approved', true],
      [null, 21, 'approved', true],
    ] as const) {
      await db.exec('DELETE FROM stream_collaborator');
      await db.query('INSERT INTO stream_collaborator VALUES (1,$1,$2,$3)', [matched, external, status]);
      expect(await solo()).toBe(expected);
    }
    await db.exec('UPDATE stream SET is_hidden=true');
    expect(await solo()).toBe(false);
    await db.exec('UPDATE stream SET is_hidden=false,is_members_only=true');
    expect(await solo()).toBe(false);
    const {rows} = await db.query<{allowed: boolean}>("SELECT has_function_privilege('anon','subtitle_runner_api.is_solo_stream(text)','EXECUTE') AS allowed");
    expect(rows[0]?.allowed).toBe(false);
  } finally { await db.close(); }
}, 30000);
