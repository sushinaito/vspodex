import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

const db = new PGlite();
const migration = readFileSync(new URL('../migrations/0059_subtitle_runner_access.sql', import.meta.url), 'utf8');
const cues = JSON.stringify([{ s: 0, e: 1000, ja: '元', zh: '字幕' }]);
const video = 'abcdefghijk';
async function asRole<T>(role: string, work: () => Promise<T>): Promise<T> {
  // Role names are constants in this fixture, never caller input.
  await db.exec(`SET ROLE ${role}`);
  try { return await work(); } finally { await db.exec('RESET ROLE'); }
}
async function publish(payload = cues, source = 'ja', model = 'codex/qwen3-asr', id = video) {
  return asRole('subtitle_runner', () => db.query('SELECT subtitle_runner_api.publish_track($1,$2,$3,$4::jsonb)', [id, source, model, payload]));
}
interface TrackRow {
  revision: string;
  cues: unknown;
  model: string;
  source_lang: string;
  [column: string]: unknown;
}
async function snapshot() {
  return {
    current: (await db.query<TrackRow>('SELECT * FROM subtitle_track ORDER BY platform_video_id')).rows,
    history: (await db.query<TrackRow>('SELECT * FROM subtitle_track_revision ORDER BY revision')).rows,
  };
}
beforeAll(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    -- Production stores stream.platform as an enum; the subtitle tables use text.
    CREATE TYPE platform AS ENUM ('youtube', 'twitch');
    CREATE TABLE stream (id uuid PRIMARY KEY, platform platform, platform_video_id text, channel_id uuid,
      title text, status text, is_hidden boolean, is_members_only boolean,
      actual_start_at timestamptz, actual_end_at timestamptz, description text);
    CREATE UNIQUE INDEX stream_platform_video_idx ON stream(platform, platform_video_id);
    CREATE TABLE channel (id uuid, display_name text, is_active boolean, country text, description text);
    CREATE TABLE stream_classification (stream_id uuid, stream_type text, game_canonical text, raw_json jsonb);
    CREATE TABLE user_profile (id uuid PRIMARY KEY, email text);
    CREATE TABLE private_grok_webhook (secret text);
  `);
  for (const file of ['0043_subtitle_track.sql', '0050_subtitle_job_status.sql', '0054_subtitle_cue_feedback.sql']) {
    await db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  await db.exec(migration);
}, 30000);
beforeEach(async () => {
  await db.exec('RESET ROLE');
  await db.exec(migration);
  await db.exec(`TRUNCATE stream, stream_classification, subtitle_track, subtitle_track_revision, subtitle_job_status;
    INSERT INTO stream (id,platform,platform_video_id,title,status,is_hidden,is_members_only)
      VALUES (gen_random_uuid(),'youtube','abcdefghijk','Visible','ended',false,false),
             (gen_random_uuid(),'youtube','hiddenvideo','Hidden','ended',true,false),
             (gen_random_uuid(),'youtube','membersvid1','Members','ended',false,true),
             (gen_random_uuid(),'twitch','othervideo1','Other platform','ended',false,false);
    INSERT INTO stream_classification (stream_id,stream_type,game_canonical)
      SELECT id,'other',platform_video_id FROM stream;
  `);
});
afterAll(() => db.close());

test('stages NOLOGIN/NOBYPASSRLS and denies unrelated table, column and write access', async () => {
  expect((await db.query("SELECT rolcanlogin,rolbypassrls,rolsuper FROM pg_roles WHERE rolname='subtitle_runner'")).rows[0])
    .toEqual({ rolcanlogin: false, rolbypassrls: false, rolsuper: false });
  await asRole('subtitle_runner', async () => {
    expect((await db.query('SELECT platform_video_id FROM stream')).rows).toEqual([{ platform_video_id: video }]);
    for (const sql of ['SELECT description FROM stream', 'SELECT raw_json FROM stream_classification',
      'SELECT * FROM user_profile', 'SELECT * FROM private_grok_webhook', 'SELECT * FROM subtitle_cue_feedback',
      'SELECT cues FROM subtitle_track', 'SELECT * FROM subtitle_track_revision',
      "UPDATE stream SET title='changed'", 'DELETE FROM subtitle_track', 'TRUNCATE subtitle_job_status']) {
      await expect(db.exec(sql)).rejects.toThrow(/permission denied/);
    }
  });
});

test.each(['is_hidden', 'is_members_only'])('metadata follows %s changes without deleting stored records', async (flag) => {
  await db.exec(`INSERT INTO subtitle_track (platform,platform_video_id,target_lang,source_lang,model,cues)
    SELECT platform,platform_video_id,'zh-Hant','ja','codex','[]'::jsonb FROM stream;`);
  const read = () => asRole('subtitle_runner', async () => ({
    tracks: (await db.query('SELECT platform_video_id FROM subtitle_track')).rows,
    classifications: (await db.query('SELECT game_canonical FROM stream_classification')).rows,
  }));
  expect(await read()).toEqual({ tracks: [{ platform_video_id: video }], classifications: [{ game_canonical: video }] });
  await db.exec(`UPDATE stream SET ${flag}=true WHERE platform_video_id='${video}'`);
  expect(await read()).toEqual({ tracks: [], classifications: [] });
  await expect(publish()).rejects.toThrow(/unavailable/);
  expect((await db.query('SELECT count(*)::int AS n FROM subtitle_track')).rows).toEqual([{ n: 4 }]);
  await db.exec(`UPDATE stream SET ${flag}=false WHERE platform_video_id='${video}'`);
  expect((await read()).tracks).toEqual([{ platform_video_id: video }]);
});

test('progress upsert and cleanup work while other platforms and invalid progress fail', async () => {
  await db.exec("INSERT INTO subtitle_job_status VALUES ('twitch','untouched','queued',NULL,now())");
  await asRole('subtitle_runner', async () => {
    await db.exec(`INSERT INTO subtitle_job_status VALUES ('youtube','abcdefghijk','queued',NULL,now());
      INSERT INTO subtitle_job_status VALUES ('youtube','abcdefghijk','asr',40,now())
      ON CONFLICT(platform,platform_video_id) DO UPDATE SET stage=excluded.stage,pct=excluded.pct,updated_at=now();`);
    expect((await db.query('SELECT stage,pct FROM subtitle_job_status')).rows).toEqual([{ stage: 'asr', pct: 40 }]);
    for (const sql of ["UPDATE subtitle_job_status SET pct=101", "UPDATE subtitle_job_status SET stage='invalid'",
      "INSERT INTO subtitle_job_status VALUES ('twitch','abcdefghijk','queued',NULL,now())"]) {
      await expect(db.exec(sql)).rejects.toThrow(/row-level security/);
    }
    await db.exec('DELETE FROM subtitle_job_status');
  });
  expect((await db.query('SELECT platform FROM subtitle_job_status')).rows).toEqual([{ platform: 'twitch' }]);
});

test('identical reruns preserve the entire current record and allocate no history', async () => {
  await publish();
  const before = await snapshot();
  await publish();
  expect(await snapshot()).toEqual(before);
  expect(before.history).toHaveLength(0);
});

test.each(['cues', 'source', 'model'])('a changed %s archives the previous revision atomically', async (field) => {
  await publish();
  const before = (await snapshot()).current[0]!;
  await publish(field === 'cues' ? cues.replace('字幕', '修改') : cues, field === 'source' ? 'en' : 'ja', field === 'model' ? 'codex' : 'codex/qwen3-asr');
  const after = await snapshot();
  expect(after.current[0]!.revision).not.toEqual(before.revision);
  expect(after.history).toHaveLength(1);
  expect(after.history[0]).toMatchObject({ revision: before.revision, cues: before.cues, model: before.model, source_lang: before.source_lang });
});

test('retains eight-day revisions and prunes ten-day revisions, including on identical reruns', async () => {
  await publish();
  await publish(cues.replace('字幕', '修改'));
  await db.exec("UPDATE subtitle_track_revision SET superseded_at=now()-interval '8 days'");
  await publish(cues.replace('字幕', '修改'));
  expect((await snapshot()).history).toHaveLength(1);
  await db.exec("UPDATE subtitle_track_revision SET superseded_at=now()-interval '10 days'");
  await publish(cues.replace('字幕', '修改'));
  expect((await snapshot()).history).toHaveLength(0);
});

test('public API roles cannot execute the publisher', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await asRole(role, () => expect(db.query('SELECT subtitle_runner_api.publish_track($1,$2,$3,$4::jsonb)', [video, 'ja', 'codex', cues])).rejects.toThrow(/permission denied/));
  }
});

test('invalid, over-count and oversized payloads leave current and archived records unchanged', async () => {
  await publish();
  const before = await snapshot();
  for (const payload of ['null', '{}', '[]', JSON.stringify(Array(50001).fill(0)), JSON.stringify(['x'.repeat(8388608)])]) {
    await expect(publish(payload)).rejects.toThrow(/subtitle/);
    expect(await snapshot()).toEqual(before);
  }
  await expect(publish(cues, 'ja', 'codex', 'hiddenvideo')).rejects.toThrow(/unavailable/);
});

test('the storage ceiling rolls back a changed publish and preserves existing history', async () => {
  await publish();
  await publish(cues.replace('字幕', '修改'));
  const before = await snapshot();
  const lowered = migration.replace('> 460000000', '> 1');
  expect(lowered).not.toEqual(migration);
  await db.exec(lowered);
  try {
    await expect(publish(cues.replace('字幕', 'blocked'))).rejects.toThrow(/database-size guard/);
    expect(await snapshot()).toEqual(before);
  } finally { await db.exec(migration); }
});

test('role memberships cannot enable SET ROLE escalation; reapplication strips stray grants', async () => {
  expect((await db.query("SELECT rolname FROM pg_roles WHERE rolname<>'subtitle_runner' AND pg_has_role('subtitle_runner',oid,'MEMBER')")).rows).toEqual([]);
  await db.exec('GRANT SELECT ON user_profile TO subtitle_runner; GRANT SELECT(description) ON stream TO subtitle_runner');
  await db.exec(migration);
  await asRole('subtitle_runner', async () => {
    await expect(db.exec('SELECT description FROM stream')).rejects.toThrow(/permission denied/);
    await expect(db.exec('SELECT * FROM user_profile')).rejects.toThrow(/permission denied/);
  });
});
