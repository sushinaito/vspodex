import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, test } from 'vitest';

const db = new PGlite();
const migration = readFileSync(new URL('../migrations/0093_subtitle_transcript.sql', import.meta.url), 'utf8');
const document = { events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'こんにちは' }] }] };
const hash = 'a'.repeat(64);

async function insert(payload: unknown = document, count = 1, sha = hash) {
  return db.query(`INSERT INTO subtitle_transcript
    (platform,platform_video_id,source_lang,model,document,source_file_sha256,
     source_bytes,audio_duration_ms,cue_count,batch_id)
    VALUES ('youtube','abcdefghijk','ja','qwen3-asr-1.7b',$1::jsonb,$2,128,1000,$3,'test')`,
  [JSON.stringify(payload), sha, count]);
}

beforeAll(async () => {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;`);
  await db.exec(migration);
}, 30000);
afterAll(() => db.close());

test('source survives migration reapplication and duplicate insertion cannot replace it', async () => {
  await insert();
  await db.exec(migration);
  await expect(insert({ events: [{ changed: true }] })).rejects.toThrow(/duplicate key/);
  const result = await db.query<{ document: unknown }>('SELECT document FROM subtitle_transcript');
  expect(result.rows).toEqual([{ document }]);
});

test('public API roles cannot read or overwrite source transcripts despite default grants', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      await expect(db.query('SELECT * FROM subtitle_transcript')).rejects.toThrow(/permission denied/);
      await expect(db.query('DELETE FROM subtitle_transcript')).rejects.toThrow(/permission denied/);
    } finally { await db.exec('RESET ROLE'); }
  }
  const result = await db.query<{ relrowsecurity: boolean }>(
    "SELECT relrowsecurity FROM pg_class WHERE oid='subtitle_transcript'::regclass");
  expect(result.rows[0]?.relrowsecurity).toBe(true);
});

test('rejects incomplete documents, mismatched counts and malformed source hashes', async () => {
  await db.exec('TRUNCATE subtitle_transcript');
  for (const payload of [{}, { events: [] }, { events: 'wrong' }]) {
    await expect(insert(payload)).rejects.toThrow();
  }
  await expect(insert(document, 2)).rejects.toThrow();
  await expect(insert(document, 1, 'bad-hash')).rejects.toThrow();
  expect((await db.query('SELECT * FROM subtitle_transcript')).rows).toEqual([]);
});
