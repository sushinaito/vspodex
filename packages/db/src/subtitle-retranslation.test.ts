import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

const db = new PGlite();
const readMigration = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
const normalMigration = readMigration('0059_subtitle_runner_access.sql');
const migration = readMigration('0061_subtitle_retranslation_cas.sql');
const video = 'abcdefghijk';
const source = [{ s: 0, e: 1000, ja: '今日はいい天気です', zh: '今天天氣很好' },
  { s: 1000, e: 2000, ja: '一緒に遊ぼう', zh: '一起玩吧' }];
const output = source.map((cue) => ({ ...cue, zh: `${cue.zh}！` }));
let revision: string;
async function asRole<T>(role: string, work: () => Promise<T>): Promise<T> {
  await db.exec(`SET ROLE ${role}`);
  try { return await work(); } finally { await db.exec('RESET ROLE'); }
}
async function publish(payload: unknown = output, expected = revision, id = video) {
  return asRole('subtitle_runner', async () => (await db.query<{ receipt: Record<string, unknown> }>(
    'SELECT subtitle_runner_api.retranslate_track($1,$2::uuid,$3::jsonb) AS receipt',
    [id, expected, JSON.stringify(payload)])).rows[0]!.receipt);
}
async function snapshot() {
  return { current: (await db.query('SELECT * FROM subtitle_track ORDER BY platform_video_id')).rows,
    history: (await db.query('SELECT * FROM subtitle_track_revision ORDER BY revision')).rows };
}
beforeAll(async () => {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TYPE platform AS ENUM ('youtube','twitch');
    CREATE TABLE channel (id uuid PRIMARY KEY, display_name text, is_active boolean, country text);
    CREATE TABLE stream (id uuid PRIMARY KEY, platform platform, platform_video_id text, channel_id uuid,
      title text, status text, is_hidden boolean, is_members_only boolean, has_archive boolean,
      actual_start_at timestamptz, actual_end_at timestamptz);
    CREATE UNIQUE INDEX stream_platform_video_idx ON stream(platform,platform_video_id);
    CREATE TABLE stream_classification (stream_id uuid,stream_type text,game_canonical text);
    CREATE TABLE user_profile (id uuid PRIMARY KEY);`);
  for (const name of ['0043_subtitle_track.sql', '0050_subtitle_job_status.sql', '0054_subtitle_cue_feedback.sql']) {
    await db.exec(readMigration(name));
  }
  await db.exec(normalMigration);
  await db.exec(migration);
}, 30000);
beforeEach(async () => {
  await db.exec('RESET ROLE');
  await db.exec(`TRUNCATE channel,stream,subtitle_track,subtitle_track_revision;
    INSERT INTO channel VALUES ('11111111-1111-1111-1111-111111111111','Channel',true,'JP');
    INSERT INTO stream VALUES (gen_random_uuid(),'youtube','${video}',
      '11111111-1111-1111-1111-111111111111','Title','ended',false,false,true,now(),now());`);
  await db.query("INSERT INTO subtitle_track(platform,platform_video_id,target_lang,source_lang,model,cues) VALUES ('youtube',$1,'zh-Hant','ja','codex/qwen3-asr',$2::jsonb)", [video, JSON.stringify(source)]);
  revision = (await db.query<{ revision: string }>('SELECT revision FROM subtitle_track')).rows[0]!.revision;
});
afterAll(() => db.close());

test('publishes atomically with a bounded receipt and preserves exact source revision', async () => {
  const receipt = await publish();
  expect(receipt).toMatchObject({ source_revision: revision, cue_count: 2, resumed: false });
  expect(receipt.revision).not.toBe(revision);
  expect(receipt.payload_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(Object.keys(receipt).sort()).toEqual(['cue_count', 'json_bytes', 'payload_sha256', 'resumed', 'revision', 'source_revision']);
  const state = await snapshot();
  expect(state.current[0]).toMatchObject({ cues: output, model: 'codex/qwen3-asr' });
  expect(state.history[0]).toMatchObject({ revision, cues: source });
  expect(state.history).toHaveLength(1);
});

test('recovers an uncertain committed publish without another write or revision', async () => {
  const first = await publish();
  const state = await snapshot();
  expect(await publish()).toEqual({ ...first, resumed: true });
  expect(await snapshot()).toEqual(state);
  await expect(publish(output, '22222222-2222-2222-2222-222222222222')).rejects.toThrow(/revision changed/);
  await db.exec('DELETE FROM subtitle_track_revision');
  await expect(publish()).rejects.toThrow(/recovery expired/);
});

test('stale source cannot overwrite a competing translation, even with unchanged Japanese', async () => {
  await publish(source.map((cue) => ({ ...cue, zh: '別的翻譯' })));
  const state = await snapshot();
  await expect(publish()).rejects.toThrow(/source revision changed/);
  expect(await snapshot()).toEqual(state);
});

test('an unchanged accepted result does not allocate a revision or archive', async () => {
  const before = await snapshot();
  expect(await publish(source)).toMatchObject({ revision, resumed: false });
  expect(await snapshot()).toEqual(before);
});

test.each([
  'UPDATE stream SET is_hidden=true', 'UPDATE stream SET is_members_only=true',
  'UPDATE stream SET has_archive=false', "UPDATE stream SET status='live'",
  "UPDATE stream SET title='メンバー限定配信'", 'UPDATE channel SET is_active=false',
  'UPDATE stream SET channel_id=gen_random_uuid()',
])('eligibility is rechecked before publication: %s', async (change) => {
  await db.exec(change);
  const state = await snapshot();
  await expect(publish()).rejects.toThrow(/unavailable/);
  expect(await snapshot()).toEqual(state);
});

test('owner manual exclusion is blocked by the publisher', async () => {
  const excluded = 'NEmUcH4wqX4';
  expect(migration).toContain(`video <> '${excluded}'`);
  await db.query('UPDATE stream SET platform_video_id=$1', [excluded]);
  await db.query('UPDATE subtitle_track SET platform_video_id=$1', [excluded]);
  await expect(publish(output, revision, excluded)).rejects.toThrow(/unavailable/);
});

test.each(['source_lang', 'model'])('requires Qwen Japanese source: %s', async (field) => {
  await db.exec(`UPDATE subtitle_track SET ${field}='other'`);
  await expect(publish()).rejects.toThrow(/Japanese Qwen track/);
});

test('rejects cue drops, reorders, timing edits, empty output and source/extra-field changes', async () => {
  const state = await snapshot();
  for (const invalid of [[], output.slice(1), [...output].reverse(),
    output.map((c) => ({ ...c, s: c.s + 1 })), output.map((c) => ({ ...c, ja: '変更' })),
    output.map((c) => ({ ...c, zh: '' })), output.map((c) => ({ ...c, zh: null })),
    output.map((c) => ({ ...c, invented: true })), [null, null]]) {
    await expect(publish(invalid)).rejects.toThrow(/subtitle/);
    expect(await snapshot()).toEqual(state);
  }
});

test('server enforces two-times original JSON size, including recovered receipts', async () => {
  await expect(publish(source.map((c) => ({ ...c, zh: '字'.repeat(500) })))).rejects.toThrow(/two-times/);
  expect((await snapshot()).history).toHaveLength(0);
});

test('malformed legacy timing is deferred rather than republished', async () => {
  for (const cues of [source.map((c) => ({ ...c, s: c.s + 0.1 })),
    source.map((c) => ({ ...c, e: c.s }))]) {
    await db.query('UPDATE subtitle_track SET cues=$1::jsonb', [JSON.stringify(cues)]);
    await expect(publish(cues)).rejects.toThrow(/millisecond/);
  }
});

test('existing 460MB guard still rolls the whole CAS back', async () => {
  const state = await snapshot();
  await db.exec(normalMigration.replace('> 460000000', '> 1'));
  try {
    await expect(publish()).rejects.toThrow(/database-size guard/);
    expect(await snapshot()).toEqual(state);
  } finally { await db.exec(normalMigration); }
});

test('does not broaden grants and blocks public API roles', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await asRole(role, () => expect(db.query('SELECT subtitle_runner_api.retranslate_track($1,$2::uuid,$3::jsonb)',
      [video, revision, JSON.stringify(output)])).rejects.toThrow(/permission denied/));
  }
  await asRole('subtitle_runner', async () => {
    for (const sql of ['SELECT cues FROM subtitle_track', 'SELECT * FROM subtitle_track_revision',
      'SELECT * FROM user_profile', 'DELETE FROM subtitle_track']) {
      await expect(db.exec(sql)).rejects.toThrow(/permission denied/);
    }
  });
});

test('migration reapplication is safe; lock order remains shared with normal publisher', async () => {
  const state = await snapshot();
  await db.exec(migration);
  expect(await snapshot()).toEqual(state);
  const global = migration.indexOf("hashtextextended('subtitle-publish-storage'");
  const track = migration.indexOf("hashtextextended('subtitle-track:youtube:'");
  expect(global).toBeGreaterThan(-1);
  expect(track).toBeGreaterThan(global);
  expect(migration.indexOf('SELECT * INTO current_track')).toBeGreaterThan(track);
  expect(migration.indexOf('PERFORM subtitle_runner_api.publish_track')).toBeGreaterThan(track);
});
