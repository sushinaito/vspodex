import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { beforeAll, beforeEach, afterAll, describe, expect, it } from 'vitest';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit isolated test database required');
const target = new URL(raw);
if (!['postgres:','postgresql:'].includes(target.protocol)
  || !['127.0.0.1','localhost','[::1]'].includes(target.hostname)
  || target.pathname!=='/tsukimi_pr_test' || target.search || target.hash)
  throw new Error('Refusing non-isolated database');
const ns = `watch_status_${randomUUID().replaceAll('-','')}`;
const options = { max: 1, prepare: false, ssl: false as const,
  connection: { search_path: ns, statement_timeout: 5000 } };
const a = postgres(raw, options), b = postgres(raw, options);
const host = randomUUID(), guest = randomUUID(), channel = randomUUID();
const otherHost = randomUUID(), otherGuest = randomUUID();
const migration = readFileSync(new URL('../../../../packages/db/migrations/0076_watch_youtube_status.sql',import.meta.url),'utf8')
  .replaceAll(/\bpublic\b/g,ns);
const videoMigration = readFileSync(new URL('../../../../packages/db/migrations/0079_watch_youtube_video_status.sql',import.meta.url),'utf8')
  .replaceAll(/\bpublic\b/g,ns);

beforeAll(async () => {
  await a.unsafe(`CREATE SCHEMA ${ns};
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
    END $$;
    CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status text);
    CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,status text,is_hidden boolean,platform text,platform_video_id text);
    CREATE TABLE external_streamer(id uuid PRIMARY KEY,platform text,platform_channel_id text,
      secondary_platform text,secondary_channel_id text,review_status text);
    CREATE TABLE stream_collaborator(stream_id uuid,external_streamer_id uuid,review_status text);
    CREATE TABLE external_stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),external_streamer_id uuid,
      platform text,platform_video_id text,status text,expires_at timestamptz);
    CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used int,calls_count int,
      updated_at timestamptz DEFAULT now(),PRIMARY KEY(usage_date,api_key_suffix));`);
  await a.unsafe(migration);
  await a.unsafe(videoMigration);
  for(const file of ['0071_youtube_live_refresh_budget.sql','0082_youtube_live_refresh_budget_5000.sql','0084_external_refresh_viewer_budget.sql'])
    await a.unsafe(readFileSync(new URL('../../../../packages/db/migrations/'+file,import.meta.url),'utf8').replaceAll(/\bpublic\b/g,ns));
});
afterAll(async () => {
  await a.unsafe(`DROP SCHEMA ${ns} CASCADE`);
  await Promise.all([a.end(),b.end()]);
});
beforeEach(async () => {
  await a.unsafe(`TRUNCATE channel,stream,external_streamer,stream_collaborator,external_stream,
    watch_youtube_status_budget,youtube_quota_usage,youtube_live_refresh_budget,external_refresh_viewer_budget;
    INSERT INTO channel VALUES('${channel}',true,'approved');
    INSERT INTO stream VALUES('${host}','${channel}','live',false,'youtube','mX2hZcFAz1c'),
      ('${otherHost}','${channel}','live',false,'youtube','2-end4-u31o');
    INSERT INTO external_streamer VALUES('${guest}','youtube','UCgmFrRcyH7d1zR9sIVQhFow',NULL,NULL,'approved'),
      ('${otherGuest}','youtube','UCgmFrRcyH7d1zR9sIVQhFow',NULL,NULL,'approved');
    INSERT INTO stream_collaborator VALUES('${host}','${guest}','approved'),('${otherHost}','${otherGuest}','approved');
    INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,status,expires_at)
      VALUES('${guest}','youtube','iIRAsNn6Vjc','scheduled',now()+interval '1 day'),
      ('${otherGuest}','youtube','abcdefghijk','scheduled',now()+interval '1 day');`);
});
const claim = (db: typeof a, hostId = host) => db`
  SELECT * FROM claim_watch_youtube_status(${hostId}::uuid,'abcdef',60000)`;
const claimVideo = (db: typeof a, videoId = 'iIRAsNn6Vjc') => db`
  SELECT * FROM claim_watch_youtube_video_status(${videoId},'abcdef',60000)`;

describe('cross-process watch status admission', () => {
  it('admits only one of two simultaneous viewers for the same video', async () => {
    const results = await Promise.all([claim(a),claim(b)]);
    expect(results.map(r=>r.length).sort()).toEqual([0,1]);
    expect((await a`SELECT units_reserved FROM watch_youtube_status_budget`)[0]!.units_reserved).toBe(1);
    expect((await a`SELECT units_used FROM youtube_quota_usage`)[0]!.units_used).toBe(1);
  });
  it('serializes the last daily unit across disjoint host/video batches', async () => {
    await a`INSERT INTO watch_youtube_status_budget VALUES(true,
      (now() AT TIME ZONE 'America/Los_Angeles')::date,1499,now())`;
    const results = await Promise.all([claim(a),claim(b,otherHost)]);
    expect(results.map(r=>r.length).sort()).toEqual([0,1]);
    expect((await a`SELECT units_reserved FROM watch_youtube_status_budget`)[0]!.units_reserved).toBe(1500);
  });
  it('returns an exact timestamp token that survives the JS boundary', async () => {
    const [row] = await claim(a);
    expect(typeof row!.checked_at).toBe('string');
    const updated = await a`UPDATE external_stream SET status='live'
      WHERE id=${row!.id}::uuid AND watch_status_checked_at=${row!.checked_at}::text::timestamptz RETURNING id`;
    expect(updated).toHaveLength(1);
  });
  it('uses SKIP LOCKED so a request does not wait behind an in-flight claim', async () => {
    await a.begin(async tx => {
      await tx`SELECT id FROM external_stream WHERE external_streamer_id=${guest}::uuid FOR UPDATE`;
      expect(await claim(b)).toHaveLength(0);
    });
    expect(await claim(a)).toHaveLength(1);
  });
  it('admits a live temp page after the host ended and serializes the last unit', async () => {
    await a`UPDATE stream SET status='ended' WHERE id=${host}::uuid`;
    await a`UPDATE external_stream SET status='live' WHERE platform_video_id='iIRAsNn6Vjc'`;
    await a`INSERT INTO watch_youtube_status_budget VALUES(true,
      (now() AT TIME ZONE 'America/Los_Angeles')::date,1499,now())`;
    const results = await Promise.all([claimVideo(a),claimVideo(b)]);
    expect(results.map(r=>r.length).sort()).toEqual([0,1]);
    expect((await a`SELECT units_reserved FROM watch_youtube_status_budget`)[0]!.units_reserved).toBe(1500);
    expect((await claim(a)).length).toBe(0);
  });
});

it('a standalone watched video cannot borrow the active collaboration allowance',async()=>{
  await a`UPDATE stream SET status='ended' WHERE id=${host}::uuid`;
  await a`INSERT INTO external_refresh_viewer_budget VALUES('youtube',(now() AT TIME ZONE 'America/Los_Angeles')::date,500)`;
  expect(await claimVideo(a)).toHaveLength(0);
  expect(await claim(a,otherHost)).toHaveLength(1);
  expect((await a`SELECT units_reserved FROM youtube_live_refresh_budget`)[0]!.units_reserved).toBe(1);
});
