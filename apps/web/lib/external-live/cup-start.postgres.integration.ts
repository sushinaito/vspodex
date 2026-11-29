// CR Cup POV discovery speed-up (owner-approved 2026-10-01): a server-validated,
// durable 30-minute "cup-start" window per account per JST day on the event
// lane. Migration 0117 on a disposable loopback PostgreSQL; the worker is
// unchanged (the cadence inside a window is the row's own BEFORE UPDATE trigger).
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimExternalLive, createDb, finishExternalLive, requestExternalLive, sql, type DB } from '@tsukimi/db';
import type { PlatformStream } from '@tsukimi/platform';
import { requestExternalLiveInterest, resetExternalLiveEarlyProbe } from './queries';
import { drainExternalLive } from '../../../worker/src/lib/external-live-drain';
import { resetExternalHistoryRefresh } from '../../../worker/src/lib/external-history-refresh';
import { resetYoutubeLiveRefreshBudget } from '../../../worker/src/lib/youtube-live-refresh-budget';

const provider = vi.hoisted(() => ({ youtube: vi.fn(), known: vi.fn(), quota: vi.fn() }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<object>()),
  twitchAdapter: { fetchLiveByAccounts: vi.fn(async () => []), fetchArchivesByAccount: vi.fn(async () => []) },
  // Discovery reads only streams (fetchUploadStreams for a UC id, R2); one spy backs both paths.
  youtubeAdapter: { fetchChannelSnapshot: provider.youtube, fetchUploadStreams: provider.youtube, fetchStreamsByVideoIds: provider.known },
}));
vi.mock('../../../worker/src/lib/quota', () => ({ getQuotaSnapshot: provider.quota }));

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit disposable PostgreSQL URL required');
const url = new URL(raw);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['tsukimi_pr_test', 'vspodex_external_test'].includes(url.pathname.slice(1)))
  throw new Error('Refusing non-test database');
const dbUrl = (n: string) => { const u = new URL(raw); u.pathname = `/${n}`; return u.toString(); };
const name = `vspodex_cup_start_spec_${process.pid}`;
const preName = `${name}_pre`;
const admin = postgres(raw, { max: 1, prepare: false });
const database = createDb(dbUrl(name), { max: 4 });
/** A database that never received 0117 (created by the one test that needs it). */
let preDatabase: DB | null = null;

// Two approved POV identities from pov-live-identities.ts: でっぴー (TEAM 17,
// no VSPO member: any of the nine cup members opens his window) and Kamito
// (TEAM 12: only 八雲べに does).
const deppy = '042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
const kamito = 'fc1d7b0a-b7e6-4092-ab8d-34a6b10b234d';
const beni = '33333333-3333-4333-8333-333333333333';
const uruha = '44444444-4444-4444-8444-444444444444';
const NINE = ['ichinose-uruha', 'nekota-tsuna', 'tachibana-hinano', 'yakumo-beni', 'kaga-sumire', 'tsumugi-kokage', 'kurumi-noah', 'yumeno-akari', 'komori-met'];
const CUP = 'CR\\s?(カップ|CUP)|Crazy\\s?Raccoon\\s?Cup|くらかぷ';
const BASE_FILES = ['0080_external_live_destinations.sql', '0081_external_live_preserve_pending_refresh.sql', '0071_youtube_live_refresh_budget.sql',
  '0082_youtube_live_refresh_budget_5000.sql', '0083_external_live_pending_archives.sql', '0076_watch_youtube_status.sql', '0079_watch_youtube_video_status.sql',
  '0084_external_refresh_viewer_budget.sql', '0085_external_live_interest.sql', '0101_external_live_start_window.sql', '0102_external_twitch_budget.sql'];
const CUP_FILE = '0117_external_live_cup_start.sql';
const migration = (file: string) => readFileSync(new URL(`../../../../packages/db/migrations/${file}`, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const apply = (file: string, db: DB = database) => db.$client.begin((tx) => tx.unsafe(migration(file)));
const SCHEMA = `
  CREATE TYPE platform AS ENUM ('youtube','twitch');
  CREATE TYPE stream_status AS ENUM ('scheduled','live','ended');
  CREATE TYPE review_status AS ENUM ('pending','approved','rejected');
  CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status review_status,slug text,display_name text DEFAULT 'Fixture',avatar_url text);
  CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,status stream_status,is_hidden boolean DEFAULT false,actual_start_at timestamptz,scheduled_start_at timestamptz,actual_end_at timestamptz,
    created_at timestamptz DEFAULT now(),platform platform DEFAULT 'youtube',platform_video_id text,title text NOT NULL DEFAULT '',description text);
  CREATE TABLE external_streamer(id uuid PRIMARY KEY,review_status review_status,platform text,platform_channel_id text,platform_handle text,channel_url text,
    secondary_platform text,secondary_channel_id text,secondary_handle text,secondary_channel_url text,display_name text,raw_name text,avatar_url text,
    aliases text[] NOT NULL DEFAULT '{}',updated_at timestamptz DEFAULT now());
  CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used integer,calls_count integer,updated_at timestamptz DEFAULT now(),PRIMARY KEY(usage_date,api_key_suffix));
  CREATE TABLE external_stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),external_streamer_id uuid,platform platform,platform_video_id text,
    title text,description text,thumbnail_url text,status stream_status,scheduled_start_at timestamptz,actual_start_at timestamptz,actual_end_at timestamptz,
    detected_via_stream_id uuid,expires_at timestamptz,last_polled_at timestamptz,updated_at timestamptz DEFAULT now(),created_at timestamptz DEFAULT now(),UNIQUE(platform,platform_video_id));
  CREATE TABLE stream_collaborator(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,external_streamer_id uuid,review_status review_status,
    raw_name text,confidence real DEFAULT 1,created_at timestamptz DEFAULT now(),matched_channel_id uuid);
  CREATE TABLE stream_event_stream(stream_id uuid,event_id uuid);
  CREATE TABLE stream_classification(stream_id uuid);
  CREATE TABLE channel_platform_link(channel_id uuid,platform text,platform_handle text);
`;
async function provision(n: string, db: DB, files: string[]) {
  await admin.unsafe(`CREATE DATABASE ${n}`);
  await admin.unsafe(`ALTER DATABASE ${n} SET timezone TO 'UTC'`);
  await db.$client.unsafe(SCHEMA);
  for (const file of files) await apply(file, db);
}
async function seed(db: DB = database) {
  await db.execute(sql`TRUNCATE youtube_live_refresh_budget,external_refresh_viewer_budget`);
  await db.$client.unsafe(`TRUNCATE stream_collaborator,external_streamer_live_state,external_stream,external_streamer,stream,channel CASCADE;
    UPDATE external_live_control SET enabled=true,twitch_day=current_date,twitch_requests=0;
    INSERT INTO channel(id,is_active,review_status,slug) VALUES ('${beni}',true,'approved','yakumo-beni'),('${uruha}',true,'approved','ichinose-uruha');
    INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,channel_url,display_name,raw_name) VALUES
      ('${deppy}','approved','youtube','UCPjqX0S97TTddejEXZMSNSw','depp0923','https://www.youtube.com/@depp0923','Deppy','deppy'),
      ('${kamito}','approved','youtube','UCgYCMluaLpERsyNXlPOvBtA','kamito_jp','https://www.youtube.com/@kamito_jp','Kamito','kamito');`);
}

function live(videoId = 'ABCDEFGHIJK', ago = 60_000): PlatformStream {
  return {
    platformVideoId: videoId, title: 'Fixture live', description: null, thumbnailUrl: null, status: 'live',
    actualStartAt: new Date(Date.now() - ago), actualEndAt: null, scheduledStartAt: null, concurrentViewers: 1,
    isMembersOnly: false, hasArchive: false, gameNameRaw: null,
  };
}
/** A start `startedAgo` ago on today's JST day: never before today's midnight
 * (in the first minute after it, now()-1 min would be yesterday), unless `raw`
 * asks for the exact instant. */
async function hostStream(channel: string, title: string, startedAgo: string, extra: { status?: string; hidden?: boolean; id?: string; raw?: boolean } = {}, db: DB = database) {
  const start = extra.raw ? sql`now()-${startedAgo}::interval`
    : sql`GREATEST(now()-${startedAgo}::interval,date_trunc('day',now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`;
  await db.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at,title)
    VALUES(${extra.id ?? crypto.randomUUID()}::uuid,${channel}::uuid,${extra.status ?? 'live'}::stream_status,${extra.hidden ?? false},${start},${title})`);
}
async function hostStreamAt(channel: string, title: string, startedAt: string, status = 'ended') {
  await database.execute(sql`INSERT INTO stream(id,channel_id,status,actual_start_at,title)
    VALUES(gen_random_uuid(),${channel}::uuid,${status}::stream_status,${startedAt}::timestamptz,${title})`);
}
const cupStart = async (person: string, slugs: string[], pattern = CUP, platform = 'youtube', db: DB = database) =>
  String((await db.execute(sql`SELECT public.request_external_live_cup_start(${person}::uuid,${platform}::text,string_to_array(${slugs.join(',')}::text,','),${pattern}::text) AS early`))[0]!.early);
const untilAt = async (slugs: string[], at: string, pattern = CUP) =>
  (await database.execute(sql`SELECT public.external_live_cup_start_until(string_to_array(${slugs.join(',')}::text,','),${pattern}::text,${at}::timestamptz) AS until`))[0]!.until as Date | null;
async function row(person: string, db: DB = database) {
  const [r] = await db.execute(sql`SELECT state,failures,cup_window_until,cup_window_day,event_until,wanted_until,next_check_at,last_attempt_at,checked_at,
    cup_window_day=(now() AT TIME ZONE 'Asia/Tokyo')::date AS day_is_today,
    extract(epoch FROM (next_check_at-now()))::float AS due_in,
    extract(epoch FROM (next_check_at-last_attempt_at))::float AS delay,
    extract(epoch FROM (cup_window_until-now()))::float AS window_for
    FROM external_streamer_live_state WHERE external_streamer_id=${person}::uuid AND platform='youtube'`);
  return r as Record<string, unknown> | undefined;
}
/** The stored row exactly as it is (no now()-relative columns), for replay comparisons. */
const stored = async (person: string) =>
  (await database.execute(sql`SELECT * FROM external_streamer_live_state WHERE external_streamer_id=${person}::uuid AND platform='youtube'`))[0];
/** One worker turn: claim the account and finish it with the given provider result. */
async function check(person: string, result: PlatformStream[] | 'unavailable') {
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=LEAST(next_check_at,now()) WHERE external_streamer_id=${person}::uuid`);
  const claim = (await claimExternalLive(database, 'youtube')).find((c) => c.external_streamer_id === person);
  if (!claim) throw new Error('nothing to claim');
  await finishExternalLive(database, claim, result === 'unavailable' ? { unavailable: true } : { streams: result, observedAt: new Date() });
  return claim;
}
/** What finishExternalLive writes for an unsuccessful check, with the attempt
 * clock placed. It omits demand consumption (a viewer claim's finish also cuts
 * wanted_until to now); the in-flight viewer claim test uses the real functions. */
const workerFinish = (person: string, lastAttemptAgo: string) => database.execute(sql`UPDATE external_streamer_live_state
  SET lease_token=NULL,lease_until=NULL,state='offline',failures=0,revision=revision+1,
    last_attempt_at=now()-${lastAttemptAgo}::interval,next_check_at=now()+interval '20 minutes'
  WHERE external_streamer_id=${person}::uuid AND platform='youtube'`);
const seconds = (r: Record<string, unknown>, key: string) => Number(r[key]);

beforeAll(async () => {
  // Restricted roles as the migrations' revoke loops see them in production.
  // Roles are cluster-wide and shared with every other suite of this config,
  // so they are created exactly as their real definitions do
  // (scripts/db/roles/grok_second_pass_role.sql, 0074): other suites assert
  // BYPASSRLS on them.
  await admin.unsafe(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='cursor_batch_reviewer') THEN CREATE ROLE cursor_batch_reviewer NOLOGIN BYPASSRLS; END IF;
  END $$;`);
  await provision(name, database, [...BASE_FILES, CUP_FILE]);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await database.$client.end();
  if (preDatabase) await preDatabase.$client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${preName} WITH (FORCE)`);
  await admin.end();
});
beforeEach(async () => {
  // Idempotent: re-applied before every test.
  await apply(CUP_FILE);
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  resetYoutubeLiveRefreshBudget();
  resetExternalHistoryRefresh();
  resetExternalLiveEarlyProbe();
  provider.youtube.mockReset();
  provider.known.mockReset();
  provider.quota.mockReset().mockResolvedValue({ mode: 'normal', pct: 0.5 });
  await seed();
});

describe('cup-start window', () => {
  it('opens only after a CR-Cup-titled go-live by one of the named roster hosts, exactly for that window', async () => {
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await hostStream(uruha, '【APEX】CRカップ スクリム', '1 minute');
    // うるは is not Kamito's squad mate; her start opens nothing for him.
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await hostStream(beni, '【APEX】ランク配信', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    expect(await row(kamito)).toBeUndefined();
    await hostStream(beni, '【APEX】CRカップ スクリム1日目', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    const opened = (await row(kamito))!;
    expect(seconds(opened, 'window_for')).toBeGreaterThan(28 * 60);
    expect(seconds(opened, 'window_for')).toBeLessThanOrEqual(30 * 60);
    expect(opened.day_is_today).toBe(true);
    // Event and viewer interest end with the window: never the 1-hour event grant.
    expect(opened.event_until).toEqual(opened.cup_window_until);
    expect(opened.wanted_until).toEqual(opened.cup_window_until);
    expect(seconds(opened, 'due_in')).toBeLessThanOrEqual(0);
    // Squads without a VSPO member: any of the nine cup members counts.
    expect(await cupStart(deppy, NINE)).toBe('opened');
    expect(await cupStart(deppy, ['nekota-tsuna'])).toBe('none');
  });

  it('ignores hidden, unapproved, inactive, future-started and start-less hosts and other title patterns', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute', { hidden: true });
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await database.execute(sql`INSERT INTO stream(id,channel_id,status,actual_start_at,title) VALUES(gen_random_uuid(),${beni}::uuid,'live',NULL,'CR CUP day 1')`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await hostStream(beni, 'CR CUP day 1', '-1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await database.execute(sql`UPDATE channel SET review_status='pending' WHERE id=${beni}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await database.execute(sql`UPDATE channel SET review_status='approved',is_active=false WHERE id=${beni}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('none');
    await database.execute(sql`UPDATE channel SET is_active=true WHERE id=${beni}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'], 'Valorant')).toBe('none');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
  });

  it('refuses empty, oversized or malformed host lists and patterns, any platform but YouTube, and a disabled control', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, [])).toBe('invalid');
    expect(await cupStart(kamito, Array.from({ length: 17 }, (_, i) => `slug-${i}`))).toBe('invalid');
    expect(await cupStart(kamito, ['yakumo-beni'], '')).toBe('invalid');
    expect(await cupStart(kamito, ['yakumo-beni'], CUP, 'twitch')).toBe('invalid');
    expect(await cupStart(kamito, ['yakumo-beni'], CUP, 'other')).toBe('invalid');
    await database.execute(sql`UPDATE external_live_control SET enabled=false`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('disabled');
    expect(await row(kamito)).toBeUndefined();
    // An identity whose YouTube account is gone is ignored, not granted.
    await database.execute(sql`UPDATE external_live_control SET enabled=true`);
    await database.execute(sql`UPDATE external_streamer SET platform_channel_id='',platform_handle='' WHERE id=${kamito}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('ignored');
    expect(await row(kamito)).toBeUndefined();
  });

  it('keeps the two-minute event cadence inside the window and returns to twenty minutes after it', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    provider.youtube.mockResolvedValue({ streams: [] });
    for (let turn = 0; turn < 3; turn++) {
      const claim = await check(kamito, []);
      expect(claim.viewer_only).toBe(false);
      const after = (await row(kamito))!;
      expect(after.state).toBe('offline');
      expect(seconds(after, 'delay')).toBeCloseTo(120, 0);
      expect(seconds(after, 'due_in')).toBeGreaterThan(110);
      expect(await claimExternalLive(database, 'youtube')).toHaveLength(0);
    }
    // Time passes the stored window: the cadence is the writer's again.
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_until=now()-interval '1 minute',event_until=now()-interval '1 minute',wanted_until=now()+interval '1 hour' WHERE external_streamer_id=${kamito}::uuid`);
    await check(kamito, []);
    expect(seconds((await row(kamito))!, 'delay')).toBeGreaterThanOrEqual(1200);
  });

  it('accelerates only a deadline that still falls inside the window: a late check keeps its 20-minute deadline', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    // A check that just finished, 29 minutes of window left: back in 2 minutes.
    await workerFinish(kamito, '0 seconds');
    expect(seconds((await row(kamito))!, 'delay')).toBeCloseTo(120, 0);
    // 90 seconds of window left: the 2-minute candidate would land after it, so
    // the 20-minute deadline the worker wrote stands (no check at window+1).
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_until=now()+interval '90 seconds' WHERE external_streamer_id=${kamito}::uuid`);
    await workerFinish(kamito, '0 seconds');
    expect(seconds((await row(kamito))!, 'delay')).toBeGreaterThanOrEqual(1200);
    // The last attempt was 90 seconds ago: the candidate (30 s from now) is inside.
    await workerFinish(kamito, '90 seconds');
    expect(seconds((await row(kamito))!, 'due_in')).toBeCloseTo(30, 0);
    // The window never pulls a leased, backing-off or freshly live row.
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_until=now()+interval '29 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET failures=1,next_check_at=now()+interval '20 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(seconds((await row(kamito))!, 'due_in')).toBeGreaterThan(1100);
    await database.execute(sql`UPDATE external_streamer_live_state SET failures=0,lease_token=gen_random_uuid(),lease_until=now()+interval '3 minutes',next_check_at=now()+interval '20 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(seconds((await row(kamito))!, 'due_in')).toBeGreaterThan(1100);
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=NULL,lease_until=NULL,state='live',checked_at=now(),next_check_at=now()+interval '20 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(seconds((await row(kamito))!, 'due_in')).toBeGreaterThan(1100);
  });

  it('grants exactly the window and keeps larger existing demand', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await hostStream(uruha, 'CR CUP day 1', '1 minute');
    // Kamito: no prior demand; everything ends with the window.
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    const fresh = (await row(kamito))!;
    expect(fresh.event_until).toEqual(fresh.cup_window_until);
    expect(fresh.wanted_until).toEqual(fresh.cup_window_until);
    // でっぴー: a trusted collaborator event already runs for two hours; the
    // cup grant never shortens it and never lengthens the window.
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,event_until,wanted_until)
      VALUES(${deppy}::uuid,'youtube','UCPjqX0S97TTddejEXZMSNSw',now()+interval '2 hours',now()+interval '2 hours')`);
    expect(await cupStart(deppy, NINE)).toBe('opened');
    const kept = (await row(deppy))!;
    expect(new Date(String(kept.event_until)).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect(new Date(String(kept.wanted_until)).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect(seconds(kept, 'window_for')).toBeLessThanOrEqual(30 * 60);
    expect(kept.day_is_today).toBe(true);
  });

  it('answers a replay inside the window without changing a single column', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    const before = await stored(kamito);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    expect(await stored(kamito)).toEqual(before);
    // Also after a worker turn moved the attempt clock.
    await workerFinish(kamito, '0 seconds');
    const after = await stored(kamito);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    expect(await stored(kamito)).toEqual(after);
  });

  it('stops checking once the account is found live, and leaves the failure backoff alone', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    // Live on fresh evidence before any grant: nothing to discover and no day recorded.
    await requestExternalLiveInterest(kamito, 'youtube', database);
    await check(kamito, [live('kamitoLive1')]);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('live');
    expect((await row(kamito))!.cup_window_day).toBeNull();
    // Evidence ages past 20 minutes: the window may be granted now.
    await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '21 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    await check(kamito, [live('kamitoLive1')]);
    const found = (await row(kamito))!;
    expect(found.state).toBe('live');
    expect(seconds(found, 'delay')).toBeGreaterThanOrEqual(1200);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('live');
    // Viewer interest and other writes inside the window do not resume checks
    // (a trusted collaborator event still may, as before 0117).
    await requestExternalLiveInterest(kamito, 'youtube', database);
    await database.execute(sql`UPDATE external_streamer_live_state SET wanted_until=now()+interval '1 hour' WHERE external_streamer_id=${kamito}::uuid`);
    expect(seconds((await row(kamito))!, 'delay')).toBeGreaterThanOrEqual(1200);
    // A provider failure inside the window keeps the existing 20-minute backoff.
    await database.execute(sql`UPDATE external_streamer_live_state SET state='offline',next_check_at=now() WHERE external_streamer_id=${kamito}::uuid`);
    await check(kamito, 'unavailable');
    const failed = (await row(kamito))!;
    expect(failed.failures).toBe(1);
    expect(seconds(failed, 'delay')).toBeGreaterThanOrEqual(1200);
  });

  it('never re-opens, extends or replaces a day’s window once granted, even after the first stream is hidden or retitled', async () => {
    const first = crypto.randomUUID();
    await hostStream(beni, 'CR CUP day 1', '1 minute', { id: first });
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    // While the window is open, hiding the first start moves the computed
    // window later; the granted one is answered as it is.
    await hostStream(beni, 'CR CUP day 1 (再)', '30 seconds');
    await database.execute(sql`UPDATE stream SET is_hidden=true WHERE id=${first}::uuid`);
    const granted = await stored(kamito);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    expect(await stored(kamito)).toEqual(granted);
    // The window expires; a later qualifying start the same day opens nothing.
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_until=now()-interval '1 second',event_until=now()-interval '1 second',wanted_until=now()-interval '1 second' WHERE external_streamer_id=${kamito}::uuid`);
    await hostStream(beni, 'CR CUP day 1 (再々)', '10 seconds');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('closed');
    await database.execute(sql`UPDATE stream SET is_hidden=false,title='雑談' WHERE id=${first}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('closed');
    const expired = (await row(kamito))!;
    expect(seconds(expired, 'window_for')).toBeLessThan(0);
    expect(expired.day_is_today).toBe(true);
    expect(await claimExternalLive(database, 'youtube')).toHaveLength(0);
  });

  it('lets a later start open the day’s single window only when the first was hidden before anyone asked (documented limitation)', async () => {
    const first = crypto.randomUUID();
    await hostStream(beni, 'CR CUP day 1', '1 minute', { id: first });
    // Nobody asked while the first start was visible.
    await database.execute(sql`UPDATE stream SET is_hidden=true WHERE id=${first}::uuid`);
    await hostStream(beni, 'CR CUP day 1 (再)', '30 seconds');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    // The window is the later start's, and from here on the day's only one.
    expect(seconds((await row(kamito))!, 'window_for')).toBeGreaterThan(29 * 60 + 20);
    await database.execute(sql`UPDATE stream SET is_hidden=false WHERE id=${first}::uuid`);
    const granted = await stored(kamito);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    expect(await stored(kamito)).toEqual(granted);
  });

  it('answers a start whose computed window has passed, never granted, as closed (or none once the JST day has turned)', async () => {
    // A start 31 minutes ago is today's first start only while today is at
    // least that old; right after JST midnight it belongs to yesterday.
    const jst = new Date(Date.now() + 9 * 3600_000);
    const sinceMidnightSec = jst.getUTCHours() * 3600 + jst.getUTCMinutes() * 60 + jst.getUTCSeconds();
    await hostStream(beni, 'CR CUP day 1', '31 minutes', { status: 'ended', raw: true });
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe(sinceMidnightSec >= 31 * 60 ? 'closed' : 'none');
    expect(await row(kamito)).toBeUndefined();
  });

  it('keeps a window’s demand when an in-flight viewer claim finishes after the grant', async () => {
    // Ordinary (viewer) interest, claimed by the worker before the host starts.
    await requestExternalLiveInterest(kamito, 'youtube', database);
    const claim = (await claimExternalLive(database, 'youtube')).find((c) => c.external_streamer_id === kamito)!;
    expect(claim.viewer_only).toBe(true);
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    // The viewer claim's finish cuts viewer demand (wanted_until := now): the
    // window's own demand must survive it, or the row could never be claimed.
    expect(await finishExternalLive(database, claim, { streams: [], observedAt: new Date() })).toBe(true);
    const after = (await row(kamito))!;
    expect(after.wanted_until).toEqual(after.cup_window_until);
    expect(after.event_until).toEqual(after.cup_window_until);
    expect(seconds(after, 'delay')).toBeCloseTo(120, 0);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE external_streamer_id=${kamito}::uuid`);
    const next = (await claimExternalLive(database, 'youtube')).find((c) => c.external_streamer_id === kamito);
    expect(next?.viewer_only).toBe(false);
  });

  it('does not grant a day when fresh live evidence commits between its pre-read and its grant', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await requestExternalLiveInterest(kamito, 'youtube', database);
    await check(kamito, []);
    let admission: Promise<string> | null = null;
    // Admission runs on its own connection so the observer below can tell
    // that it is blocked on the worker's row lock, not merely started late.
    const admitter = createDb(dbUrl(name), { max: 1 });
    try {
      await database.$client.begin(async (tx) => {
        // A worker commits fresh live evidence while the admission is under way:
        // its pre-read saw the committed offline row, its grant waits on the lock.
        const pid = Number((await tx.unsafe(`SELECT pg_backend_pid() AS pid`))[0]!.pid);
        await tx.unsafe(`UPDATE external_streamer_live_state SET state='live',checked_at=now(),revision=revision+1,next_check_at=now()+interval '20 minutes'
          WHERE external_streamer_id='${kamito}' AND platform='youtube'`);
        admission = cupStart(kamito, ['yakumo-beni'], CUP, 'youtube', admitter);
        // Commit only once the admission is confirmed waiting on this
        // transaction (bounded): a late start would see the live row in its
        // pre-read and pass without exercising the race.
        const deadline = Date.now() + 5_000;
        for (;;) {
          const blocked = await admin.unsafe(`SELECT 1 FROM pg_stat_activity WHERE ${pid}=ANY(pg_blocking_pids(pid))`);
          if (blocked.length > 0) break;
          if (Date.now() > deadline) throw new Error('admission never blocked on the worker transaction');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      });
      expect(await admission!).toBe('live');
    } finally {
      await admitter.$client.end();
    }
    const after = (await row(kamito))!;
    expect(after.cup_window_day).toBeNull();
    expect(after.cup_window_until).toBeNull();
    expect(seconds(after, 'due_in')).toBeGreaterThan(1100);
  });

  it('grants the day and demand to a leased row without touching its deadline', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await requestExternalLiveInterest(kamito, 'youtube', database);
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=gen_random_uuid(),lease_until=now()+interval '3 minutes',
      last_attempt_at=now(),next_check_at=now()+interval '20 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    const r = (await row(kamito))!;
    expect(r.day_is_today).toBe(true);
    expect(r.event_until).toEqual(r.cup_window_until);
    expect(r.wanted_until).toEqual(r.cup_window_until);
    expect(seconds(r, 'due_in')).toBeGreaterThan(1100);
  });

  it('never grants against a stored day in the future: the day only moves forward', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await requestExternalLiveInterest(kamito, 'youtube', database);
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_day=(now() AT TIME ZONE 'Asia/Tokyo')::date+1 WHERE external_streamer_id=${kamito}::uuid`);
    const before = await stored(kamito);
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('closed');
    expect(await stored(kamito)).toEqual(before);
  });

  it('grants exactly once under concurrent admissions', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    await database.$client.unsafe(`CREATE TABLE IF NOT EXISTS spec_grants(n integer); DELETE FROM spec_grants; INSERT INTO spec_grants VALUES(0);
      CREATE OR REPLACE FUNCTION spec_count_grant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF OLD.cup_window_day IS DISTINCT FROM NEW.cup_window_day OR OLD.cup_window_until IS DISTINCT FROM NEW.cup_window_until THEN UPDATE spec_grants SET n=n+1; END IF; RETURN NEW; END $$;
      DROP TRIGGER IF EXISTS spec_count_grant ON external_streamer_live_state;
      CREATE TRIGGER spec_count_grant AFTER UPDATE ON external_streamer_live_state FOR EACH ROW EXECUTE FUNCTION spec_count_grant();`);
    const other = createDb(dbUrl(name), { max: 1 });
    try {
      const results = await Promise.all(Array.from({ length: 4 }, (_, i) => cupStart(kamito, ['yakumo-beni'], CUP, 'youtube', i % 2 ? other : database)));
      expect(results).toEqual(['opened', 'opened', 'opened', 'opened']);
      expect((await database.execute(sql`SELECT n FROM spec_grants`))[0]!.n).toBe(1);
      const r = (await row(kamito))!;
      expect(r.event_until).toEqual(r.cup_window_until);
      expect(r.wanted_until).toEqual(r.cup_window_until);
    } finally {
      await other.$client.end();
      await database.$client.unsafe(`DROP TRIGGER IF EXISTS spec_count_grant ON external_streamer_live_state; DROP FUNCTION IF EXISTS spec_count_grant(); DROP TABLE IF EXISTS spec_grants;`);
    }
  });

  it('never pulls a row without a window, nor one whose window has passed', async () => {
    await requestExternalLive(database, kamito);
    await check(kamito, []);
    expect(seconds((await row(kamito))!, 'delay')).toBeGreaterThanOrEqual(1200);
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_until=now()-interval '1 second',next_check_at=now() WHERE external_streamer_id=${kamito}::uuid`);
    await check(kamito, []);
    expect(seconds((await row(kamito))!, 'delay')).toBeGreaterThanOrEqual(1200);
  });

  it('runs window checks on the event lane of the shared ledger, never the viewer allowance', async () => {
    await hostStream(beni, 'CR CUP day 1', '1 minute');
    expect(await cupStart(kamito, ['yakumo-beni'])).toBe('opened');
    provider.youtube.mockResolvedValue({ streams: [] });
    await drainExternalLive({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(4);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget WHERE platform='youtube'`)).toHaveLength(0);
    expect(seconds((await row(kamito))!, 'delay')).toBeCloseTo(120, 0);
  });
});

describe('JST day boundaries (fixed evaluation instants)', () => {
  // 23:59 JST on Oct 2 is 14:59Z; the JST day turns at 15:00Z.
  it('does not count a start one minute before JST midnight for the next day', async () => {
    await hostStreamAt(beni, 'CR CUP day 1', '2026-10-02T14:59:00Z');
    expect(await untilAt(['yakumo-beni'], '2026-10-02T15:10:00Z')).toBeNull();
    expect(await untilAt(['yakumo-beni'], '2026-10-03T14:00:00Z')).toBeNull();
  });

  it('keeps a window that crosses JST midnight on its start day', async () => {
    await hostStreamAt(beni, 'CR CUP day 1', '2026-10-02T14:59:00Z');
    expect(new Date(String(await untilAt(['yakumo-beni'], '2026-10-02T14:59:30Z'))).toISOString()).toBe('2026-10-02T15:29:00.000Z');
    // The next JST day starts clean; its own first start decides.
    await hostStreamAt(beni, 'CR CUP day 2', '2026-10-02T15:00:30Z');
    expect(new Date(String(await untilAt(['yakumo-beni'], '2026-10-02T15:10:00Z'))).toISOString()).toBe('2026-10-02T15:30:30.000Z');
  });

  it('uses the day’s first qualifying start and ignores starts after the evaluation instant', async () => {
    await hostStreamAt(beni, 'CR CUP day 1', '2026-10-02T09:00:00Z');
    await hostStreamAt(beni, 'CR CUP day 1 (再)', '2026-10-02T12:00:00Z');
    await hostStreamAt(uruha, 'CR CUP day 1', '2026-10-02T08:00:00Z');
    expect(new Date(String(await untilAt(['yakumo-beni'], '2026-10-02T12:05:00Z'))).toISOString()).toBe('2026-10-02T09:30:00.000Z');
    expect(new Date(String(await untilAt(['yakumo-beni', 'ichinose-uruha'], '2026-10-02T12:05:00Z'))).toISOString()).toBe('2026-10-02T08:30:00.000Z');
    expect(await untilAt(['yakumo-beni'], '2026-10-02T08:59:00Z')).toBeNull();
  });
});

describe('privileges', () => {
  it.each(['anon', 'authenticated', 'grok_second_pass', 'cursor_batch_reviewer'])('%s cannot execute the cup functions', async (role) => {
    for (const call of [
      `SELECT public.request_external_live_cup_start('${kamito}','youtube',ARRAY['yakumo-beni'],'x')`,
      `SELECT public.external_live_cup_start_until(ARRAY['yakumo-beni'],'x')`,
      `SELECT public.external_live_cup_start_until(ARRAY['yakumo-beni'],'x',now())`,
    ]) {
      await expect(database.$client.begin(async (tx) => { await tx.unsafe(`SET LOCAL ROLE ${role}`); await tx.unsafe(call); })).rejects.toMatchObject({ code: '42501' });
    }
    expect((await database.execute(sql`SELECT has_function_privilege(${role}::text,'public.external_live_fast_cadence()','EXECUTE') AS ok`))[0]!.ok).toBe(false);
  });
});

describe('cup-start through the web interest query', () => {
  it('derives the hosts from the campaign roster and reports the outcome', async () => {
    await hostStream(uruha, 'CRカップ スクリム', '1 minute');
    // でっぴー's squad has no VSPO member: うるは's start opens his window.
    expect(await requestExternalLiveInterest(deppy, 'youtube', database, { kind: 'cup-start' })).toEqual({ status: 'queued', retryAfterSeconds: expect.any(Number), early: 'opened' });
    expect(seconds((await row(deppy))!, 'window_for')).toBeGreaterThan(28 * 60);
    // Kamito's squad mate is べに, who has not started.
    expect((await requestExternalLiveInterest(kamito, 'youtube', database, { kind: 'cup-start' }))?.early).toBe('none');
    expect((await row(kamito))?.cup_window_until ?? null).toBeNull();
    // Only YouTube POVs are discovered this way.
    expect((await requestExternalLiveInterest(deppy, 'twitch', database, { kind: 'cup-start' }))?.early).toBeUndefined();
  });

  it('cannot be opened by the client hint alone: without a qualifying start the ordinary floor applies', async () => {
    await requestExternalLiveInterest(deppy, 'youtube', database);
    await check(deppy, []);
    const before = (await row(deppy))!;
    const reply = await requestExternalLiveInterest(deppy, 'youtube', database, { kind: 'cup-start' });
    expect(reply?.early).toBe('none');
    expect(reply?.status).toBe('deferred');
    const after = (await row(deppy))!;
    expect(after.next_check_at).toEqual(before.next_check_at);
    expect(after.event_until).toEqual(before.event_until);
    expect(after.cup_window_until ?? null).toBeNull();
    expect(after.cup_window_day ?? null).toBeNull();
    expect(await claimExternalLive(database, 'youtube')).toHaveLength(0);
  });

  it('ignores the hint for an identity outside the POV roster', async () => {
    const other = '11111111-1111-4111-8111-111111111111';
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,display_name,raw_name)
      VALUES(${other}::uuid,'approved','youtube','UCother','other','Other','other')`);
    await hostStream(uruha, 'CRカップ スクリム', '1 minute');
    const reply = await requestExternalLiveInterest(other, 'youtube', database, { kind: 'cup-start' });
    expect(reply?.early).toBeUndefined();
    expect(reply?.status).toBe('queued');
    expect((await row(other))?.cup_window_until ?? null).toBeNull();
  });

  it('answers the hint on the ordinary floor against a database that never received 0117, then opens once it is applied', async () => {
    preDatabase = createDb(dbUrl(preName), { max: 2 });
    await provision(preName, preDatabase, BASE_FILES);
    await seed(preDatabase);
    await hostStream(uruha, 'CRカップ スクリム', '1 minute', {}, preDatabase);
    expect((await preDatabase.execute(sql`SELECT to_regprocedure('public.request_external_live_cup_start(uuid,text,text[],text)') AS fn,
      (SELECT count(*) FROM information_schema.columns WHERE table_name='external_streamer_live_state' AND column_name LIKE 'cup_window_%') AS columns,
      (SELECT count(*) FROM pg_trigger WHERE tgname='external_live_fast_cadence') AS triggers`))[0]).toMatchObject({ fn: null, columns: '0', triggers: '0' });
    const before = await requestExternalLiveInterest(deppy, 'youtube', preDatabase, { kind: 'cup-start' });
    expect(before).toEqual({ status: 'queued', retryAfterSeconds: expect.any(Number) });
    expect((await preDatabase.execute(sql`SELECT wanted_until>now()+interval '15 minutes' AS floor FROM external_streamer_live_state WHERE external_streamer_id=${deppy}::uuid`))[0]!.floor).toBe(true);
    // Until the next probe the hint stays on the floor without another
    // attempt: even once 0117 is applied, nothing changes inside the latch…
    expect((await requestExternalLiveInterest(deppy, 'youtube', preDatabase, { kind: 'cup-start' }))?.early).toBeUndefined();
    await apply(CUP_FILE, preDatabase);
    expect((await requestExternalLiveInterest(deppy, 'youtube', preDatabase, { kind: 'cup-start' }))?.early).toBeUndefined();
    // …and the next probe, ten minutes later, opens the window.
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * 60_000 + 1);
    try {
      expect((await requestExternalLiveInterest(deppy, 'youtube', preDatabase, { kind: 'cup-start' }))?.early).toBe('opened');
    } finally { clock.mockRestore(); }
    expect(seconds((await row(deppy, preDatabase))!, 'window_for')).toBeGreaterThan(28 * 60);
  });
});

describe('existing caps', () => {
  it('leaves the viewer floor and the collaborator start window as they were', async () => {
    await requestExternalLiveInterest(deppy, 'youtube', database);
    await check(deppy, []);
    const before = (await row(deppy))!;
    expect(seconds(before, 'delay')).toBeGreaterThanOrEqual(1200);
    await requestExternalLiveInterest(deppy, 'youtube', database);
    expect((await row(deppy))!.next_check_at).toEqual(before.next_check_at);
    expect(await requestExternalLiveInterest(deppy, 'youtube', database)).toMatchObject({ status: 'deferred' });
    // The 0101 host window still means 30 seconds for tagged collaborators.
    const host = crypto.randomUUID();
    await hostStream(uruha, 'any title', '1 minute', { id: host });
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,raw_name) VALUES(${host}::uuid,${deppy}::uuid,'approved','Deppy')`);
    await check(deppy, []);
    expect(seconds((await row(deppy))!, 'delay')).toBeCloseTo(30, 0);
  });
});
