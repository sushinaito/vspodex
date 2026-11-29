import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { beforeAll, beforeEach, afterAll, expect, it } from 'vitest';
import { createYouTubeTestFixture } from './youtube-test-fixture';
import { readYouTubeQuotaBudget } from './youtube-quota';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit isolated TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(raw);
if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/tsukimi_pr_test') {
  throw new Error('Refusing non-isolated database');
}
const ns = `yt_${randomUUID().replaceAll('-', '')}`;
const pg = postgres(raw, { max: 6, prepare: false, max_pipeline: 0, onnotice: () => {}, connection: { search_path: ns + ',public' } });
const at = '2026-09-28T12:00:00Z';
const migration = new URL('../migrations/0103_youtube_comments_reserve.sql', import.meta.url);
async function applyReserve() {
  const sql = readFileSync(migration, 'utf8').replaceAll('public.', `${ns}.`)
    .replaceAll('pg_catalog,public', `pg_catalog,${ns}`).replaceAll('clock_timestamp()', `${ns}.test_now()`);
  const connection = await pg.reserve();
  try { await connection.unsafe(sql); } finally { connection.release(); }
}
async function comment(limit = 60000) {
  return (await pg.unsafe(`SELECT ${ns}.reserve_youtube_comments_v2('abcdefghijk','key123',$1) AS claim`, [limit]))[0]!.claim;
}
async function background(limit = 60000) {
  return (await pg.unsafe(`SELECT ${ns}.admit_youtube_request('ordinary','background','key123',$1) AS permit`, [limit]))[0]!.permit;
}
beforeAll(async () => {
  await createYouTubeTestFixture(pg, ns, at);
});
beforeEach(async () => {
  await pg.unsafe(`UPDATE ${ns}.test_clock SET t='${at}';
    TRUNCATE ${ns}.youtube_admission_day,${ns}.youtube_comments_budget,${ns}.youtube_quota_usage,${ns}.stream,${ns}.channel;
    UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since='2026-09-20',dispatch_paused=false;
    INSERT INTO ${ns}.channel VALUES('00000000-0000-0000-0000-000000000001',true,'approved');
    INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,status)
      VALUES('00000000-0000-0000-0000-000000000001','youtube','abcdefghijk','ended');`);
});
afterAll(async () => { await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`); await pg.end(); });

it('loads comments past 75% while background work cannot spend the reserve', async () => {
  await pg.unsafe(`INSERT INTO ${ns}.youtube_admission_day(usage_date,ordinary) VALUES('2026-09-28',50680)`);
  expect(await background()).toBeNull();
  expect(await comment()).toMatchObject({ state: 'ok', permit: { attempts: 1 } });
  expect(await background()).toBeNull();
});

it('admits exactly one of concurrent final comment claims and preserves the total', async () => {
  await pg.unsafe(`INSERT INTO ${ns}.youtube_admission_day(usage_date,ordinary,comments) VALUES('2026-09-28',50979,299);
    INSERT INTO ${ns}.youtube_comments_budget VALUES(true,'2026-09-28',299)`);
  const claims = await Promise.all([comment(), comment(), background()]);
  expect(claims.filter(c => c?.state === 'ok')).toHaveLength(1);
  expect((await pg.unsafe(`SELECT ordinary,comments FROM ${ns}.youtube_admission_day`))[0]).toEqual({ ordinary: 50980, comments: 300 });
});

it('does not shrink the background allocation when comments arrive first', async () => {
  expect((await comment()).state).toBe('ok');
  await pg.unsafe(`UPDATE ${ns}.youtube_admission_day SET ordinary=50680`);
  expect(await background()).toBeTruthy(); // 50,679 non-comment units before request
  expect(await background()).toBeNull();
  expect(await readYouTubeQuotaBudget(drizzle(pg), '2026-09-28')).toEqual({ unitsUsed: 50681, backgroundUnitsUsed: 50680 });
});

it('charges both overlap dates and rolls back the feature counter when either is exhausted', async () => {
  await pg.unsafe(`UPDATE ${ns}.test_clock SET t='2026-09-28T06:59:30Z'`);
  expect((await comment()).state).toBe('ok');
  expect(await pg.unsafe(`SELECT usage_date::text,ordinary,comments FROM ${ns}.youtube_admission_day ORDER BY usage_date`))
    .toEqual([{ usage_date: '2026-09-27', ordinary: 1, comments: 1 }, { usage_date: '2026-09-28', ordinary: 1, comments: 1 }]);
  await pg.unsafe(`UPDATE ${ns}.youtube_admission_day SET ordinary=50980,comments=300 WHERE usage_date='2026-09-27';
    UPDATE ${ns}.test_clock SET t='2026-09-28T07:00:01Z'`);
  expect((await comment())?.state).not.toBe('ok');
  expect((await pg.unsafe(`SELECT usage_date::text,units_reserved FROM ${ns}.youtube_comments_budget`))[0])
    .toEqual({ usage_date: '2026-09-27', units_reserved: 1 });
  await pg.unsafe(`UPDATE ${ns}.test_clock SET t='2026-09-28T07:02:01Z'`);
  expect((await comment()).state).toBe('ok');
});

it('preserves debits on migration replay, including failed/discarded provider requests', async () => {
  expect((await comment()).state).toBe('ok'); // No provider success/refund callback.
  await applyReserve();
  expect((await pg.unsafe(`SELECT ordinary,comments FROM ${ns}.youtube_admission_day`))[0]).toEqual({ ordinary: 1, comments: 1 });
  expect((await pg.unsafe(`SELECT units_reserved FROM ${ns}.youtube_comments_budget`))[0]!.units_reserved).toBe(1);
});

it('preserves pause, eligibility and lower-limit protections', async () => {
  await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET dispatch_paused=true`);
  expect(await comment()).toBeNull();
  await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET dispatch_paused=false; UPDATE ${ns}.stream SET is_hidden=true`);
  expect((await comment()).state).toBe('unavailable');
  await pg.unsafe(`UPDATE ${ns}.stream SET is_hidden=false;
    INSERT INTO ${ns}.youtube_admission_day(usage_date,ordinary) VALUES('2026-09-28',3180)`);
  expect(await background(10000)).toBeNull();
  expect((await comment(10000)).state).toBe('ok');
  expect((await comment(6000))?.state).not.toBe('ok');
});

it('retains the legacy 75% guard until strict admission is active', async () => {
  await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='legacy',strict_since=NULL;
    INSERT INTO ${ns}.youtube_quota_usage VALUES('2026-09-28','key123',45000,45000,now())`);
  expect((await comment()).state).toBe('limited');
  expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
});
