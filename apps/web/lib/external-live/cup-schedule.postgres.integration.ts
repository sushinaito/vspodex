// Schedule-anchored proactive discovery for CR Cup POVs (owner-approved
// 2026-10-02): migration 0118 on a disposable loopback PostgreSQL. The worker
// opens the day's scheduled window for the 25 listed accounts itself; the
// web's `?reason=cup-start` hint reads the same schedule.
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimExternalLive, createDb, finishExternalLive, openScheduledCupWindows, sql, type DB } from '@tsukimi/db';
import type { PlatformStream } from '@tsukimi/platform';
import { CR_CUP_APEX_11, campaignPlayers } from '@/lib/campaigns/cr-cup-apex-11';
import { POV_LIVE_IDENTITIES } from '@/lib/campaigns/pov-live-identities';
import { requestExternalLiveInterest, resetExternalLiveEarlyProbe } from './queries';
import { drainExternalLiveYoutube, resetExternalLiveDrain } from '../../../worker/src/lib/external-live-drain';
import { log } from '../../../worker/src/lib/log';
import { resetYoutubeLiveRefreshBudget } from '../../../worker/src/lib/youtube-live-refresh-budget';

const provider = vi.hoisted(() => ({ youtube: vi.fn(), known: vi.fn(), quota: vi.fn() }));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<object>()),
  twitchAdapter: { fetchLiveByAccounts: vi.fn(async () => []), fetchArchivesByAccount: vi.fn(async () => []) },
  youtubeAdapter: { fetchChannelSnapshot: provider.youtube, fetchUploadStreams: provider.youtube, fetchStreamsByVideoIds: provider.known },
}));
vi.mock('../../../worker/src/lib/quota', () => ({ getQuotaSnapshot: provider.quota }));

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit disposable PostgreSQL URL required');
const url = new URL(raw);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['tsukimi_pr_test', 'vspodex_external_test'].includes(url.pathname.slice(1)))
  throw new Error('Refusing non-test database');
const dbUrl = (n: string) => { const u = new URL(raw); u.pathname = `/${n}`; return u.toString(); };
const name = `vspodex_cup_schedule_spec_${process.pid}`;
const preName = `${name}_pre`;
const admin = postgres(raw, { max: 1, prepare: false });
const database = createDb(dbUrl(name), { max: 4 });
/** A database that has 0117 but never received 0118 (created by the one test that needs it). */
let preDatabase: DB | null = null;

const kamito = 'fc1d7b0a-b7e6-4092-ab8d-34a6b10b234d';
const deppy = '042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
/** SHAKA (TEAM 02): an approved binding whose usual POV is Twitch, so never listed. */
const shaka = 'f41ba90e-ad31-405f-b35e-5e8f78bc83ff';
const CUP = CR_CUP_APEX_11.archiveTitlePattern;
/** The 25 identities the migration must list: non-VSPO players whose usual POV is YouTube and whose channel has an approved binding. */
const LISTED = campaignPlayers()
  .filter((p) => !p.vspoSlug && p.pov === 'youtube' && p.youtubeChannelId && POV_LIVE_IDENTITIES[p.youtubeChannelId])
  .map((p) => POV_LIVE_IDENTITIES[p.youtubeChannelId!]!);
const BASE_FILES = ['0080_external_live_destinations.sql', '0081_external_live_preserve_pending_refresh.sql', '0071_youtube_live_refresh_budget.sql',
  '0082_youtube_live_refresh_budget_5000.sql', '0083_external_live_pending_archives.sql', '0076_watch_youtube_status.sql', '0079_watch_youtube_video_status.sql',
  '0084_external_refresh_viewer_budget.sql', '0085_external_live_interest.sql', '0101_external_live_start_window.sql', '0102_external_twitch_budget.sql',
  '0117_external_live_cup_start.sql'];
const SCHEDULE_FILE = '0118_external_live_cup_schedule.sql';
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
/** Every approved binding as an approved YouTube identity (the listed 25 are a subset). */
const identityRows = Object.entries(POV_LIVE_IDENTITIES)
  .map(([channel, id]) => `('${id}','approved','youtube','${channel}','${channel.toLowerCase()}','https://www.youtube.com/channel/${channel}','POV','pov')`).join(',');
async function seedIdentities(db: DB) {
  await db.$client.unsafe(`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,channel_url,display_name,raw_name) VALUES ${identityRows} ON CONFLICT(id) DO NOTHING;`);
}
async function provision(n: string, db: DB, files: string[]) {
  await admin.unsafe(`CREATE DATABASE ${n}`);
  await admin.unsafe(`ALTER DATABASE ${n} SET timezone TO 'UTC'`);
  await db.$client.unsafe(SCHEMA);
  for (const file of files) {
    // The account list references external_streamer: identities precede 0118.
    if (file === SCHEDULE_FILE) await seedIdentities(db);
    await apply(file, db);
  }
}
async function seed(db: DB = database) {
  await db.execute(sql`TRUNCATE youtube_live_refresh_budget,external_refresh_viewer_budget`);
  await db.$client.unsafe(`TRUNCATE stream_collaborator,external_streamer_live_state,external_stream,external_streamer,stream,channel CASCADE;
    UPDATE external_live_control SET enabled=true,twitch_day=current_date,twitch_requests=0;`);
  await seedIdentities(db);
}

function live(videoId = 'ABCDEFGHIJK', ago = 60_000): PlatformStream {
  return {
    platformVideoId: videoId, title: 'Fixture live', description: null, thumbnailUrl: null, status: 'live',
    actualStartAt: new Date(Date.now() - ago), actualEndAt: null, scheduledStartAt: null, concurrentViewers: 1,
    isMembersOnly: false, hasArchive: false, gameNameRaw: null,
  };
}
/** A schedule row relative to now; `clamp` keeps its start on today's JST day (the request function keys on it). */
async function scheduleRow(opensIn: string, closesIn: string, clamp = true) {
  const opens = clamp ? sql`GREATEST(now()+${opensIn}::interval,date_trunc('day',now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')` : sql`now()+${opensIn}::interval`;
  await database.execute(sql`INSERT INTO external_live_cup_schedule(day,opens_at,closes_at)
    SELECT (o AT TIME ZONE 'Asia/Tokyo')::date,o,now()+${closesIn}::interval FROM (SELECT ${opens} AS o) s
    ON CONFLICT(day) DO UPDATE SET opens_at=EXCLUDED.opens_at,closes_at=EXCLUDED.closes_at`);
}
const opener = async (at?: string, db: DB = database) =>
  Number((await db.execute(at ? sql`SELECT public.open_external_live_cup_windows(${at}::timestamptz) AS n` : sql`SELECT public.open_external_live_cup_windows() AS n`))[0]!.n);
const cupStart = async (person: string, slugs = ['yakumo-beni'], pattern = CUP) =>
  String((await database.execute(sql`SELECT public.request_external_live_cup_start(${person}::uuid,'youtube',string_to_array(${slugs.join(',')}::text,','),${pattern}::text) AS early`))[0]!.early);
async function row(person: string, db: DB = database) {
  const [r] = await db.execute(sql`SELECT state,failures,cup_window_until,cup_window_day,event_until,wanted_until,next_check_at,last_attempt_at,checked_at,lease_token,
    extract(epoch FROM (next_check_at-now()))::float AS due_in,
    extract(epoch FROM (next_check_at-last_attempt_at))::float AS delay,
    extract(epoch FROM (cup_window_until-now()))::float AS window_for
    FROM external_streamer_live_state WHERE external_streamer_id=${person}::uuid AND platform='youtube'`);
  return r as Record<string, unknown> | undefined;
}
const stored = async (person: string) =>
  (await database.execute(sql`SELECT * FROM external_streamer_live_state WHERE external_streamer_id=${person}::uuid AND platform='youtube'`))[0];
const granted = async () => (await database.execute(sql`SELECT external_streamer_id FROM external_streamer_live_state WHERE platform='youtube' AND cup_window_day IS NOT NULL ORDER BY 1`)).map((r) => String(r.external_streamer_id));
const seconds = (r: Record<string, unknown>, key: string) => Number(r[key]);
/** One real worker turn for one account if it is due: claim, then finish with the provider result. */
async function turn(person: string, result: PlatformStream[] | 'unavailable'): Promise<boolean> {
  const claim = (await claimExternalLive(database, 'youtube')).find((c) => c.external_streamer_id === person);
  if (!claim) return false;
  await finishExternalLive(database, claim, result === 'unavailable' ? { unavailable: true } : { streams: result, observedAt: new Date() });
  return true;
}

beforeAll(async () => {
  await admin.unsafe(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='grok_second_pass') THEN CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='cursor_batch_reviewer') THEN CREATE ROLE cursor_batch_reviewer NOLOGIN BYPASSRLS; END IF;
  END $$;`);
  await provision(name, database, [...BASE_FILES, SCHEDULE_FILE]);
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
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  // This fixture exercises an active cup; ordinary operation leaves its opener off.
  vi.stubEnv('EXTERNAL_LIVE_CUP_WINDOWS', 'on');
  resetYoutubeLiveRefreshBudget();
  resetExternalLiveDrain();
  resetExternalLiveEarlyProbe();
  provider.youtube.mockReset().mockResolvedValue({ streams: [] });
  provider.known.mockReset();
  provider.quota.mockReset().mockResolvedValue({ mode: 'normal', pct: 0.5 });
  await seed();
  // Idempotent: the account list and the real schedule rows are re-inserted;
  // tests then shape the schedule they need.
  await apply(SCHEDULE_FILE);
  await database.execute(sql`DELETE FROM external_live_cup_schedule`);
});

describe('the migration', () => {
  it('lists exactly the 25 non-VSPO YouTube POVs with approved bindings and the two owner-approved windows', async () => {
    expect(LISTED).toHaveLength(25);
    await apply(SCHEDULE_FILE);
    const accounts = (await database.execute(sql`SELECT external_streamer_id FROM external_live_cup_account ORDER BY 1`)).map((r) => String(r.external_streamer_id));
    expect(accounts).toEqual([...LISTED].sort());
    expect(accounts).not.toContain(shaka);
    const windows = await database.execute(sql`SELECT day::text AS day,opens_at,closes_at,extract(epoch FROM (closes_at-opens_at))::int AS length FROM external_live_cup_schedule ORDER BY day`);
    expect(windows.map((w) => ({ opensAt: new Date(String(w.opens_at)).toISOString(), closesAt: new Date(String(w.closes_at)).toISOString() })))
      .toEqual(CR_CUP_APEX_11.discoveryWindows.map((w) => ({ opensAt: new Date(w.opensAt).toISOString(), closesAt: new Date(w.closesAt).toISOString() })));
    expect(windows.map((w) => w.day)).toEqual(['2026-10-03', '2026-10-04']);
    expect(windows.every((w) => Number(w.length) === 45 * 60)).toBe(true);
    // Re-applying changes nothing, and a window longer than 45 minutes is refused.
    await apply(SCHEDULE_FILE);
    expect((await database.execute(sql`SELECT count(*)::int AS n FROM external_live_cup_account`))[0]!.n).toBe(25);
    await expect(database.execute(sql`INSERT INTO external_live_cup_schedule VALUES('2026-10-05','2026-10-05 20:00:00+09','2026-10-05 20:46:00+09')`)).rejects.toThrow();
    await expect(database.execute(sql`INSERT INTO external_live_cup_schedule VALUES('2026-10-06','2026-10-05 20:00:00+09','2026-10-05 20:30:00+09')`)).rejects.toThrow();
  });
});

describe('the scheduled opener', () => {
  it('grants exactly the listed accounts, only inside a scheduled window, with everything bounded to it', async () => {
    expect(await opener()).toBe(0);
    expect(await granted()).toEqual([]);
    await scheduleRow('10 minutes', '55 minutes');
    expect(await opener()).toBe(0);
    expect((await database.execute(sql`SELECT count(*)::int AS n FROM external_streamer_live_state`))[0]!.n).toBe(0);
    await database.execute(sql`DELETE FROM external_live_cup_schedule`);
    await scheduleRow('-50 minutes', '-5 minutes', false);
    expect(await opener()).toBe(0);
    await database.execute(sql`DELETE FROM external_live_cup_schedule`);
    await scheduleRow('-1 minute', '44 minutes');
    expect(await opener()).toBe(25);
    expect(await granted()).toEqual([...LISTED].sort());
    expect(await row(shaka)).toBeUndefined();
    const [closes] = await database.execute(sql`SELECT closes_at FROM external_live_cup_schedule`);
    for (const person of [kamito, deppy]) {
      const r = (await row(person))!;
      expect(r.cup_window_until).toEqual(closes!.closes_at);
      expect(r.event_until).toEqual(closes!.closes_at);
      expect(r.wanted_until).toEqual(closes!.closes_at);
      expect(r.cup_window_day).toEqual((await database.execute(sql`SELECT day FROM external_live_cup_schedule`))[0]!.day);
      expect(seconds(r, 'due_in')).toBeLessThanOrEqual(0);
    }
  });

  it('opens the real windows at their instants and not a second earlier or later (fixed evaluation instants)', async () => {
    await apply(SCHEDULE_FILE);
    expect(await opener('2026-10-03 20:19:59+09')).toBe(0);
    expect(await opener('2026-10-03 20:20:00+09')).toBe(25);
    expect((await row(kamito))!.cup_window_day).toEqual((await database.execute(sql`SELECT '2026-10-03'::date AS d`))[0]!.d);
    expect(new Date(String((await row(kamito))!.cup_window_until)).toISOString()).toBe('2026-10-03T12:05:00.000Z');
    expect(await opener('2026-10-03 21:04:59+09')).toBe(0);
    expect(await opener('2026-10-03 21:05:00+09')).toBe(0);
    // The next day's window is a new grant; the day only moves forward.
    expect(await opener('2026-10-04 16:20:00+09')).toBe(25);
    expect(new Date(String((await row(kamito))!.cup_window_until)).toISOString()).toBe('2026-10-04T08:05:00.000Z');
    expect(await opener('2026-10-03 20:30:00+09')).toBe(0);
  });

  it('grants a day once, never re-opens it, and the day only moves forward', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    expect(await opener()).toBe(25);
    const before = await stored(kamito);
    expect(await opener()).toBe(0);
    expect(await stored(kamito)).toEqual(before);
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_day=cup_window_day+1 WHERE external_streamer_id=${kamito}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET cup_window_day=NULL,cup_window_until=NULL WHERE external_streamer_id=${deppy}::uuid`);
    expect(await opener()).toBe(1);
    expect((await row(deppy))!.cup_window_day).not.toBeNull();
    expect((await row(kamito))!.cup_window_day).toEqual((await database.execute(sql`SELECT (day+1) AS d FROM external_live_cup_schedule`))[0]!.d);
  });

  it('keeps larger existing demand and never hands out the one-hour event grant', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,event_until,wanted_until)
      VALUES(${deppy}::uuid,'youtube','UCPjqX0S97TTddejEXZMSNSw',now()+interval '2 hours',now()+interval '2 hours')`);
    expect(await opener()).toBe(25);
    const kept = (await row(deppy))!;
    expect(new Date(String(kept.event_until)).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect(new Date(String(kept.wanted_until)).getTime()).toBeGreaterThan(Date.now() + 110 * 60_000);
    expect(seconds(kept, 'window_for')).toBeLessThanOrEqual(44 * 60);
    const other = (await row(kamito))!;
    expect(other.event_until).toEqual(other.cup_window_until);
    expect(seconds(other, 'window_for')).toBeLessThanOrEqual(44 * 60);
  });

  it('skips freshly live rows and grants leased rows without touching their deadline', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,state,checked_at,next_check_at)
      VALUES(${kamito}::uuid,'youtube','UCgYCMluaLpERsyNXlPOvBtA','live',now(),now()+interval '20 minutes')`);
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,lease_token,lease_until,last_attempt_at,next_check_at)
      VALUES(${deppy}::uuid,'youtube','UCPjqX0S97TTddejEXZMSNSw',gen_random_uuid(),now()+interval '3 minutes',now(),now()+interval '20 minutes')`);
    expect(await opener()).toBe(24);
    const fresh = (await row(kamito))!;
    expect(fresh.cup_window_day).toBeNull();
    expect(seconds(fresh, 'due_in')).toBeGreaterThan(1100);
    const leased = (await row(deppy))!;
    expect(leased.cup_window_day).not.toBeNull();
    expect(leased.wanted_until).toEqual(leased.cup_window_until);
    expect(seconds(leased, 'due_in')).toBeGreaterThan(1100);
    // Once the evidence is older than twenty minutes the account is granted.
    await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '21 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(await opener()).toBe(1);
  });

  it('never waits on a listed row another transaction holds: the rest are granted at once, that row later, and never while freshly live', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,state,checked_at,next_check_at)
      VALUES(${kamito}::uuid,'youtube','UCgYCMluaLpERsyNXlPOvBtA','offline',now()-interval '10 minutes',now()+interval '20 minutes')`);
    await database.$client.begin(async (tx) => {
      await tx.unsafe(`UPDATE external_streamer_live_state SET state='live',checked_at=now(),revision=revision+1 WHERE external_streamer_id='${kamito}' AND platform='youtube'`);
      // The row lock is held here, uncommitted. The opener must settle before
      // this transaction ends (SKIP LOCKED), granting everyone else.
      const started = Date.now();
      expect(await opener()).toBe(24);
      expect(Date.now() - started).toBeLessThan(1500);
    });
    // Committed as freshly live: skipped by the next call, no day recorded.
    expect(await opener()).toBe(0);
    const r = (await row(kamito))!;
    expect(r.cup_window_day).toBeNull();
    expect(r.state).toBe('live');
    expect(seconds(r, 'due_in')).toBeGreaterThan(1100);
    // Once the evidence is older than twenty minutes, the next call grants it.
    await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '21 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    expect(await opener()).toBe(1);
  });

  it('runs the worker pass at once while another connection holds a listed row, then grants that row once it is released', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key) VALUES(${kamito}::uuid,'youtube','UCgYCMluaLpERsyNXlPOvBtA')`);
    await database.$client.begin(async (tx) => {
      await tx.unsafe(`SELECT 1 FROM external_streamer_live_state WHERE external_streamer_id='${kamito}' AND platform='youtube' FOR UPDATE`);
      const started = Date.now();
      await drainExternalLiveYoutube({ database });
      expect(Date.now() - started).toBeLessThan(1500);
    });
    expect(await granted()).toHaveLength(24);
    expect(await granted()).not.toContain(kamito);
    // The other due rows were claimed and checked in that same pass.
    expect(provider.youtube).toHaveBeenCalledTimes(8);
    // Released: the next pass grants the row (no deferral stands in the way) and keeps claiming.
    await drainExternalLiveYoutube({ database });
    expect(await granted()).toHaveLength(25);
    expect(provider.youtube).toHaveBeenCalledTimes(16);
  });

  it('gives the opener up inside its own deadline when the schedule is locked, and the pass still works its claims', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    expect(await opener()).toBe(25);
    const warn = vi.spyOn(log, 'warn');
    try {
      await database.$client.begin(async (tx) => {
        await tx.unsafe('LOCK TABLE external_live_cup_schedule IN ACCESS EXCLUSIVE MODE');
        const started = Date.now();
        await drainExternalLiveYoutube({ database });
        // lock_timeout 500 ms on the opener's own transaction; the claims follow at once.
        expect(Date.now() - started).toBeLessThan(2500);
      });
      expect(warn).toHaveBeenCalledWith('external live cup windows not opened this pass', expect.objectContaining({ error: expect.stringMatching(/lock timeout/) }));
      expect(provider.youtube).toHaveBeenCalledTimes(8);
      await drainExternalLiveYoutube({ database });
      expect(provider.youtube).toHaveBeenCalledTimes(16);
    } finally {
      warn.mockRestore();
    }
  });

  it('hands back the claims a pass could not start: no failure, no reservation, claimable by the next pass', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    const controller = new AbortController();
    let calls = 0;
    provider.youtube.mockImplementation((_channel: string, _state: unknown, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
      // Two checks in flight (the pass works two at a time): abort the pass now.
      if (++calls === 2) controller.abort();
    }));
    await drainExternalLiveYoutube({ database, signal: controller.signal });
    expect(calls).toBe(2);
    const after = (await database.execute(sql`SELECT count(*) FILTER (WHERE failures=1 AND lease_token IS NULL)::int AS backing_off,
      count(*) FILTER (WHERE failures=0 AND lease_token IS NULL AND next_check_at<=now())::int AS due,
      count(*) FILTER (WHERE lease_token IS NOT NULL)::int AS leased FROM external_streamer_live_state`))[0]!;
    expect(after).toEqual({ backing_off: 2, due: 23, leased: 0 });
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(8);
    provider.youtube.mockResolvedValue({ streams: [] });
    await drainExternalLiveYoutube({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(10);
  });

  it('releases the other unstarted claims in bounded time while another connection holds one of them, which keeps its lease until expiry', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    const controller = new AbortController();
    const warn = vi.spyOn(log, 'warn');
    const inFlight: string[] = [];
    let held = '';
    let lockWanted!: () => void, lockHeld!: () => void, passDone!: () => void;
    const wanted = new Promise<void>((resolve) => { lockWanted = resolve; });
    const heldOn = new Promise<void>((resolve) => { lockHeld = resolve; });
    const done = new Promise<void>((resolve) => { passDone = resolve; });
    // Another connection takes one of the claimed-but-unstarted rows and keeps it until the pass is over.
    const holder = database.$client.begin(async (tx) => {
      await wanted;
      if (held) await tx.unsafe(`SELECT 1 FROM external_streamer_live_state WHERE external_streamer_id='${held}' AND platform='youtube' FOR UPDATE`);
      lockHeld();
      await done;
    });
    provider.youtube.mockImplementation(async (channel: string, _state: unknown, { signal }: { signal: AbortSignal }) => {
      inFlight.push(channel);
      // Listen before anything can abort: a listener added after the abort never fires.
      const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      if (inFlight.length === 2) {
        try {
          const leased = await database.execute(sql`SELECT external_streamer_id FROM external_streamer_live_state WHERE lease_token IS NOT NULL
            AND NOT (account_key=ANY(string_to_array(${inFlight.join(',')}::text,','))) ORDER BY 1`);
          held = String(leased[0]!.external_streamer_id);
        } finally {
          lockWanted();
        }
        await heldOn;
        controller.abort();
      }
      await aborted;
    });
    let warned: string[] = [];
    try {
      const started = Date.now();
      await drainExternalLiveYoutube({ database, signal: controller.signal });
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      passDone();
      await holder;
      // The whole warn history, captured before the spy is restored.
      warned = warn.mock.calls.map((c) => String(c[0]));
      warn.mockRestore();
    }
    expect(warned).not.toContain('external live youtube refresh deferred for five minutes');
    const rows = (await database.execute(sql`SELECT count(*) FILTER (WHERE failures=1)::int AS backing_off,
      count(*) FILTER (WHERE lease_token IS NOT NULL)::int AS leased,
      count(*) FILTER (WHERE lease_token IS NOT NULL AND external_streamer_id=${held}::uuid AND failures=0)::int AS held_kept,
      count(*) FILTER (WHERE failures=0 AND lease_token IS NULL AND next_check_at<=now())::int AS due FROM external_streamer_live_state`))[0]!;
    expect(held).not.toBe('');
    expect(rows).toEqual({ backing_off: 2, leased: 1, held_kept: 1, due: 22 });
  });

  it('settles inside its deadline when another transaction holds an uncommitted first insert of a listed row, and grants it on the next pass', async () => {
    // NOT EXISTS cannot see an uncommitted insert, so the conflict check waits
    // on it; the opener's own 500 ms lock timeout bounds that wait (this call
    // may give up before granting the others) and the next pass grants.
    await scheduleRow('-1 minute', '44 minutes');
    const warn = vi.spyOn(log, 'warn');
    try {
      await database.$client.begin(async (tx) => {
        await tx.unsafe(`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key) VALUES('${kamito}','youtube','UCgYCMluaLpERsyNXlPOvBtA')`);
        const started = Date.now();
        await drainExternalLiveYoutube({ database });
        expect(Date.now() - started).toBeLessThan(2500);
      });
      const first = await granted();
      expect([0, 24]).toContain(first.length);
      if (first.length === 0) expect(warn).toHaveBeenCalledWith('external live cup windows not opened this pass', expect.objectContaining({ error: expect.stringMatching(/lock timeout/) }));
      await drainExternalLiveYoutube({ database });
      expect(await granted()).toHaveLength(25);
    } finally {
      warn.mockRestore();
    }
  });

  it('checks every three minutes inside the window with the real claim and finish, at most fifteen times over 45 minutes, then returns to twenty minutes', async () => {
    // The longest window the CHECK allows: 45 minutes, open since a second ago.
    await scheduleRow('-1 second', '44 minutes 59 seconds');
    expect(await opener()).toBe(25);
    // Only one listed account stays claimable; the other 24 are leased elsewhere
    // for the hour (a deferred deadline alone would be pulled back by the cadence).
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=gen_random_uuid(),lease_until=now()+interval '1 hour' WHERE external_streamer_id<>${kamito}::uuid`);
    let turns = 0;
    for (let i = 0; i < 20 && await turn(kamito, []); i++) {
      turns++;
      const r = (await row(kamito))!;
      expect(r.state).toBe('offline');
      // Back in three minutes while that check still falls inside the window;
      // the fifteenth is the last one that does, so it keeps the twenty-minute deadline.
      expect(seconds(r, 'delay')).toBeCloseTo(turns < 15 ? 180 : 1200, 0);
      expect(r.wanted_until).toEqual(r.cup_window_until);
      // Three minutes pass: every instant on the row moves back together.
      await database.execute(sql`UPDATE external_streamer_live_state SET last_attempt_at=last_attempt_at-interval '3 minutes',checked_at=checked_at-interval '3 minutes',
        next_check_at=next_check_at-interval '3 minutes',cup_window_until=cup_window_until-interval '3 minutes',
        event_until=event_until-interval '3 minutes',wanted_until=wanted_until-interval '3 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    }
    expect(turns).toBe(15);
    // The window has passed: the last finish's twenty-minute deadline stands.
    const after = (await row(kamito))!;
    expect(seconds(after, 'window_for')).toBeLessThanOrEqual(0);
    expect(seconds(after, 'due_in')).toBeGreaterThan(16 * 60);
    expect(await claimExternalLive(database, 'youtube')).toHaveLength(0);
  });

  it('keeps the lease of a check cancelled after a paid validation, so the account is claimable again only once that lease has run out, and stays within 75 units over a window', async () => {
    // The reviewer's counterexample on real rows: a known upcoming video makes
    // every check a 1-unit validation plus a 4-unit discovery (5 units). The
    // third check is cancelled at the discovery checkpoint after paying its
    // validation: handing it back would let the next 30 s wake-up re-pay.
    await scheduleRow('-1 second', '44 minutes 59 seconds');
    const [known] = await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,scheduled_start_at,expires_at,last_polled_at)
      VALUES(${kamito}::uuid,'youtube','kamitoUpcoming','Upcoming','scheduled',now()+interval '2 hours',now()+interval '1 day',now()) RETURNING id`);
    await database.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,current_stream_id,state)
      VALUES(${kamito}::uuid,'youtube','UCgYCMluaLpERsyNXlPOvBtA',${String(known!.id)}::uuid,'offline')`);
    expect(await opener()).toBe(25);
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=gen_random_uuid(),lease_until=now()+interval '1 hour' WHERE external_streamer_id<>${kamito}::uuid`);
    const upcoming: PlatformStream = { ...live('kamitoUpcoming'), status: 'scheduled', actualStartAt: null, scheduledStartAt: new Date(Date.now() + 7_200_000) };
    let cancelAtDiscovery = false;
    let controller = new AbortController();
    provider.known.mockImplementation(async () => { if (cancelAtDiscovery) controller.abort(); return [upcoming]; });
    provider.youtube.mockResolvedValue({ streams: [upcoming] });
    const units = async () => Number((await database.execute(sql`SELECT COALESCE(sum(units_reserved),0)::int AS n FROM youtube_live_refresh_budget`))[0]!.n);
    const shift = () => database.execute(sql`UPDATE external_streamer_live_state SET last_attempt_at=last_attempt_at-interval '3 minutes',checked_at=checked_at-interval '3 minutes',
      next_check_at=next_check_at-interval '3 minutes',cup_window_until=cup_window_until-interval '3 minutes',lease_until=lease_until-interval '3 minutes',
      event_until=event_until-interval '3 minutes',wanted_until=wanted_until-interval '3 minutes' WHERE external_streamer_id=${kamito}::uuid`);
    let turns = 0;
    for (let i = 0; i < 20; i++) {
      const validations = provider.known.mock.calls.length;
      cancelAtDiscovery = i === 2;
      controller = new AbortController();
      await drainExternalLiveYoutube({ database, signal: controller.signal });
      if (provider.known.mock.calls.length === validations) break;
      turns++;
      const r = (await row(kamito))!;
      if (i === 2) {
        // Paid (1 unit) and cancelled: no finish, no failure, the lease kept for the cadence's 3 minutes.
        expect(r.failures).toBe(0);
        expect(r.lease_token).not.toBeNull();
        expect(Number((await database.execute(sql`SELECT extract(epoch FROM (lease_until-last_attempt_at))::float AS n FROM external_streamer_live_state WHERE external_streamer_id=${kamito}::uuid`))[0]!.n)).toBeCloseTo(180, 0);
        expect(await claimExternalLive(database, 'youtube')).toHaveLength(0);
        expect(await units()).toBe(2 * 5 + 1);
      } else {
        expect(r.lease_token).toBeNull();
      }
      await shift();
    }
    expect(turns).toBe(15);
    expect(provider.known).toHaveBeenCalledTimes(15);
    expect(provider.youtube).toHaveBeenCalledTimes(14);
    expect(await units()).toBe(14 * 5 + 1);
    expect(await units()).toBeLessThanOrEqual(75);
    expect(seconds((await row(kamito))!, 'window_for')).toBeLessThanOrEqual(0);
  });

  it('stops an account once it is found live', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    expect(await opener()).toBe(25);
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=gen_random_uuid(),lease_until=now()+interval '1 hour' WHERE external_streamer_id<>${kamito}::uuid`);
    expect(await turn(kamito, [live('kamitoLive1')])).toBe(true);
    const found = (await row(kamito))!;
    expect(found.state).toBe('live');
    expect(seconds(found, 'delay')).toBeGreaterThanOrEqual(1200);
    expect(await opener()).toBe(0);
    expect(await turn(kamito, [])).toBe(false);
  });

  it('is the worker’s own YouTube pass: open, then claim eight listed accounts per pass on the event lane', async () => {
    await scheduleRow('-1 minute', '44 minutes');
    await drainExternalLiveYoutube({ database });
    expect(await granted()).toHaveLength(25);
    expect(provider.youtube).toHaveBeenCalledTimes(8);
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(32);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget WHERE platform='youtube'`)).toHaveLength(0);
    await drainExternalLiveYoutube({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(16);
    // 8, 8, 8 and 1 over four passes.
    await drainExternalLiveYoutube({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(24);
    await drainExternalLiveYoutube({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(25);
    expect((await database.execute(sql`SELECT count(*)::int AS n FROM external_streamer_live_state WHERE state='offline' AND next_check_at>now()+interval '2 minutes'`))[0]!.n).toBe(25);
  });
});

describe('the web hint on the schedule', () => {
  it('answers none before the window, opened inside (and on replay), live for a live account, closed after, and none on an unscheduled day', async () => {
    expect(await cupStart(kamito)).toBe('none');
    await scheduleRow('10 minutes', '55 minutes');
    expect(await cupStart(kamito)).toBe('none');
    await database.execute(sql`DELETE FROM external_live_cup_schedule`);
    await scheduleRow('-1 minute', '44 minutes');
    expect((await requestExternalLiveInterest(deppy, 'youtube', database, { kind: 'cup-start' }))?.early).toBe('opened');
    const before = await stored(deppy);
    expect(await cupStart(deppy, ['ichinose-uruha'])).toBe('opened');
    expect(await stored(deppy)).toEqual(before);
    expect(seconds((await row(deppy))!, 'window_for')).toBeLessThanOrEqual(44 * 60);
    // Only Kamito stays claimable (the others are leased elsewhere for the hour).
    await database.execute(sql`UPDATE external_streamer_live_state SET lease_token=gen_random_uuid(),lease_until=now()+interval '1 hour' WHERE external_streamer_id<>${kamito}::uuid`);
    expect(await cupStart(kamito)).toBe('opened');
    // An approved identity outside the 25 (SHAKA's tile defaults to Twitch; a
    // viewer can still switch it to YouTube) is never granted a window, so the
    // hint cannot widen the 25-account bound. It keeps the ordinary floor.
    const shakaBefore = await stored(shaka);
    expect(await cupStart(shaka)).toBe('ignored');
    expect(await stored(shaka)).toEqual(shakaBefore);
    expect(await granted()).not.toContain(shaka);
    expect(await turn(kamito, [live('kamitoLive1')])).toBe(true);
    expect(await cupStart(kamito)).toBe('live');
    await database.execute(sql`UPDATE external_live_cup_schedule SET closes_at=now()-interval '1 second'`);
    expect(await cupStart(deppy)).toBe('closed');
    expect(await cupStart(shaka)).toBe('closed');
  });
});

describe('privileges', () => {
  it('keeps both tables private and the functions out of restricted hands', async () => {
    for (const table of ['external_live_cup_schedule', 'external_live_cup_account']) {
      expect((await database.execute(sql`SELECT relrowsecurity FROM pg_class WHERE oid=${`public.${table}`}::regclass`))[0]!.relrowsecurity).toBe(true);
      for (const role of ['anon', 'authenticated', 'grok_second_pass', 'cursor_batch_reviewer'])
        expect((await database.execute(sql`SELECT has_table_privilege(${role}::text,${`public.${table}`}::text,'SELECT') AS ok`))[0]!.ok).toBe(false);
    }
    for (const role of ['anon', 'authenticated', 'grok_second_pass', 'cursor_batch_reviewer']) {
      for (const call of [`SELECT public.open_external_live_cup_windows()`, `SELECT public.request_external_live_cup_start('${kamito}','youtube',ARRAY['yakumo-beni'],'x')`]) {
        await expect(database.$client.begin(async (tx) => { await tx.unsafe(`SET LOCAL ROLE ${role}`); await tx.unsafe(call); })).rejects.toMatchObject({ code: '42501' });
      }
    }
  });
});

describe('a database that never received 0118', () => {
  it('makes the worker wrapper answer null and the YouTube pass carry on', async () => {
    preDatabase = createDb(dbUrl(preName), { max: 2 });
    await provision(preName, preDatabase, BASE_FILES);
    await seed(preDatabase);
    expect(await openScheduledCupWindows(preDatabase)).toBeNull();
    await drainExternalLiveYoutube({ database: preDatabase });
    expect(provider.youtube).not.toHaveBeenCalled();
    // A due, wanted account is still worked: the missing opener costs the pass nothing.
    await preDatabase.execute(sql`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,wanted_until)
      VALUES(${kamito}::uuid,'youtube','UCgYCMluaLpERsyNXlPOvBtA',now()+interval '1 hour')`);
    await drainExternalLiveYoutube({ database: preDatabase });
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect((await row(kamito, preDatabase))!.state).toBe('offline');
    expect(await openScheduledCupWindows(database)).toEqual({ granted: 0, open: false });
    await scheduleRow('-1 minute', '44 minutes');
    expect(await openScheduledCupWindows(database)).toEqual({ granted: 25, open: true });
    expect(await openScheduledCupWindows(database)).toEqual({ granted: 0, open: true });
  });
});
