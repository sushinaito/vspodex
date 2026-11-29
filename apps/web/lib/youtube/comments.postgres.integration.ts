import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { beforeAll, beforeEach, afterAll, afterEach, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit isolated test database required');
const target = new URL(raw);
if (!['postgres:', 'postgresql:'].includes(target.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || target.pathname !== '/tsukimi_pr_test' || target.search || target.hash) throw new Error('Refusing non-isolated database');
const ns = `comments_${randomUUID().replaceAll('-', '')}`;
const options = { max: 1, prepare: false, max_pipeline: 0, ssl: false as const, connection: { search_path: ns, statement_timeout: 5000 }, onnotice: () => {} };
const a = postgres(raw, options), b = postgres(raw, options);
// The route still generates real SQL and executes the real admission function;
// only the DB connection and provider transport are isolated for this test.
vi.mock('@tsukimi/db', async original => ({
  ...await original<object>(),
  getDb: () => drizzle(a),
}));
vi.mock('@/lib/security/rate-limit', () => ({ clientIp: () => 'test', consume: () => ({ allowed: true }) }));
const clipAdmissionMigration = readFileSync(new URL('../../../../packages/db/migrations/0094_youtube_comments_clips.sql', import.meta.url), 'utf8').replaceAll(/\bpublic\b/g, ns);
const admissionMigration = readFileSync(new URL('../../../../packages/db/migrations/0089_youtube_comments_ledger_admission.sql', import.meta.url), 'utf8').replaceAll(/\bpublic\b/g, ns);
const sharedAdmissionMigration = readFileSync(new URL('../../../../packages/db/migrations/0097_youtube_status_admission.sql', import.meta.url), 'utf8').replaceAll(/\bpublic\b/g, ns);
const migration = readFileSync(new URL('../../../../packages/db/migrations/0088_youtube_comments_budget.sql', import.meta.url), 'utf8').replaceAll(/\bpublic\b/g, ns);
beforeAll(async () => {
  await a.unsafe(`CREATE SCHEMA ${ns};
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
    END $$;
    CREATE TYPE stream_status AS ENUM('scheduled','live','ended');
    CREATE TABLE reverse_collaborator_budget(id boolean PRIMARY KEY,usage_date date,lookups integer,searches integer,ordinary integer);
    CREATE TABLE channel(id int PRIMARY KEY,is_active boolean,review_status text);
    CREATE TABLE stream(channel_id int,platform text,platform_video_id text,is_hidden boolean);
    CREATE TABLE clip_channel(id int PRIMARY KEY,platform text,review_status text);
    CREATE TABLE clip_video(clip_channel_id int,platform text,platform_video_id text,status text);
    CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used int,calls_count int,
      updated_at timestamptz DEFAULT now(),PRIMARY KEY(usage_date,api_key_suffix));`);
  await a.unsafe(migration);
  await a.unsafe(admissionMigration);
  await a.unsafe(clipAdmissionMigration);
  await a.unsafe(sharedAdmissionMigration);
});
afterAll(async () => { await a.unsafe(`DROP SCHEMA ${ns} CASCADE`); await Promise.all([a.end(), b.end()]); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
beforeEach(async () => {
  vi.resetModules();
  await a.unsafe(`TRUNCATE channel,stream,clip_channel,clip_video,youtube_comments_budget,youtube_quota_usage;
    INSERT INTO channel VALUES(1,true,'approved');
    INSERT INTO stream(channel_id,platform,platform_video_id,is_hidden) VALUES(1,'youtube','abcdefghijk',false);
    INSERT INTO clip_channel VALUES(1,'youtube','approved');
    INSERT INTO clip_video VALUES(1,'youtube','clipOnly001','visible');`);
});
const reserve = async (db = a, video = 'abcdefghijk') => (await db`SELECT reserve_youtube_comments(${video},'abcdef',60000) AS state`)[0]!.state;

it('serializes the final unit across independent connections and precharges exactly once', async () => {
  await a`INSERT INTO youtube_comments_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,299)`;
  expect((await Promise.all([reserve(a), reserve(b)])).sort()).toEqual(['limited', 'ok']);
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(300);
  expect((await a`SELECT units_used,calls_count FROM youtube_quota_usage`)[0]).toMatchObject({ units_used: 1, calls_count: 1 });
});
it.each(['abcdefghijk', 'clipOnly001'])('fails closed at 75% for %s including all keys, without spending the private budget', async video => {
  await a`INSERT INTO youtube_quota_usage VALUES((now() AT TIME ZONE 'America/Los_Angeles')::date,'other1',44998,44998,now())`;
  expect(await reserve(a, video)).toBe('ok');
  expect(await reserve(a, video)).toBe('limited');
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(1);
});
it('resets only on a new Pacific date, survives migration replay and does not refund failed HTTP', async () => {
  await a`INSERT INTO youtube_comments_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date-1,300)`;
  expect(await reserve()).toBe('ok');
  await a.unsafe(migration);
  await a.unsafe(admissionMigration);
  await a.unsafe(clipAdmissionMigration);
  await a.unsafe(sharedAdmissionMigration);
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(1);
  expect(await reserve()).toBe('ok');
  expect((await a`SELECT units_used FROM youtube_quota_usage`)[0]!.units_used).toBe(2);
  await a`UPDATE youtube_comments_budget SET usage_date=usage_date+1`;
  expect(await reserve()).toBe('limited');
});
it('rejects hidden, unknown, inactive, unapproved and non-YouTube videos', async () => {
  expect(await reserve(a, 'unknown1234')).toBe('unavailable');
  await a`UPDATE stream SET is_hidden=true`; expect(await reserve()).toBe('unavailable');
  await a`UPDATE stream SET is_hidden=false,platform='twitch'`; expect(await reserve()).toBe('unavailable');
  await a`UPDATE stream SET platform='youtube'`;
  await a`UPDATE channel SET is_active=false`; expect(await reserve()).toBe('unavailable');
  await a`UPDATE channel SET is_active=true,review_status='pending'`; expect(await reserve()).toBe('unavailable');
  expect(await a`SELECT * FROM youtube_quota_usage`).toHaveLength(0);
});
it('denies a contended budget and leaves no partial charge', async () => {
  expect(await reserve()).toBe('ok');
  await a.begin(async tx => {
    await tx`SELECT * FROM youtube_comments_budget FOR UPDATE`;
    await expect(reserve(b)).rejects.toMatchObject({ code: '55P03' });
  });
  expect((await a`SELECT units_used FROM youtube_quota_usage`)[0]!.units_used).toBe(1);
});
it('has RLS and no browser execution grants', async () => {
  const [row] = await a`SELECT c.relrowsecurity, has_table_privilege('anon',c.oid,'SELECT') AS can_read
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${ns} AND c.relname='youtube_comments_budget'`;
  expect(row).toMatchObject({ relrowsecurity: true, can_read: false });
  const [fn] = await a`SELECT p.prosecdef, has_function_privilege('anon',p.oid,'EXECUTE') AS can_execute,
      has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated_execute
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=${ns} AND p.proname='reserve_youtube_comments'`;
  expect(fn).toMatchObject({ prosecdef: false, can_execute: false, authenticated_execute: false });
});

it.each(['same', 'different', 'new'])('rechecks the cutoff after an ordinary %s-key writer commits', async mode => {
  const suffix = mode === 'same' ? 'abcdef' : 'other1';
  await a`INSERT INTO youtube_quota_usage VALUES((now() AT TIME ZONE 'America/Los_Angeles')::date,${suffix},44998,44998,now())`;
  let attempt: Promise<string> | undefined;
  await a.begin(async tx => {
    if (mode === 'new') await tx`INSERT INTO youtube_quota_usage VALUES((now() AT TIME ZONE 'America/Los_Angeles')::date,'newkey',1,1,now())`;
    else await tx`UPDATE youtube_quota_usage SET units_used=44999 WHERE api_key_suffix=${suffix}`;
    attempt = reserve(b);
    // Keep the ordinary writer open while the independent comment admission starts.
    await new Promise(resolve => setTimeout(resolve, 100));
  });
  expect(await attempt).toBe('limited');
  expect((await a`SELECT sum(units_used)::int AS units FROM youtube_quota_usage`)[0]!.units).toBe(44999);
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(0);
});


it('shares the last pilot unit between a roster stream and a clip-only video', async () => {
  await a`INSERT INTO youtube_comments_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,299)`;
  expect((await Promise.all([reserve(a), reserve(b, 'clipOnly001')])).sort()).toEqual(['limited', 'ok']);
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(300);
  expect((await a`SELECT sum(units_used)::int AS units FROM youtube_quota_usage`)[0]!.units).toBe(1);
});

it('loads the clip’s own comments through the route without a roster stream and precharges once before HTTP', async () => {
  expect(await a`SELECT 1 FROM stream WHERE platform_video_id='clipOnly001'`).toHaveLength(0);
  vi.stubEnv('YOUTUBE_API_KEYS', 'test-key-abcdef');
  vi.stubEnv('YOUTUBE_COMMENTS_ENABLED', '1');
  const provider = vi.fn(async (url: URL) => {
    expect(url.searchParams.get('videoId')).toBe('clipOnly001');
    expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(1);
    expect((await a`SELECT units_used FROM youtube_quota_usage`)[0]!.units_used).toBe(1);
    return Response.json({ items: [{ snippet: {
      videoId: 'clipOnly001', totalReplyCount: 0,
      topLevelComment: { id: 'clip-comment', snippet: { authorDisplayName: 'Clip viewer',
        textDisplay: 'Comment on this clip', publishedAt: '2026-09-20T00:00:00Z', likeCount: 1 } },
    } }] });
  });
  vi.stubGlobal('fetch', provider);
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  const context = { params: Promise.resolve({ videoId: 'clipOnly001' }) };
  const request = new Request('https://test/api/youtube/comments/clipOnly001');
  const response = await GET(request, context);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ state: 'ok', comments: [{ id: 'clip-comment', text: 'Comment on this clip' }] });
  expect((await GET(request, context)).status).toBe(200);
  expect(provider).toHaveBeenCalledTimes(1);
  expect((await a`SELECT units_reserved FROM youtube_comments_budget`)[0]!.units_reserved).toBe(1);
});

it.each(['hidden', 'pending', 'rejected', 'clip-platform', 'channel-platform', 'missing-channel'])('rejects %s clips without charging or contacting YouTube', async reason => {
  if (reason === 'hidden') await a`UPDATE clip_video SET status='hidden'`;
  if (reason === 'pending' || reason === 'rejected') await a`UPDATE clip_channel SET review_status=${reason}`;
  if (reason === 'clip-platform') await a`UPDATE clip_video SET platform='twitch'`;
  if (reason === 'channel-platform') await a`UPDATE clip_channel SET platform='twitch'`;
  if (reason === 'missing-channel') await a`DELETE FROM clip_channel`;
  vi.stubEnv('YOUTUBE_API_KEYS', 'test-key-abcdef');
  vi.stubEnv('YOUTUBE_COMMENTS_ENABLED', '1');
  vi.stubGlobal('fetch', vi.fn());
  const { GET } = await import('@/app/api/youtube/comments/[videoId]/route');
  const response = await GET(new Request('https://test/api/youtube/comments/clipOnly001'), { params: Promise.resolve({ videoId: 'clipOnly001' }) });
  expect(response.status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
  expect(await a`SELECT * FROM youtube_quota_usage`).toHaveLength(0);
  expect(await a`SELECT * FROM youtube_comments_budget`).toHaveLength(0);
});
