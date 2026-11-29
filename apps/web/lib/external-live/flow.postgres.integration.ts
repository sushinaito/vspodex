import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getStreamCollaborators } from '../collaborators/queries';
import { getExternalCollaboratorCandidates, getLiveGuestCandidates } from '@/lib/streams/multi-view-suggest';
import { guestCandidates } from '@/app/[locale]/watch/[platform]/[videoId]/_multi-view/model';
import { CollaboratorChips } from '@/app/[locale]/watch/[platform]/[videoId]/_collaborator-chips';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import {
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  it,
  expect,
  vi,
} from 'vitest';
import {
  createDb,
  sql,
  claimExternalLive,
  finishExternalLive,
  requestExternalLive,
  admitExternalTwitch,
  reserveExternalTwitch,
} from '@tsukimi/db';
import { TwitchAdapter, type PlatformStream } from '@tsukimi/platform';
import { getExternalLive as readExternalLive, requestExternalLiveInterest } from './queries';
// Fixture helper: explicit admission followed by the read-only snapshot.
async function getExternalLive(id: string, platform: string, dbi: Parameters<typeof readExternalLive>[2], request = false) {
  if (request) await requestExternalLiveInterest(id,platform,dbi);
  return readExternalLive(id,platform,dbi);
}
import { log } from '../../../worker/src/lib/log';
import { drainExternalLive } from '../../../worker/src/lib/external-live-drain';
import { refreshExternalHistory, resetExternalHistoryRefresh } from '../../../worker/src/lib/external-history-refresh';
import { resetYoutubeLiveRefreshBudget } from '../../../worker/src/lib/youtube-live-refresh-budget';

const chipDb = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('@tsukimi/db', async original => ({ ...await original<object>(), getDb: () => ({ execute: chipDb.execute }) }));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: unknown) => fn }));
vi.mock('@/lib/streams/collab', async original => ({
  ...await original<object>(), loadCollabLookup: async () => ({ channels: [] }),
}));
vi.mock('next/link', () => ({ default: (props: { href: string; children: unknown; prefetch?: boolean }) => {
  const clean = { ...props }; delete clean.prefetch;
  return createElement('a', clean);
} }));
const provider = vi.hoisted(() => ({
  twitch: vi.fn(),
  archives: vi.fn(),
  youtube: vi.fn(),
  known: vi.fn(),
  quota: vi.fn(),
}));
vi.mock('@tsukimi/platform', async (original) => ({
  ...(await original<object>()),
  twitchAdapter: {
    fetchLiveByAccounts: provider.twitch,
    fetchArchivesByAccount: provider.archives,
  },
  // Discovery reads only streams: fetchUploadStreams for a UC id (worker request
  // cadence R2), fetchChannelSnapshot with CHANNEL_META_REFRESH_MS=0. One spy backs both.
  youtubeAdapter: {
    fetchChannelSnapshot: provider.youtube,
    fetchUploadStreams: provider.youtube,
    fetchStreamsByVideoIds: provider.known,
  },
}));
vi.mock('../../../worker/src/lib/quota', () => ({
  getQuotaSnapshot: provider.quota,
}));

const twitchBudgetMigration = new URL('../../../../packages/db/migrations/0102_external_twitch_budget.sql', import.meta.url);
async function applyTwitchBudget() {
  await database.$client.begin(tx => tx.unsafe(readFileSync(twitchBudgetMigration,'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
}
const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit disposable PostgreSQL URL required');
const url = new URL(raw);
if (
  !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
  !['tsukimi_pr_test', 'vspodex_external_test'].includes(url.pathname.slice(1))
)
  throw new Error('Refusing non-test database');
const name = `vspodex_external_spec_${process.pid}`;
/** `vitest.postgres-0118.config.ts` runs this whole suite again with migration
 * 0118 installed (the 3-minute cadence function, the scheduled opener and the
 * schedule-based hint), so every flow, cap and cadence here is also proven
 * post-0118; the scheduled-window cases at the end run only then. */
const POST_0118 = process.env.TSUKIMI_FLOW_POST_0118 === '1';
const migrationText = (file: string) => readFileSync(new URL('../../../../packages/db/migrations/' + file, import.meta.url), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const admin = postgres(raw, { max: 1, prepare: false });
url.pathname = `/${name}`;
const database = createDb(url.toString(), { max: 8 });
const person = '11111111-1111-4111-8111-111111111111';
const host = '22222222-2222-4222-8222-222222222222';
const channel = '33333333-3333-4333-8333-333333333333';
function live(videoId = 'ABCDEFGHIJK', ago = 60_000): PlatformStream {
  return {
    platformVideoId: videoId,
    title: 'Fixture live',
    description: null,
    thumbnailUrl: null,
    status: 'live',
    actualStartAt: new Date(Date.now() - ago),
    actualEndAt: null,
    scheduledStartAt: null,
    concurrentViewers: 1,
    isMembersOnly: false,
    hasArchive: false,
    gameNameRaw: null,
  };
}
beforeAll(async () => {
  chipDb.execute.mockImplementation(statement => database.execute(statement));
  await admin.unsafe(
    `DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF; END $$;`,
  );
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.unsafe(`ALTER DATABASE ${name} SET timezone TO 'UTC'`);
  await database.$client.unsafe(`
    CREATE TYPE platform AS ENUM ('youtube','twitch');
    CREATE TYPE stream_status AS ENUM ('scheduled','live','ended');
    CREATE TYPE review_status AS ENUM ('pending','approved','rejected');
    CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status review_status);
    CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,status stream_status,is_hidden boolean,actual_start_at timestamptz,scheduled_start_at timestamptz,actual_end_at timestamptz);
    CREATE TABLE external_streamer(id uuid PRIMARY KEY,review_status review_status,platform text,platform_channel_id text,platform_handle text,channel_url text,
      secondary_platform text,secondary_channel_id text,secondary_handle text,secondary_channel_url text,display_name text,raw_name text,avatar_url text,
      aliases text[] NOT NULL DEFAULT '{}',updated_at timestamptz DEFAULT now());
    CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used integer,calls_count integer,updated_at timestamptz DEFAULT now(),PRIMARY KEY(usage_date,api_key_suffix));
    CREATE TABLE external_stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),external_streamer_id uuid,platform platform,platform_video_id text,
      title text,description text,thumbnail_url text,status stream_status,scheduled_start_at timestamptz,actual_start_at timestamptz,actual_end_at timestamptz,
      detected_via_stream_id uuid,expires_at timestamptz,last_polled_at timestamptz,updated_at timestamptz DEFAULT now(),created_at timestamptz DEFAULT now(),UNIQUE(platform,platform_video_id));
    CREATE TABLE stream_collaborator(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,external_streamer_id uuid,review_status review_status,
      raw_name text,confidence real DEFAULT 1,created_at timestamptz DEFAULT now(),matched_channel_id uuid);
    ALTER TABLE channel ADD COLUMN slug text DEFAULT 'fixture',ADD COLUMN display_name text DEFAULT 'Fixture host',ADD COLUMN avatar_url text;
    ALTER TABLE stream ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN platform platform DEFAULT 'youtube',ADD COLUMN platform_video_id text;
    CREATE TABLE stream_event_stream(stream_id uuid,event_id uuid);
    ALTER TABLE stream ADD COLUMN title text, ADD COLUMN description text;
    CREATE TABLE stream_classification(stream_id uuid);
    CREATE TABLE channel_platform_link(channel_id uuid,platform text,platform_handle text);
  `);
  await database.$client.begin((tx) =>
    tx.unsafe(
      readFileSync(
        new URL(
          '../../../../packages/db/migrations/0080_external_live_destinations.sql',
          import.meta.url,
        ),
        'utf8',
      ).replace(/^(BEGIN|COMMIT);$/gm, ''),
    ),
  );
  await database.$client.begin((tx) =>
    tx.unsafe(
      readFileSync(
        new URL(
          '../../../../packages/db/migrations/0081_external_live_preserve_pending_refresh.sql',
          import.meta.url,
        ),
        'utf8',
      ).replace(/^(BEGIN|COMMIT);$/gm, ''),
    ),
  );
  await database.$client.begin((tx) =>
    tx.unsafe(
      readFileSync(
        new URL(
          '../../../../packages/db/migrations/0071_youtube_live_refresh_budget.sql',
          import.meta.url,
        ),
        'utf8',
      ).replace(/^(BEGIN|COMMIT);$/gm, ''),
    ),
  );
  await database.$client.begin((tx) => tx.unsafe(readFileSync(new URL(
    '../../../../packages/db/migrations/0082_youtube_live_refresh_budget_5000.sql', import.meta.url,
  ), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')));
  await database.$client.begin(tx => tx.unsafe(readFileSync(new URL(
    '../../../../packages/db/migrations/0083_external_live_pending_archives.sql', import.meta.url,
  ), 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '')));
  // 0117 (CR Cup cup-start window) rides along: its columns and cadence
  // trigger must leave every existing flow, cap and cadence here unchanged.
  for (const file of ['0076_watch_youtube_status.sql','0079_watch_youtube_video_status.sql','0084_external_refresh_viewer_budget.sql','0085_external_live_interest.sql','0101_external_live_start_window.sql','0117_external_live_cup_start.sql'])
    await database.$client.begin(tx => tx.unsafe(readFileSync(new URL('../../../../packages/db/migrations/'+file, import.meta.url),'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
  if (POST_0118) {
    // The production file as is, foreign key included: its 25 listed
    // identities exist first (the per-test truncate removes them again).
    const sql0118 = migrationText('0118_external_live_cup_schedule.sql');
    const listed = [...sql0118.match(/INSERT INTO public\.external_live_cup_account[\s\S]*?;/)![0].matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]!);
    await database.$client.unsafe(`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,display_name,raw_name)
      VALUES ${listed.map((id, i) => `('${id}','approved','youtube','UClisted${i}','Listed','listed')`).join(',')} ON CONFLICT(id) DO NOTHING`);
    await database.$client.begin((tx) => tx.unsafe(sql0118));
  }
  await applyTwitchBudget();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await database.$client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
});
beforeEach(async () => {
  await database.$client.begin(tx=>tx.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0085_external_live_interest.sql', import.meta.url),'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
  await database.$client.begin(tx=>tx.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0101_external_live_start_window.sql', import.meta.url),'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
  await applyTwitchBudget();
  await database.execute(sql`TRUNCATE external_twitch_archive_budget`);
  vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
  resetYoutubeLiveRefreshBudget();
  resetExternalHistoryRefresh();
  for (const mock of Object.values(provider)) mock.mockReset();
  provider.quota.mockResolvedValue({ mode: 'normal', pct: 0.5 });
  await database.execute(sql`TRUNCATE youtube_live_refresh_budget,external_refresh_viewer_budget`);
  await database.$client
    .unsafe(`TRUNCATE stream_collaborator,external_streamer_live_state,external_stream,external_streamer,stream,channel CASCADE;
    UPDATE external_live_control SET enabled=true,twitch_day=current_date,twitch_requests=0;
    INSERT INTO channel(id,is_active,review_status) VALUES ('${channel}',true,'approved');
    INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at,scheduled_start_at,actual_end_at) VALUES ('${host}','${channel}','live',false,now()-interval '1 minute',NULL,NULL);
    INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,channel_url,secondary_platform,secondary_channel_id,secondary_handle,secondary_channel_url,display_name,raw_name)
    VALUES('${person}','approved','youtube','UCfixture','fixture','https://www.youtube.com/@fixture','twitch','99','fixture','https://www.twitch.tv/fixture','Fixture','fixture');
  `);
  // Post-0118: the fixture identity is the one listed account (the truncate
  // cascaded through the account list); tests shape the schedule they need.
  if (POST_0118) await database.$client.unsafe(`INSERT INTO external_live_cup_account VALUES('${person}') ON CONFLICT DO NOTHING; DELETE FROM external_live_cup_schedule;`);
});

describe.runIf(POST_0118)('a scheduled CR Cup window with 0118 installed', () => {
  /** Today's window, open since a minute ago (its start kept on today's JST day). */
  const scheduleNow = () => database.execute(sql`INSERT INTO external_live_cup_schedule(day,opens_at,closes_at)
    SELECT (o AT TIME ZONE 'Asia/Tokyo')::date,o,now()+interval '44 minutes'
    FROM (SELECT GREATEST(now()-interval '1 minute',date_trunc('day',now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo') AS o) s
    ON CONFLICT(day) DO UPDATE SET opens_at=EXCLUDED.opens_at,closes_at=EXCLUDED.closes_at`);
  const opener = async () => Number((await database.execute(sql`SELECT public.open_external_live_cup_windows() AS n`))[0]!.n);
  const state = async () => (await database.execute(sql`SELECT failures,viewer_only,extract(epoch FROM (next_check_at-last_attempt_at))::float AS delay,
    wanted_until=cup_window_until AS window_demand FROM external_streamer_live_state q,LATERAL (SELECT false AS viewer_only) v WHERE platform='youtube'`))[0]!;
  async function check(result: Parameters<typeof finishExternalLive>[2]) {
    const claim = (await claimExternalLive(database, 'youtube'))[0]!;
    await finishExternalLive(database, claim, result);
    return claim;
  }

  it('keeps the earlier 0101 host-start deadline under a scheduled window (LEAST), and the 3-minute cadence once the host window has passed', async () => {
    await scheduleNow();
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    expect(await opener()).toBe(1);
    // The host started a minute ago: 0101's 30-second deadline is the earlier
    // one and stands. That work is 0101's own authorization, outside the
    // scheduled path's 15-checks-per-account bound.
    await check({ streams: [], observedAt: new Date() });
    expect(Number((await state()).delay)).toBeCloseTo(30, 0);
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '11 minutes' WHERE id=${host}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await check({ streams: [], observedAt: new Date() });
    expect(Number((await state()).delay)).toBeCloseTo(180, 0);
  });

  it('restores the window demand a viewer claim finishing after the grant would cut, and comes back in three minutes on the event lane', async () => {
    await scheduleNow();
    await requestExternalLiveInterest(person, 'youtube', database);
    const claim = (await claimExternalLive(database, 'youtube'))[0]!;
    expect(claim.viewer_only).toBe(true);
    expect(await opener()).toBe(1);
    await finishExternalLive(database, claim, { streams: [], observedAt: new Date() });
    const after = await state();
    expect(after.window_demand).toBe(true);
    expect(Number(after.delay)).toBeCloseTo(180, 0);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    expect((await claimExternalLive(database, 'youtube'))[0]!.viewer_only).toBe(false);
  });

  it('never pulls a backing-off row inside the window, and returns it to the cadence once a check succeeds', async () => {
    await scheduleNow();
    expect(await opener()).toBe(1);
    await check({ unavailable: true });
    const denied = await state();
    expect(denied.failures).toBe(1);
    expect(Number(denied.delay)).toBeGreaterThanOrEqual(1200);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await check({ streams: [], observedAt: new Date() });
    const recovered = await state();
    expect(recovered.failures).toBe(0);
    expect(Number(recovered.delay)).toBeCloseTo(180, 0);
  });
});

describe('collaborator host-start window', () => {
  async function link() {
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,raw_name)
      VALUES(${host}::uuid,${person}::uuid,'approved','Fixture')`);
  }
  async function deadline(platform: string) {
    return (await database.execute(sql`SELECT extract(epoch FROM (next_check_at-last_attempt_at))::float AS delay,
      next_check_at,failures FROM external_streamer_live_state WHERE platform=${platform}`))[0]!;
  }

  it('brings an already-offline collaborator forward when the host goes live', async () => {
    await database.execute(sql`UPDATE stream SET status='scheduled',actual_start_at=NULL WHERE id=${host}::uuid`);
    await link();
    await requestExternalLive(database,person);
    await database.execute(sql`UPDATE external_streamer_live_state SET state='offline',checked_at=now()-interval '45 seconds',
      last_attempt_at=now()-interval '45 seconds',next_check_at=now()+interval '20 minutes'`);
    await database.execute(sql`UPDATE stream SET status='live',actual_start_at=now() WHERE id=${host}::uuid`);
    expect(await claimExternalLive(database,'youtube')).toHaveLength(1);
    expect(await claimExternalLive(database,'twitch')).toHaveLength(1);
  });

  it.each(['missing','old'] as const)('advances both platforms when only a %s actual start is corrected',async previous=>{
    await database.execute(sql`UPDATE stream SET actual_start_at=${previous==='missing' ? null : new Date(Date.now()-11*60_000).toISOString()}::timestamptz`);
    await link();
    for(const platform of ['youtube','twitch'] as const) {
      await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[],observedAt:new Date()});
      expect(Number((await deadline(platform)).delay)).toBeGreaterThanOrEqual(1200);
    }
    // Ingestion may fill in the start after the live status was already saved.
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '2 minutes' WHERE id=${host}::uuid`);
    for(const platform of ['youtube','twitch'] as const) {
      expect(Number((await deadline(platform)).delay)).toBeCloseTo(30,0);
      expect(await claimExternalLive(database,platform)).toHaveLength(0);
    }
  });

  it.each(['missing','old','future','unchanged'] as const)('does not renew interest for an ineligible or %s start correction',async correction=>{
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '11 minutes'`);
    await link();
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
    const before=await database.execute(sql`SELECT next_check_at,event_until FROM external_streamer_live_state WHERE platform='youtube'`);
    if(correction==='missing') await database.execute(sql`UPDATE stream SET actual_start_at=NULL`);
    else if(correction==='old') await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '12 minutes'`);
    else if(correction==='future') await database.execute(sql`UPDATE stream SET actual_start_at=now()+interval '1 minute'`);
    else await database.execute(sql`UPDATE stream SET actual_start_at=actual_start_at`);
    expect(await database.execute(sql`SELECT next_check_at,event_until FROM external_streamer_live_state WHERE platform='youtube'`)).toEqual(before);
  });

  it('preserves both platforms failure backoff when the actual start is corrected',async()=>{
    await database.execute(sql`UPDATE stream SET actual_start_at=NULL`);
    await link();
    for(const platform of ['youtube','twitch'] as const)
      await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{unavailable:true});
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '2 minutes'`);
    for(const platform of ['youtube','twitch'] as const) {
      expect(Number((await deadline(platform)).delay)).toBeGreaterThanOrEqual(1200);
      expect((await deadline(platform)).failures).toBe(1);
      expect(await claimExternalLive(database,platform)).toHaveLength(0);
    }
  });

  it.each([
    ['youtube',false],['youtube',true],['twitch',false],['twitch',true],
  ] as const)('keeps %s ended observations on the startup cadence (in-flight=%s)',async(platform,inFlight)=>{
    await link();
    await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[live()],observedAt:new Date()});
    let pending;
    if(inFlight) {
      await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform=${platform}`);
      pending=(await claimExternalLive(database,platform))[0]!;
    }
    await database.execute(sql`UPDATE external_stream SET status='ended',actual_end_at=now(),last_polled_at=now()
      WHERE id=(SELECT current_stream_id FROM external_streamer_live_state WHERE platform=${platform})`);
    const after=await deadline(platform);
    expect(Number(after.delay)).toBeCloseTo(30,0);
    expect((await readExternalLive(person,platform,database))?.state).toBe('offline');
    if(pending) {
      expect(await finishExternalLive(database,pending,{streams:[live()],observedAt:new Date()})).toBe(false);
      expect((await deadline(platform)).next_check_at).toEqual(after.next_check_at);
      expect((await database.execute(sql`SELECT lease_token FROM external_streamer_live_state WHERE platform=${platform}`))[0]!.lease_token).toBeNull();
    }
    expect(await claimExternalLive(database,platform)).toHaveLength(0);
  });

  it.each(['expired','boundary','failure'] as const)('retains %s recovery rules after an ended observation',async condition=>{
    await link();
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[live()],observedAt:new Date()});
    if(condition==='failure') {
      await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
      await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{unavailable:true});
    } else {
      await database.execute(sql`UPDATE stream SET actual_start_at=now()-${condition==='expired' ? '11 minutes' : '9 minutes 45 seconds'}::interval`);
    }
    const before=await deadline('youtube');
    await database.execute(sql`UPDATE external_stream SET status='ended',actual_end_at=now(),last_polled_at=now()
      WHERE id=(SELECT current_stream_id FROM external_streamer_live_state WHERE platform='youtube')`);
    if(condition==='failure') {
      expect(await deadline('youtube')).toEqual(before);
    } else {
      const [row]=await database.execute(sql`SELECT extract(epoch FROM(next_check_at-now()))::float AS remaining
        FROM external_streamer_live_state WHERE platform='youtube'`);
      expect(Number(row!.remaining)).toBeGreaterThan(119);
      expect(Number(row!.remaining)).toBeLessThanOrEqual(120);
    }
  });

  it.each(['youtube','twitch'] as const)('keeps %s offline/live/scheduled checks at thirty seconds only inside the host window', async platform => {
    await link();
    const scheduled = {...live(),status:'scheduled' as const,actualStartAt:null,scheduledStartAt:new Date(Date.now()+60_000)};
    for (const streams of [[],[scheduled],[live()]]) {
      await database.execute(sql`UPDATE external_streamer_live_state SET state='offline',next_check_at=now() WHERE platform=${platform}`);
      const claim=(await claimExternalLive(database,platform))[0]!;
      await finishExternalLive(database,claim,{streams,observedAt:new Date()});
      expect(Number((await deadline(platform)).delay)).toBeCloseTo(30,0);
      expect(await claimExternalLive(database,platform)).toHaveLength(0);
    }
    // Move the original start across the boundary; do not renew it from a request.
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '10 minutes' WHERE id=${host}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform=${platform}`);
    await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[],observedAt:new Date()});
    expect(Number((await deadline(platform)).delay)).toBeGreaterThanOrEqual(1200);
  });

  it('replays Kinako offline → newly live through the worker, host binding and watch readers', async () => {
    await link();
    await database.execute(sql`UPDATE external_streamer_live_state SET state='offline'`);
    provider.twitch.mockResolvedValue([]);
    provider.youtube.mockResolvedValue({streams:[]});
    await drainExternalLive({database});
    expect(Number((await deadline('youtube')).delay)).toBeCloseTo(30,0);
    expect((await readExternalLive(person,'youtube',database))?.state).toBe('offline');
    // Simulate the next persisted deadline becoming due, without changing host age.
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    provider.youtube.mockResolvedValue({streams:[live('I04Ccrqdp3M')]});
    await drainExternalLive({database});
    expect(provider.youtube).toHaveBeenCalledTimes(2);
    expect((await readExternalLive(person,'youtube',database))?.broadcast?.videoId).toBe('I04Ccrqdp3M');
    const bound=await database.execute(sql`SELECT b.platform_video_id FROM stream_collaborator sc
      JOIN external_stream b ON b.id=sc.external_youtube_stream_id WHERE sc.stream_id=${host}::uuid`);
    expect(bound).toEqual([{platform_video_id:'I04Ccrqdp3M'}]);
    const chips=await getStreamCollaborators(host,{persistedOnly:true});
    expect(chips.some(c=>c.external?.id===person && c.external.activeStream?.status==='live'
      && c.external.activeStream.platformVideoId==='I04Ccrqdp3M')).toBe(true);
  });

  it.each(['old','future','missing','ended','hidden','inactive','rejected-channel','rejected-collaborator'])(
    'does not accelerate an ineligible %s host',async condition=>{
      await link();
      if(condition==='old') await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '11 minutes'`);
      if(condition==='future') await database.execute(sql`UPDATE stream SET actual_start_at=now()+interval '1 minute'`);
      if(condition==='missing') await database.execute(sql`UPDATE stream SET actual_start_at=NULL`);
      if(condition==='ended') await database.execute(sql`UPDATE stream SET status='ended'`);
      if(condition==='hidden') await database.execute(sql`UPDATE stream SET is_hidden=true`);
      if(condition==='inactive') await database.execute(sql`UPDATE channel SET is_active=false`);
      if(condition==='rejected-channel') await database.execute(sql`UPDATE channel SET review_status='rejected'`);
      if(condition==='rejected-collaborator') await database.execute(sql`UPDATE stream_collaborator SET review_status='rejected'`);
      await database.execute(sql`UPDATE external_streamer_live_state SET state='offline',next_check_at=now()`);
      await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
      expect(Number((await deadline('youtube')).delay)).toBeGreaterThanOrEqual(1200);
    },
  );

  it('does not schedule another fast check past the exact ten-minute boundary',async()=>{
    await link();
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '9 minutes 45 seconds'`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
    expect(Number((await deadline('youtube')).delay)).toBeGreaterThanOrEqual(1200);
  });

  it('coalesces repeated events/viewers and overlapping hosts without restarting their clocks',async()=>{
    await link();
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
    const before=await deadline('youtube');
    await requestExternalLive(database,person);
    await requestExternalLiveInterest(person,'youtube',database);
    expect((await deadline('youtube')).next_check_at).toEqual(before.next_check_at);
    expect(await claimExternalLive(database,'youtube')).toHaveLength(0);
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '11 minutes'`);
    const second='22222222-2222-4222-8222-222222222224';
    await database.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at)
      VALUES(${second}::uuid,${channel}::uuid,'live',false,now()-interval '5 minutes')`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
      VALUES(${second}::uuid,${person}::uuid,'approved')`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    const claims=await claimExternalLive(database,'youtube');
    expect(claims).toHaveLength(1);
    await finishExternalLive(database,claims[0]!,{streams:[],observedAt:new Date()});
    expect(Number((await deadline('youtube')).delay)).toBeCloseTo(30,0);
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '11 minutes' WHERE id=${second}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
    expect(Number((await deadline('youtube')).delay)).toBeGreaterThanOrEqual(1200);
  });

  it.each(['provider','budget'] as const)('retains twenty-minute %s backoff during the fast window',async failure=>{
    await link();
    provider.twitch.mockResolvedValue([]);
    if(failure==='provider') provider.youtube.mockRejectedValue(new Error('Fixture unavailable'));
    else provider.quota.mockResolvedValue({mode:'stop',pct:0.96});
    await drainExternalLive({database});
    expect(Number((await deadline('youtube')).delay)).toBeGreaterThanOrEqual(1200);
    expect((await deadline('youtube')).failures).toBe(1);
    await requestExternalLive(database,person);
    expect(await claimExternalLive(database,'youtube')).toHaveLength(0);
    if(failure==='budget') expect(provider.youtube).not.toHaveBeenCalled();
  });
});

describe('permanent external destinations through real PostgreSQL', () => {
  it('merges Hendy into one two-platform identity without losing broadcast bindings or resetting quota', async () => {
    const keep = '49353007-e164-40a0-bd99-3444e75469a2';
    const remove = '53e04f87-4875-40a1-ad29-b064ed39f33f';
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,raw_name,aliases)
      VALUES(${keep}::uuid,'approved','youtube','UCOJJ_zlt10fZqZLbGyxJUPA','TONAHENDY','tonahendy',ARRAY['山P','hendy']),
      (${remove}::uuid,'approved','twitch','510453927','tonakaito_hendy','tonakaito_hendy',ARRAY['山P','ヘンディー'])`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,raw_name)
      VALUES(${host}::uuid,${remove}::uuid,'approved','山P')`);
    const rows = await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,status,
      actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
      VALUES(${remove}::uuid,'twitch','2876437094','live',now()-interval '1 minute',${host}::uuid,now()+interval '36 hours',now()) RETURNING id`);
    await database.execute(sql`UPDATE external_streamer_live_state SET broadcast_id='316525443955',archive_pending=false WHERE external_streamer_id=${remove}::uuid`);
    await database.execute(sql`UPDATE external_live_control SET twitch_requests=200`);
    const repair = readFileSync(new URL('../../../../scripts/ops/merge-hendy-identity-2026-09-17.sql', import.meta.url), 'utf8')
      .replace(/^(BEGIN|COMMIT);$/gm, '');
    await database.$client.begin(tx => tx.unsafe(repair));
    expect(await database.execute(sql`SELECT 1 FROM external_streamer WHERE id=${remove}::uuid`)).toHaveLength(0);
    expect(await database.execute(sql`SELECT platform,account_key FROM external_live_accounts(${keep}::uuid) ORDER BY platform`))
      .toEqual([{ platform: 'twitch', account_key: '510453927' }, { platform: 'youtube', account_key: 'UCOJJ_zlt10fZqZLbGyxJUPA' }]);
    expect((await database.execute(sql`SELECT external_streamer_id,external_twitch_stream_id FROM stream_collaborator`))[0])
      .toMatchObject({ external_streamer_id: keep, external_twitch_stream_id: rows[0]!.id });
    expect((await database.execute(sql`SELECT external_streamer_id,status FROM external_stream WHERE id=${rows[0]!.id}::uuid`))[0])
      .toMatchObject({ external_streamer_id: keep, status: 'live' });
    const state = await database.execute(sql`SELECT platform,current_stream_id,broadcast_id,state,revision FROM external_streamer_live_state ORDER BY platform`);
    expect(state[0]).toMatchObject({platform:'twitch',current_stream_id:rows[0]!.id,broadcast_id:'316525443955',state:'live'});
    expect(state).toHaveLength(2);
    await database.$client.begin(tx => tx.unsafe(repair));
    expect(await database.execute(sql`SELECT platform,current_stream_id,broadcast_id,state,revision FROM external_streamer_live_state ORDER BY platform`)).toEqual(state);
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]?.twitch_requests).toBe(200);
  });
  it.each([false, true])('keeps an ongoing Twitch archive LIVE through resolver refresh (pending recovery: %s) and ends it only after Helix goes offline', async (pendingRecovery) => {
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
      VALUES(${host}::uuid,${person}::uuid,'approved')`);
    const broadcast = { ...live('316525443955'), broadcastId: '316525443955' };
    // A legacy snapshot/reviewer has already linked the growing VOD. Its
    // bridge cannot know the Helix broadcast ID, so the drain fetches archives.
    const rows = await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,
      actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
      VALUES(${person}::uuid,'twitch','2876437094','Ongoing archive','live',${broadcast.actualStartAt!.toISOString()}::timestamptz,
      ${host}::uuid,now()+interval '36 hours',now()) RETURNING id`);
    const archive = { ...broadcast, platformVideoId: '2876437094', status: 'ended' as const,
      hasArchive: true, actualEndAt: new Date() };
    if (pendingRecovery) {
      await database.execute(sql`UPDATE external_streamer_live_state SET pending_archives=${JSON.stringify([{
        streamId: rows[0]!.id, broadcastId: broadcast.broadcastId,
        expiresAt: new Date(Date.now() + 36 * 60 * 60_000).toISOString(),
      }])}::jsonb WHERE external_streamer_id=${person}::uuid AND platform='twitch'`);
    }
    provider.twitch.mockResolvedValue([{ accountId: '99', handle: 'fixture', stream: broadcast }]);
    provider.archives.mockResolvedValue([archive]);
    provider.youtube.mockResolvedValue({ streams: [] });
    await drainExternalLive({ database });
    expect(provider.twitch).toHaveBeenCalledTimes(1);
    expect(provider.archives).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT status,actual_end_at FROM external_stream WHERE id=${rows[0]!.id}::uuid`))[0])
      .toMatchObject({ status: 'live', actual_end_at: null });
    expect((await getExternalLive(person, 'twitch', database))?.state).toBe('live');
    const chips = await getStreamCollaborators(host, { persistedOnly: true });
    expect(chips[0]?.external?.activeStream?.status).toBe('live');

    // The same VOD becomes an ended broadcast only when the independent live
    // endpoint no longer reports that broadcast. Historical binding survives.
    provider.twitch.mockResolvedValue([]);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    await drainExternalLive({ database });
    expect((await getExternalLive(person, 'twitch', database))?.state).toBe('offline');
    expect((await database.execute(sql`SELECT status FROM external_stream WHERE id=${rows[0]!.id}::uuid`))[0]?.status).toBe('ended');
    expect((await database.execute(sql`SELECT external_twitch_stream_id FROM stream_collaborator`))[0]?.external_twitch_stream_id)
      .toBe(rows[0]!.id);
  });
  it('keeps shared-host resolution due after a reviewer publishes the first host broadcast', async () => {
    const secondHost = '22222222-2222-4222-8222-222222222223';
    await database.execute(
      sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at) VALUES(${secondHost}::uuid,${channel}::uuid,'live',false,now()-interval '1 minute')`,
    );
    for (const hostId of [host, secondHost]) {
      await database.execute(
        sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${hostId}::uuid,${person}::uuid,'approved')`,
      );
    }
    const broadcast = { ...live('123456789'), broadcastId: '123456789' };
    await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
      VALUES(${person}::uuid,'twitch',${broadcast.platformVideoId},'Reviewer verified live','live',${broadcast.actualStartAt!.toISOString()}::timestamptz,${host}::uuid,now()+interval '36 hours',now())`);
    provider.twitch.mockResolvedValue([
      { accountId: '99', handle: 'fixture', stream: broadcast },
    ]);
    provider.youtube.mockResolvedValue({ streams: [] });
    await drainExternalLive({ database });
    expect(provider.twitch).toHaveBeenCalledTimes(1);
    const bindings = await database.execute(
      sql`SELECT external_twitch_stream_id FROM stream_collaborator ORDER BY stream_id`,
    );
    expect(bindings).toHaveLength(2);
    expect(bindings[0]!.external_twitch_stream_id).toBeTruthy();
    expect(bindings[1]!.external_twitch_stream_id).toBe(
      bindings[0]!.external_twitch_stream_id,
    );
  });
  it.each(['youtube', 'twitch'] as const)(
    'rejects an older %s broadcast before changing current history',
    async (platform) => {
      await database.execute(
        sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
      );
      const newest = {
        ...live(platform === 'twitch' ? '222222222' : 'ABCDEFGHIJK'),
        broadcastId: '222222222',
      };
      await finishExternalLive(
        database,
        (await claimExternalLive(database, platform))[0]!,
        { streams: [newest], observedAt: new Date() },
      );
      const before = await getExternalLive(person, platform, database, true);
      await database.execute(
        sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform=${platform}`,
      );
      const older = {
        ...live(platform === 'twitch' ? '111111111' : 'ZYXWVUTSRQP', 120_000),
        broadcastId: '111111111',
      };
      expect(
        await finishExternalLive(
          database,
          (await claimExternalLive(database, platform))[0]!,
          { streams: [older], observedAt: new Date() },
        ),
      ).toBe(false);
      const after = await getExternalLive(person, platform, database, true);
      expect(after?.broadcast).toEqual(before?.broadcast);
      expect(after?.state).toBe('live');
      expect(
        (
          await database.execute(
            sql`SELECT status FROM external_stream WHERE id=${before!.broadcast!.id}::uuid`,
          )
        )[0]!.status,
      ).toBe('live');
      expect(
        (
          await database.execute(
            sql`SELECT count(*)::int AS count FROM external_stream`,
          )
        )[0]!.count,
      ).toBe(1);
    },
  );
  it('exists before any broadcast or queue row and exposes both registered platforms', async () => {
    const before = await getExternalLive(person, 'twitch', database, true);
    expect(before?.state).toBe('checking');
    expect(before?.broadcast).toBeNull();
    expect(before?.platforms.sort()).toEqual(['twitch', 'youtube']);
  });
  it('rejects unknown, rejected and unregistered platform destinations', async () => {
    expect(await getExternalLive(channel, 'youtube', database)).toBeNull();
    await database.execute(
      sql`UPDATE external_streamer SET secondary_platform=NULL WHERE id=${person}::uuid`,
    );
    expect(await getExternalLive(person, 'twitch', database, true)).toBeNull();
    await database.execute(
      sql`UPDATE external_streamer SET review_status='rejected' WHERE id=${person}::uuid`,
    );
    expect(await getExternalLive(person, 'youtube', database, true)).toBeNull();
  });
  it('enqueues both accounts from the actual collaborator write, with no eight-person limit', async () => {
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    expect(
      (await database.execute(sql`SELECT * FROM external_streamer_live_state`))
        .length,
    ).toBe(2);
    expect((await claimExternalLive(database, 'youtube')).length).toBe(1);
    expect((await claimExternalLive(database, 'twitch')).length).toBe(1);
  });
  it('gives exactly one owner under concurrent claims', async () => {
    await requestExternalLive(database, person);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => claimExternalLive(database, 'youtube')),
    );
    expect(results.flat()).toHaveLength(1);
  });
  it('persists a verified broadcast and host association, then serves it through the page query', async () => {
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    const claim = (await claimExternalLive(database, 'youtube'))[0]!;
    expect(
      await finishExternalLive(database, claim, {
        streams: [live()],
        observedAt: new Date(),
      }),
    ).toBe(true);
    const page = await getExternalLive(person, 'youtube', database, true);
    expect(page?.state).toBe('live');
    expect(page?.broadcast?.videoId).toBe('ABCDEFGHIJK');
    const bindings = await database.execute(
      sql`SELECT external_youtube_stream_id FROM stream_collaborator`,
    );
    expect(bindings[0]!.external_youtube_stream_id).toBe(page?.broadcast?.id);
    expect(
      await finishExternalLive(database, claim, {
        streams: [],
        observedAt: new Date(),
      }),
    ).toBe(false);
  });
  it('keeps Twitch independent when YouTube fails; missing archive never blocks live playback metadata', async () => {
    await requestExternalLive(database, person);
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { unavailable: true },
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'twitch'))[0]!,
      { streams: [live('123456789')], observedAt: new Date() },
    );
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe(
      'unavailable',
    );
    expect((await getExternalLive(person, 'twitch', database, true))?.state).toBe(
      'live',
    );
  });
  it('does not turn provider failures into offline or erase the known broadcast', async () => {
    await requestExternalLive(database, person);
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [live()], observedAt: new Date() },
    );
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now()`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { unavailable: true },
    );
    const page = await getExternalLive(person, 'youtube', database, true);
    expect(page?.state).toBe('unavailable');
    expect(page?.broadcast?.videoId).toBe('ABCDEFGHIJK');
  });
  it('uses the normal interval without a live-host relationship and never uses an old archive as live', async () => {
    await requestExternalLive(database, person);
    const ended = {
      ...live(),
      status: 'ended' as const,
      actualEndAt: new Date(),
    };
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [ended], observedAt: new Date() },
    );
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe(
      'offline',
    );
    const due = await database.execute(
      sql`SELECT next_check_at>=now()+interval '19 minutes' AS normal FROM external_streamer_live_state WHERE platform='youtube'`,
    );
    expect(due[0]!.normal).toBe(true);
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now()`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [live('NEWVIDEO123')], observedAt: new Date() },
    );
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId,
    ).toBe('NEWVIDEO123');
  });
  it('fences an old owner after lease expiry and another claim', async () => {
    await requestExternalLive(database, person);
    const old = (await claimExternalLive(database, 'youtube'))[0]!;
    await database.execute(
      sql`UPDATE external_streamer_live_state SET lease_until=now()-interval '1 second'`,
    );
    const next = (await claimExternalLive(database, 'youtube'))[0]!;
    expect(
      await finishExternalLive(database, old, {
        streams: [live()],
        observedAt: new Date(),
      }),
    ).toBe(false);
    expect(
      await finishExternalLive(database, next, {
        streams: [live('NEWVIDEO123')],
        observedAt: new Date(),
      }),
    ).toBe(true);
  });
  it('refuses to move an old account result onto a changed platform account', async () => {
    await requestExternalLive(database, person);
    const old = (await claimExternalLive(database, 'youtube'))[0]!;
    await database.execute(
      sql`UPDATE external_streamer SET platform_channel_id='UCreplacement' WHERE id=${person}::uuid`,
    );
    expect(
      await finishExternalLive(database, old, {
        streams: [live()],
        observedAt: new Date(),
      }),
    ).toBe(false);
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast,
    ).toBeNull();
  });
  it('preserves the prior host broadcast when the host ends and the person restarts', async () => {
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [live()], observedAt: new Date() },
    );
    const old = (await getExternalLive(person, 'youtube', database, true))!.broadcast!
      .id;
    await database.execute(
      sql`UPDATE stream SET status='ended' WHERE id=${host}::uuid`,
    );
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now()`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [live('NEWVIDEO123', 1000)], observedAt: new Date() },
    );
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId,
    ).toBe('NEWVIDEO123');
    expect(
      (
        await database.execute(
          sql`SELECT external_youtube_stream_id FROM stream_collaborator`,
        )
      )[0]!.external_youtube_stream_id,
    ).toBe(old);
  });
  it('does not reset quotas on reapplying the migration and admits only the final remaining reservation', async () => {
    await database.execute(
      sql`UPDATE external_live_control SET twitch_requests=4092`,
    );
    expect(
      (
        await Promise.all(
          Array.from({ length: 8 }, () => admitExternalTwitch(database)),
        )
      ).filter(Boolean),
    ).toHaveLength(1);
    await database.$client.begin((tx) =>
      tx.unsafe(
        readFileSync(
          new URL(
            '../../../../packages/db/migrations/0080_external_live_destinations.sql',
            import.meta.url,
          ),
          'utf8',
        ).replace(/^(BEGIN|COMMIT);$/gm, ''),
      ),
    );
    await database.$client.begin((tx) =>
      tx.unsafe(
        readFileSync(
          new URL(
            '../../../../packages/db/migrations/0081_external_live_preserve_pending_refresh.sql',
            import.meta.url,
          ),
          'utf8',
        ).replace(/^(BEGIN|COMMIT);$/gm, ''),
      ),
    );
    expect(await admitExternalTwitch(database)).toBe(false);
  });
  it('denies public refresh and table access', async () => {
    const rows =
      await database.execute(sql`SELECT has_table_privilege('anon','external_streamer_live_state','SELECT') AS read,
      has_function_privilege('anon','request_external_live(uuid,text)','EXECUTE') AS request,
      has_function_privilege('anon','external_live_observation()','EXECUTE') AS observation`);
    expect(rows[0]).toMatchObject({
      read: false,
      request: false,
      observation: false,
    });
  });
  it('queues all twelve collaborators and drains them in bounded batches', async () => {
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,display_name,raw_name)
      SELECT gen_random_uuid(),'approved','youtube','UC'||i,'Person'||i,'Person'||i FROM generate_series(1,12) i`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
      SELECT ${host}::uuid,id,'approved' FROM external_streamer WHERE id<>${person}::uuid`);
    expect(
      await database.execute(
        sql`SELECT external_streamer_id FROM external_streamer_live_state`,
      ),
    ).toHaveLength(12);
    const batches = await Promise.all(
      Array.from({ length: 4 }, () => claimExternalLive(database, 'youtube')),
    );
    expect(batches.flat()).toHaveLength(12);
    // Eight YouTube claims per pass since 0118 (25 scheduled accounts on a 3-minute cadence).
    expect(batches.every((b) => b.length <= 8)).toBe(true);
  });
  it('does no work for disabled control, hidden hosts, or rejected collaborators', async () => {
    await database.execute(sql`UPDATE external_live_control SET enabled=false`);
    await requestExternalLive(database, person);
    expect(await claimExternalLive(database, 'youtube')).toEqual([]);
    await database.execute(sql`UPDATE external_live_control SET enabled=true`);
    await database.execute(sql`UPDATE stream SET is_hidden=true`);
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    expect(await claimExternalLive(database, 'youtube')).toEqual([]);
  });
  it('fences a slow resolver after a newer legacy reviewer observation', async () => {
    await requestExternalLive(database, person);
    const claim = (await claimExternalLive(database, 'youtube'))[0]!;
    await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,actual_start_at,expires_at,last_polled_at)
      VALUES(${person}::uuid,'youtube','REVIEWER123','Reviewed','live',now(),now()+interval '1 day',now())`);
    expect(
      await finishExternalLive(database, claim, {
        streams: [live()],
        observedAt: new Date(),
      }),
    ).toBe(false);
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId,
    ).toBe('REVIEWER123');
  });
  it('keeps an expired broadcast destination and rejects stale observation clocks', async () => {
    await requestExternalLive(database, person);
    const claim = (await claimExternalLive(database, 'youtube'))[0]!;
    await expect(
      finishExternalLive(database, claim, {
        streams: [live()],
        observedAt: new Date(Date.now() - 120_000),
      }),
    ).rejects.toThrow('not current');
    await finishExternalLive(database, claim, {
      streams: [live()],
      observedAt: new Date(),
    });
    await database.execute(
      sql`UPDATE external_stream SET expires_at=now()-interval '1 day'`,
    );
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe(
      'live',
    );
    await database.execute(
      sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '26 minutes'`,
    );
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe(
      'unavailable',
    );
  });
  it('does not bind ambiguous simultaneous YouTube broadcasts to a host', async () => {
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'youtube'))[0]!,
      { streams: [live(), live('NEWVIDEO123', 1000)], observedAt: new Date() },
    );
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId,
    ).toBe('NEWVIDEO123');
    expect(
      (
        await database.execute(
          sql`SELECT external_youtube_stream_id FROM stream_collaborator`,
        )
      )[0]!.external_youtube_stream_id,
    ).toBeNull();
  });
  it('keeps a Twitch destination through no-VOD end and later maps the exact archive onto historical hosts', async () => {
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    const broadcast = { ...live('123456789'), broadcastId: '123456789' };
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'twitch'))[0]!,
      { streams: [broadcast], observedAt: new Date() },
    );
    const old = (await getExternalLive(person, 'twitch', database, true))!.broadcast!
      .id;
    await database.execute(sql`UPDATE stream SET status='ended'`);
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now()`,
    );
    const wrongArchive = {
      ...broadcast,
      platformVideoId: '999999',
      broadcastId: 'WRONG',
      status: 'ended' as const,
      hasArchive: true,
    };
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'twitch'))[0]!,
      { streams: [wrongArchive], observedAt: new Date() },
    );
    const offline = await getExternalLive(person, 'twitch', database, true);
    expect(offline?.state).toBe('offline');
    expect(offline?.broadcast).toBeNull();
    expect(
      (
        await database.execute(
          sql`SELECT status,expires_at<=now() AS expired FROM external_stream WHERE id=${old}::uuid`,
        )
      )[0],
    ).toMatchObject({ status: 'ended', expired: true });
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now()`,
    );
    await finishExternalLive(
      database,
      (await claimExternalLive(database, 'twitch'))[0]!,
      {
        streams: [
          {
            ...wrongArchive,
            platformVideoId: '777777',
            broadcastId: '123456789',
          },
        ],
        observedAt: new Date(),
      },
    );
    const archived = await getExternalLive(person, 'twitch', database, true);
    expect(archived?.broadcast?.videoId).toBe('777777');
    expect(archived?.state).toBe('offline');
    expect(
      (
        await database.execute(
          sql`SELECT external_twitch_stream_id FROM stream_collaborator`,
        )
      )[0]!.external_twitch_stream_id,
    ).toBe(archived?.broadcast?.id);
  });
  it('runs collaborator write → actual drain → both provider boundaries → guarded commit → page reads', async () => {
    provider.twitch.mockResolvedValue([
      {
        accountId: '99',
        handle: 'fixture',
        stream: { ...live('123456789'), broadcastId: '123456789' },
      },
    ]);
    provider.youtube.mockResolvedValue({ streams: [live()] });
    await database.execute(
      sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`,
    );
    await Promise.all([
      drainExternalLive({ database }),
      drainExternalLive({ database }),
    ]);
    expect(provider.twitch).toHaveBeenCalledTimes(1);
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect(
      (await getExternalLive(person, 'twitch', database, true))?.broadcast?.videoId,
    ).toBe('123456789');
    expect(
      (await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId,
    ).toBe('ABCDEFGHIJK');
    provider.known.mockResolvedValue([live()]);
    await database.execute(
      sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`,
    );
    await drainExternalLive({ database });
    expect(provider.known).toHaveBeenCalledTimes(1);
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect(
      (
        await database.execute(
          sql`SELECT units_reserved FROM youtube_live_refresh_budget`,
        )
      )[0]!.units_reserved,
    ).toBe(5);
  });
  it('resolves and renders YouTube above the old limits, then stops at 95%', async () => {
    provider.quota.mockResolvedValue({ mode: 'live-only', pct: 0.94 });
    await database.execute(sql`INSERT INTO youtube_live_refresh_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,300,now())`);
    provider.youtube.mockResolvedValue({ streams: [live()] });
    await requestExternalLive(database, person, 'youtube');
    await drainExternalLive({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect((await getExternalLive(person, 'youtube', database, true))?.broadcast?.videoId).toBe('ABCDEFGHIJK');
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(304);
    provider.quota.mockResolvedValue({ mode: 'stop', pct: 0.95 });
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await drainExternalLive({ database });
    expect(provider.youtube).toHaveBeenCalledTimes(1);
    expect(provider.known).not.toHaveBeenCalled();
    // A refused budget is no evidence (Oct 22): the broadcast verified live a
    // moment ago keeps LIVE until its 25-minute evidence limit.
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe('live');
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(304);
  });
  it('does not fetch when the shared ledgers are exhausted and keeps each destination usable', async () => {
    await requestExternalLive(database, person);
    await database.execute(
      sql`UPDATE external_live_control SET twitch_requests=4096`,
    );
    await database.execute(
      sql`INSERT INTO youtube_live_refresh_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,5000,now())`,
    );
    await drainExternalLive({ database });
    expect(provider.twitch).not.toHaveBeenCalled();
    expect(provider.youtube).not.toHaveBeenCalled();
    expect((await getExternalLive(person, 'twitch', database, true))?.state).toBe(
      'checking',
    );
    expect((await getExternalLive(person, 'youtube', database, true))?.state).toBe(
      'unavailable',
    );
  });
});


it.each(['failure', 'empty'])('recovers historical A after B starts when the first archive lookup is %s', async (firstLookup) => {
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
  const a = {...live('123456789',120_000),broadcastId:'123456789'};
  const b = {...live('234567890',30_000),broadcastId:'234567890'};
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[a],observedAt:new Date()});
  const original=(await getExternalLive(person,'twitch',database))!.broadcast!.id;
  await database.execute(sql`UPDATE stream SET status='ended' WHERE id=${host}::uuid`);
  provider.youtube.mockResolvedValue({streams:[]});
  provider.twitch.mockResolvedValue([{accountId:'99',handle:'fixture',stream:b}]);
  if (firstLookup === 'failure') provider.archives.mockRejectedValueOnce(new Error('temporary archive failure'));
  else provider.archives.mockResolvedValueOnce([]);
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
  await drainExternalLive({database});
  expect(provider.archives).toHaveBeenCalledTimes(1);
  expect((await getExternalLive(person,'twitch',database))?.broadcast?.videoId).toBe('234567890');
  const archiveA={...a,platformVideoId:'777777',status:'ended' as const,hasArchive:true,actualEndAt:new Date(Date.now()-45_000)};
  provider.archives.mockResolvedValue([archiveA]);
  await database.execute(sql`UPDATE external_streamer_live_state SET wanted_until=now()-interval '1 hour',event_until=now()-interval '1 hour' WHERE platform='twitch'`);
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
  await drainExternalLive({database});
  const historical=await database.execute(sql`SELECT e.platform_video_id,e.expires_at<=now() AS expired FROM stream_collaborator sc JOIN external_stream e ON e.id=sc.external_twitch_stream_id WHERE sc.stream_id=${host}::uuid`);
  const queue=await database.execute(sql`SELECT broadcast_id,archive_pending,pending_archives FROM external_streamer_live_state WHERE platform='twitch'`);
  const archiveRows=await database.execute(sql`SELECT id FROM external_stream WHERE platform_video_id='777777'`);
  expect(provider.archives).toHaveBeenCalledTimes(2);
  expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget WHERE platform='twitch'`)).toHaveLength(0);
  expect(archiveRows).toHaveLength(1);
  expect(queue[0]).toMatchObject({broadcast_id: b.broadcastId, pending_archives: []});
  expect((await getExternalLive(person,'twitch',database))?.broadcast?.videoId).toBe(b.platformVideoId);
  expect((await database.execute(sql`SELECT status,expires_at<=now() AS expired FROM external_stream WHERE id=${original}::uuid`))[0]).toMatchObject({status:'ended',expired:true});
  expect(historical[0]?.platform_video_id,'Historical A must recover its later playable VOD even while B is live').toBe('777777');
});


it('preserves archive work when a reviewer observes B before the resolver, and resets it on account changes', async () => {
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
  const a = {...live('123456789',120_000),broadcastId:'123456789'};
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[a],observedAt:new Date()});
  await database.execute(sql`UPDATE stream SET status='ended'`);
  await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,actual_start_at,expires_at,last_polled_at)
    VALUES(${person}::uuid,'twitch','234567890','Reviewer B','live',now(),now()+interval '1 day',now())`);
  const state = (await database.execute(sql`SELECT pending_archives,broadcast_id FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
  expect(state.pending_archives).toEqual([expect.objectContaining({broadcastId:'123456789'})]);
  expect(state.broadcast_id).toBeNull();
  provider.youtube.mockResolvedValue({streams:[]});
  provider.twitch.mockResolvedValue([{accountId:'99',handle:'fixture',stream:{...live('234567890',0),broadcastId:'234567890'}}]);
  provider.archives.mockResolvedValue([{...a,platformVideoId:'777777',status:'ended',hasArchive:true}]);
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
  await drainExternalLive({database});
  expect((await database.execute(sql`SELECT e.platform_video_id FROM stream_collaborator sc JOIN external_stream e ON e.id=sc.external_twitch_stream_id`))[0]?.platform_video_id).toBe('777777');
  await database.execute(sql`UPDATE external_streamer SET secondary_channel_id='100' WHERE id=${person}::uuid`);
  expect((await database.execute(sql`SELECT pending_archives,current_stream_id FROM external_streamer_live_state WHERE platform='twitch'`))[0]).toMatchObject({pending_archives:[],current_stream_id:null});
});

it('bounds archive work to five broadcasts, expires it, and preserves the HTTP budget', async () => {
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
  for (let i=0;i<8;i++) {
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    const broadcast={...live(String(100000+i),(10-i)*60_000),broadcastId:String(100000+i)};
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[broadcast],observedAt:new Date()});
  }
  const state=(await database.execute(sql`SELECT pending_archives,octet_length(pending_archives::text) AS bytes FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
  expect(state.pending_archives).toHaveLength(5);
  expect(Number(state.bytes)).toBeLessThan(1024);
  const pending = JSON.stringify(state.pending_archives);
  await database.execute(sql`UPDATE external_live_control SET twitch_requests=4092`);
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),wanted_until=now()-interval '1 hour' WHERE platform='twitch'`);
  await database.execute(sql`UPDATE stream SET status='ended'`);
  provider.youtube.mockResolvedValue({streams:[]});
  provider.twitch.mockResolvedValue([{accountId:'99',handle:'fixture',stream:{...live('100007',3*60_000),broadcastId:'100007'}}]);
  await drainExternalLive({database});
  expect(provider.archives).not.toHaveBeenCalled();
  expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]?.twitch_requests).toBe(4096);
  expect(JSON.stringify((await database.execute(sql`SELECT pending_archives FROM external_streamer_live_state WHERE platform='twitch'`))[0]?.pending_archives)).toBe(pending);
  // Expired work cannot keep a historical-only account in the claim loop.
  await database.execute(sql`UPDATE external_streamer_live_state SET pending_archives=(SELECT jsonb_agg(jsonb_set(w,'{expiresAt}',to_jsonb((now()-interval '1 second')::text))) FROM jsonb_array_elements(pending_archives) w),next_check_at=now() WHERE platform='twitch'`);
  await database.execute(sql`UPDATE external_streamer_live_state SET wanted_until=now()-interval '1 hour'`);
  expect(await claimExternalLive(database,'twitch')).toEqual([]);
});

it('does not renew expired offline archive work or expose it to public roles on migration replay', async () => {
  await requestExternalLive(database,person,'twitch');
  const a={...live('123456789'),broadcastId:'123456789'};
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[a],observedAt:new Date()});
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[],observedAt:new Date()});
  // Disable the trigger only in this disposable test transaction to age the fixture.
  await database.$client.begin(async tx => {
    await tx.unsafe('ALTER TABLE external_streamer_live_state DISABLE TRIGGER external_live_preserve_archive');
    await tx.unsafe("UPDATE external_streamer_live_state SET pending_archives=(SELECT jsonb_agg(jsonb_set(w,'{expiresAt}',to_jsonb((now()-interval '1 second')::text))) FROM jsonb_array_elements(pending_archives) w),next_check_at=now() WHERE platform='twitch'");
    await tx.unsafe('ALTER TABLE external_streamer_live_state ENABLE TRIGGER external_live_preserve_archive');
  });
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{unavailable:true});
  await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[],observedAt:new Date()});
  expect((await database.execute(sql`SELECT pending_archives,archive_pending FROM external_streamer_live_state WHERE platform='twitch'`))[0]).toMatchObject({pending_archives:[],archive_pending:false});
  await database.$client.begin(tx=>tx.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0083_external_live_pending_archives.sql',import.meta.url),'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
  const grants=(await database.execute(sql`SELECT has_table_privilege('anon','external_streamer_live_state','SELECT') AS read,
    has_function_privilege('anon','external_live_preserve_archive()','EXECUTE') AS execute,
    (SELECT relrowsecurity FROM pg_class WHERE oid='external_streamer_live_state'::regclass) AS rls`))[0];
  expect(grants).toMatchObject({read:false,execute:false,rls:true});
});


describe('viewer demand isolation', () => {
  it('snapshot reads never create work; simultaneous visits coalesce and cannot advance the deadline', async () => {
    for (let i=0;i<4;i++) await getExternalLive(person,'youtube',database);
    expect(await database.execute(sql`SELECT platform FROM external_streamer_live_state`)).toHaveLength(0);
    await Promise.all(Array.from({length:12},()=>getExternalLive(person,'youtube',database,true)));
    const claim=(await claimExternalLive(database,'youtube'))[0]!;
    expect(claim.viewer_only).toBe(true);
    await finishExternalLive(database,claim,{streams:[],observedAt:new Date()});
    const before=await database.execute(sql`SELECT next_check_at,wanted_until,last_attempt_at FROM external_streamer_live_state`);
    await Promise.all(Array.from({length:12},()=>getExternalLive(person,'youtube',database,true)));
    expect(await database.execute(sql`SELECT next_check_at,wanted_until,last_attempt_at FROM external_streamer_live_state`)).toEqual(before);
    expect(await claimExternalLive(database,'youtube')).toHaveLength(0);
  });
  it('viewer requests cannot cancel a failed-provider backoff',async()=>{
    await getExternalLive(person,'youtube',database,true);
    const claim=(await claimExternalLive(database,'youtube'))[0]!;
    await finishExternalLive(database,claim,{unavailable:true});
    const before=await database.execute(sql`SELECT next_check_at,failures FROM external_streamer_live_state`);
    await database.execute(sql`UPDATE external_streamer_live_state SET requested_at=now()-interval '1 hour'`);
    await getExternalLive(person,'youtube',database,true);
    expect(await database.execute(sql`SELECT next_check_at,failures FROM external_streamer_live_state`)).toEqual(before);
  });
  it('viewer exhaustion does not deny event reservations or reset the total',async()=>{
    await database.execute(sql`INSERT INTO external_refresh_viewer_budget VALUES('youtube',(now() AT TIME ZONE 'America/Los_Angeles')::date,496),('twitch',current_date,252)`);
    const y=await Promise.all(Array.from({length:8},()=>database.execute(sql`SELECT reserve_external_refresh('youtube',4,true) AS ok`)));
    expect(y.filter(r=>r[0]!.ok)).toHaveLength(1);
    expect((await database.execute(sql`SELECT reserve_external_refresh('youtube',4,false) AS ok`))[0]!.ok).toBe(true);
    const t=await Promise.all(Array.from({length:8},()=>admitExternalTwitch(database,4,true)));
    expect(t.filter(Boolean)).toHaveLength(1);
    expect(await admitExternalTwitch(database,4,false)).toBe(true);
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(8);
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(8);
  });
  it('puts real collaboration events ahead of older viewer requests',async()=>{
    const viewer = '44444444-4444-4444-8444-444444444444';
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,display_name)
      VALUES(${viewer}::uuid,'approved','youtube','UCviewer','Older viewer')`);
    await getExternalLive(viewer,'youtube',database,true);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now()-interval '1 hour' WHERE external_streamer_id=${viewer}::uuid`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    const claims = await claimExternalLive(database,'youtube');
    expect(claims.map(c=>[c.external_streamer_id,c.viewer_only])).toEqual([[person,false],[viewer,true]]);
  });
  it('a visitor cannot prolong event priority after its one-hour window',async()=>{
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    await database.execute(sql`UPDATE stream SET status='ended',actual_end_at=now() WHERE id=${host}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET event_until=now()-interval '1 minute',wanted_until=now()-interval '1 minute',requested_at=now()-interval '2 hours'`);
    await getExternalLive(person,'youtube',database,true);
    expect((await claimExternalLive(database,'youtube'))[0]!.viewer_only).toBe(true);
  });
  it('queues an ending host but never queues hidden hosts',async()=>{
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    await database.execute(sql`UPDATE external_streamer_live_state SET event_until=NULL,wanted_until=now()-interval '1 hour'`);
    await database.execute(sql`UPDATE stream SET status='ended',actual_end_at=now() WHERE id=${host}::uuid`);
    expect((await claimExternalLive(database,'youtube'))[0]!.viewer_only).toBe(false);
    await database.execute(sql`DELETE FROM external_streamer_live_state`);
    await database.execute(sql`UPDATE stream SET status='live',is_hidden=true WHERE id=${host}::uuid`);
    await database.execute(sql`UPDATE stream SET status='ended' WHERE id=${host}::uuid`);
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state`)).toHaveLength(0);
  });
  it('finalizes the original YouTube broadcast without replacing a newer current broadcast',async()=>{
    const channelId='UC'+'a'.repeat(22);
    await database.execute(sql`UPDATE external_streamer SET platform_channel_id=${channelId} WHERE id=${person}::uuid`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[live()],observedAt:new Date()});
    await database.execute(sql`UPDATE stream SET status='ended',actual_end_at=now() WHERE id=${host}::uuid`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),lease_until=NULL`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[live('ZYXWVUTSRQP',0)],observedAt:new Date()});
    provider.known.mockResolvedValue([{...live(),status:'ended',actualEndAt:new Date()}]);
    await refreshExternalHistory(database,new AbortController().signal);
    expect(provider.known).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT status FROM external_stream WHERE platform_video_id='ABCDEFGHIJK'`))[0]!.status).toBe('ended');
    expect((await getExternalLive(person,'youtube',database))?.broadcast?.videoId).toBe('ZYXWVUTSRQP');
    await refreshExternalHistory(database,new AbortController().signal);
    expect(provider.known).toHaveBeenCalledTimes(1);
  });
  it('does not invent an end after a failed historical lookup',async()=>{
    await database.execute(sql`UPDATE external_streamer SET platform_channel_id=${'UC'+'a'.repeat(22)} WHERE id=${person}::uuid`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[live()],observedAt:new Date()});
    await database.execute(sql`UPDATE stream SET status='ended',actual_end_at=now() WHERE id=${host}::uuid`);
    provider.known.mockRejectedValue(new Error('provider unavailable'));
    await refreshExternalHistory(database,new AbortController().signal);
    expect((await database.execute(sql`SELECT status,actual_end_at FROM external_stream WHERE platform_video_id='ABCDEFGHIJK'`))[0]).toMatchObject({status:'live',actual_end_at:null});
    resetExternalHistoryRefresh();
    await refreshExternalHistory(database,new AbortController().signal);
    expect(provider.known).toHaveBeenCalledTimes(1);
  });
  it('rolls back viewer debits when the total is exhausted and resets both at day rollover',async()=>{
    await database.execute(sql`INSERT INTO youtube_live_refresh_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,5000,now())`);
    expect((await database.execute(sql`SELECT reserve_external_refresh('youtube',4,true) AS ok`))[0]!.ok).toBe(false);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget`)).toHaveLength(0);
    await database.execute(sql`INSERT INTO external_refresh_viewer_budget VALUES('youtube',(now() AT TIME ZONE 'America/Los_Angeles')::date-1,500)`);
    await database.execute(sql`UPDATE youtube_live_refresh_budget SET usage_date=usage_date-1`);
    expect((await database.execute(sql`SELECT reserve_external_refresh('youtube',4,true) AS ok`))[0]!.ok).toBe(true);
    expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget`))[0]!.units_reserved).toBe(4);
    expect((await database.execute(sql`SELECT units_reserved FROM youtube_live_refresh_budget`))[0]!.units_reserved).toBe(4);
    expect((await database.execute(sql`SELECT reserve_external_refresh(NULL,4,true) OR reserve_external_refresh('youtube',NULL,true) AS ok`))[0]!.ok).toBe(false);
  });
  it('keeps viewer budgets private and preserves tallies on migration replay',async()=>{
    await database.execute(sql`SELECT reserve_external_refresh('youtube',4,true)`);
    await database.$client.begin(tx=>tx.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0084_external_refresh_viewer_budget.sql',import.meta.url),'utf8').replace(/^(BEGIN|COMMIT);$/gm,'')));
    expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget WHERE platform='youtube'`))[0]!.units_reserved).toBe(4);
    for(const role of ['anon','authenticated']) {
      expect((await database.execute(sql`SELECT has_table_privilege(${role},'external_refresh_viewer_budget','SELECT,INSERT,UPDATE,DELETE') AS allowed`))[0]!.allowed).toBe(false);
      expect((await database.execute(sql`SELECT has_function_privilege(${role},'reserve_external_refresh(text,integer,boolean)','EXECUTE') AS allowed`))[0]!.allowed).toBe(false);
    }
  });
});


it('renews exact Twitch broadcast evidence through the real collaborator query and chip without replacing its VOD', async () => {
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${host}::uuid,${person}::uuid,'approved')`);
  const a = {...live('777777',60*60_000),broadcastId:'123456789',hasArchive:true};
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[a],observedAt:new Date()});
  const historicalHost = '22222222-2222-4222-8222-222222222223';
  await database.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at,actual_end_at)
    VALUES(${historicalHost}::uuid,${channel}::uuid,'ended',false,now()-interval '2 days',now()-interval '1 day')`);
  const [historical] = await database.execute(sql`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
    VALUES(${person}::uuid,'twitch','666666','Previous recording','live',now()-interval '2 days',${historicalHost}::uuid,now()+interval '1 day',now()-interval '1 day') RETURNING id,last_polled_at`);
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,external_twitch_stream_id)
    VALUES(${historicalHost}::uuid,${person}::uuid,'approved',${String(historical!.id)}::uuid)`);
  await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '21 minutes' WHERE platform_video_id='777777'`);
  await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '21 minutes',next_check_at=now() WHERE platform='twitch'`);
  await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[{...a,platformVideoId:'123456789',hasArchive:false}],observedAt:new Date()});
  const chips = await getStreamCollaborators(host,{persistedOnly:true,limit:24});
  expect(chips[0]?.external?.activeStream).toMatchObject({platform:'twitch',platformVideoId:'777777',status:'live',liveVerified:true});
  const html = renderToStaticMarkup(createElement(CollaboratorChips,{collabs:chips,locale:'en'}));
  expect(html).toContain('ts-watch-collabs__partner-badge--live');
  expect(html).not.toContain('ts-watch-collabs__partner-badge--unknown');
  expect((await database.execute(sql`SELECT platform_video_id FROM external_stream WHERE platform='twitch' ORDER BY platform_video_id`))).toEqual([{platform_video_id:'666666'},{platform_video_id:'777777'}]);
  expect((await database.execute(sql`SELECT last_polled_at FROM external_stream WHERE id=${String(historical!.id)}::uuid`))[0]!.last_polled_at).toEqual(historical!.last_polled_at);
  const oldChips = await getStreamCollaborators(historicalHost,{persistedOnly:true,limit:24});
  expect(oldChips[0]?.external?.activeStream).toMatchObject({platformVideoId:'666666',liveVerified:false});
  expect(renderToStaticMarkup(createElement(CollaboratorChips,{collabs:oldChips,locale:'en'}))).toContain('ts-watch-collabs__partner-badge--unknown');
});


it('rejects a minute-19 entry but admits the expiry-aligned renewal at minute 20', async () => {
  await getExternalLive(person,'youtube',database,true);
  await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
  await database.execute(sql`UPDATE external_streamer_live_state SET
    requested_at=now()-interval '19 minutes',checked_at=now()-interval '19 minutes',last_attempt_at=now()-interval '19 minutes',
    wanted_until=now()-interval '19 minutes',next_check_at=now()+interval '1 minute' WHERE platform='youtube'`);
  await getExternalLive(person,'youtube',database,true);
  expect((await database.execute(sql`SELECT wanted_until>now() AS queued FROM external_streamer_live_state WHERE platform='youtube'`))[0]!.queued).toBe(false);
  await database.execute(sql`UPDATE external_streamer_live_state SET requested_at=requested_at-interval '1 minute',
    checked_at=checked_at-interval '1 minute',last_attempt_at=last_attempt_at-interval '1 minute',next_check_at=now() WHERE platform='youtube'`);
  await getExternalLive(person,'youtube',database,true);
  const claims = await claimExternalLive(database,'youtube');
  expect(claims).toHaveLength(1);
  expect(claims[0]!.viewer_only).toBe(true);
});


it('rechecks actual POST admission across a cached decline boundary', async () => {
  const { POST } = await import('@/app/api/external-live/[streamerId]/[platform]/route');
  await getExternalLive(person,'youtube',database,true);
  await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[],observedAt:new Date()});
  await database.execute(sql`UPDATE external_streamer_live_state SET
    requested_at=now()-interval '40 minutes',checked_at=now()-interval '40 minutes',
    last_attempt_at=now()-interval '20 minutes'+interval '2 seconds',
    wanted_until=now()-interval '20 minutes',next_check_at=now()+interval '2 seconds',failures=1,
    event_until=NULL,lease_token=NULL,lease_until=NULL WHERE platform='youtube'`);
  const post=()=>POST(new Request('https://local.example/api/external-live/'+person+'/youtube',{
    method:'POST',headers:{origin:'https://local.example'}
  }),{params:Promise.resolve({streamerId:person,platform:'youtube'})});
  const read=async()=> (await database.execute(sql`SELECT wanted_until>now() AS queued,
    last_attempt_at<=now()-interval '20 minutes' AS eligible,requested_at,
    next_check_at,failures FROM external_streamer_live_state WHERE platform='youtube'`))[0]!;
  const before=chipDb.execute.mock.calls.length;
  const a=await post();
  const afterA=await read();
  expect(a.status).toBe(200);
  expect(await a.json()).toEqual({status:'deferred',retryAfterSeconds:30});
  expect(afterA).toMatchObject({queued:false,eligible:false});
  expect(chipDb.execute.mock.calls.length-before).toBe(2);
  await new Promise(resolve=>setTimeout(resolve,2200));
  const b=await post();
  const afterB=await read();
  expect(b.status).toBe(202);
  expect(afterB).toMatchObject({queued:true,eligible:true});
  expect(await b.json()).toMatchObject({status:'queued'});
  expect(chipDb.execute.mock.calls.length-before).toBe(4);
  const repeated=await post();
  expect(repeated.status).toBe(202);
  expect((await read()).requested_at).toEqual(afterB.requested_at);
  expect(afterB.next_check_at).toEqual(afterA.next_check_at);
  expect(afterB.failures).toBe(1);
});

it('reports admission truthfully when disabled or removed without broadening existing grants',async()=>{
  expect(await requestExternalLiveInterest(person,'youtube',database)).toMatchObject({status:'queued'});
  for(const role of ['anon','authenticated']) expect((await database.execute(sql`SELECT has_function_privilege(${role},'request_external_live(uuid,text)','EXECUTE') AS allowed`))[0]!.allowed).toBe(false);
  await database.execute(sql`UPDATE external_live_control SET enabled=false`);
  expect(await requestExternalLiveInterest(person,'youtube',database)).toMatchObject({status:'unavailable'});
  await database.execute(sql`UPDATE external_live_control SET enabled=true`);
  await database.execute(sql`UPDATE external_streamer SET review_status='rejected' WHERE id=${person}::uuid`);
  expect(await requestExternalLiveInterest(person,'youtube',database)).toBeNull();
});
it('does not cache a declined account outcome across a failed attempt cooldown',async()=>{
  await getExternalLive(person,'youtube',database,true);
  const claim=(await claimExternalLive(database,'youtube'))[0]!;
  await finishExternalLive(database,claim,{unavailable:true});
  const outcome=await requestExternalLiveInterest(person,'youtube',database);
  expect(outcome?.retryAfterSeconds).toBeGreaterThan(1190);
  expect((await database.execute(sql`SELECT failures,next_check_at>now()+interval '19 minutes' AS backed_off FROM external_streamer_live_state WHERE platform='youtube'`))[0]).toMatchObject({failures:1,backed_off:true});
});

it('admits an eligible POST under sustained GET pressure through the same warm dispatcher and real SQL', async () => {
  // Import a fresh warm dispatcher with a monotonic clock; PostgreSQL itself
  // stays on real time. Only the process limiter's refill is accelerated.
  let now = Date.now();
  const start = now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.resetModules();
  try {
    const {GET, POST} = await import('@/app/api/external-live/[streamerId]/[platform]/route');
    const call = (method: 'GET' | 'POST', id = person, platform = 'youtube') => (method === 'GET' ? GET : POST)(
      new Request(`https://local.example/api/external-live/${id}/${platform}`, {method, headers:{origin:'https://local.example'}}),
      {params:Promise.resolve({streamerId:id, platform})},
    );
    const before = chipDb.execute.mock.calls.length;
    for (let i=0; i<16; i++) await call('GET',`44444444-4444-4444-8444-${String(i).padStart(12,'0')}`);
    // Reads keep three tokens for the dearest admission (0117's cup-start
    // hint runs three statements): a cold read-only burst is thirteen reads,
    // then this two-statement admission.
    // Exhaust the reserved balance on an unknown account, not the target.
    await call('POST','44444444-4444-4444-8444-999999999999');
    expect(chipDb.execute.mock.calls.length-before).toBe(15);
    const throttled = await call('POST');
    expect(throttled.status).toBe(429);
    // One token remains; the ordinary two-statement POST needs one refill.
    expect(throttled.headers.get('Retry-After')).toBe('30');
    expect(chipDb.execute.mock.calls.length-before).toBe(15);
    let queuedAt: number | null = null;
    for (let elapsed=15_000; elapsed<=3*60_000; elapsed+=15_000) {
      now = start+elapsed;
      await call('GET',person, elapsed%30_000===0 ? 'youtube' : 'twitch');
      if (elapsed%60_000===0) {
        const response = await call('POST');
        if (response.status===202) {
          expect(await response.json()).toMatchObject({status:'queued'});
          queuedAt ??= elapsed;
        }
      }
      expect(chipDb.execute.mock.calls.length-before).toBeLessThanOrEqual(16+Math.floor(elapsed/30_000));
    }
    expect(queuedAt).toBe(60_000);
    const claims = await claimExternalLive(database,'youtube');
    expect(claims).toHaveLength(1);
    expect(claims[0]!.viewer_only).toBe(true);
    const nextRefill = now + 90_000;
    now = new Date().getTime(); // Resolver observations use real PostgreSQL time.
    await finishExternalLive(database,claims[0]!,{streams:[],observedAt:new Date()});
    now = nextRefill;
    const result = await call('GET');
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({state:'offline',broadcast:null});
    expect(provider.youtube).not.toHaveBeenCalled();
    expect(provider.twitch).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    vi.resetModules();
  }
});

it('keeps every live collaborator in initial and bounded refresh reads across two hosts', async () => {
  const secondHost = '22222222-2222-4222-8222-222222222223';
  await database.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at)
    VALUES(${secondHost}::uuid,${channel}::uuid,'live',false,now()-interval '10 minutes')`);
  const cases = [
    {id:person,host,platform:'youtube',video:'REID0000001'},
    {id:'11111111-1111-4111-8111-111111111112',host,platform:'youtube',video:'TEN00000001'},
    {id:'11111111-1111-4111-8111-111111111113',host:secondHost,platform:'youtube',video:'IZURU000001'},
    {id:'11111111-1111-4111-8111-111111111114',host:secondHost,platform:'twitch',video:'12345678901'},
  ];
  for(const [index,item] of cases.entries()) {
    const account=`account-${index}`;
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,display_name)
      VALUES(${item.id}::uuid,'approved',${item.platform},${account},${account},${account})
      ON CONFLICT(id) DO UPDATE SET platform=excluded.platform,platform_channel_id=excluded.platform_channel_id,
        platform_handle=excluded.platform_handle,secondary_platform=NULL,secondary_channel_id=NULL,secondary_handle=NULL`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,confidence)
      VALUES(${item.host}::uuid,${item.id}::uuid,'approved',${1-index/10})`);
    const claim=(await claimExternalLive(database,item.platform as 'youtube'|'twitch')).find(c=>c.external_streamer_id===item.id)!;
    expect(claim).toBeDefined();
    await finishExternalLive(database,claim,{streams:[live(item.video)],observedAt:new Date()});
  }
  for(const hostId of [host,secondHost]) for(const options of [{},{persistedOnly:true,limit:24}]) {
    const chips=await getStreamCollaborators(hostId,options);
    expect(chips).toHaveLength(2);
    expect(chips.map(c=>c.external?.activeStream?.platformVideoId).sort()).toEqual(cases.filter(c=>c.host===hostId).map(c=>c.video).sort());
    expect(chips.every(c=>c.external?.activeStream?.liveVerified)).toBe(true);
    const markup=renderToStaticMarkup(createElement(CollaboratorChips,{collabs:chips,locale:'en'}));
    expect(markup.match(/partner-badge--live/g)).toHaveLength(2);
  }
});

it.each(['youtube','twitch'] as const)('keeps %s chips, suggestions and page LIVE during bounded renewal handover, then expires unchanged evidence',async platform=>{
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
    VALUES(${host}::uuid,${person}::uuid,'approved')`);
  await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[live(platform==='youtube'?'ABCDEFGHIJK':'123456789')],observedAt:new Date()});
  await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '24 minutes' WHERE platform=${platform}`);
  await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '24 minutes' WHERE platform=${platform}`);
  for(const options of [{},{persistedOnly:true,limit:24}]) {
    const chips=await getStreamCollaborators(host,options);
    expect(chips[0]?.external?.activeStream).toMatchObject({platform,status:'live',liveVerified:true});
    expect(Date.parse(chips[0]!.external!.activeStream!.verifiedUntil!)-Date.now()).toBeGreaterThan(50_000);
  }
  expect((await getExternalCollaboratorCandidates(host)).map(c=>c.platform)).toEqual([platform]);
  const retained=await readExternalLive(person,platform,database);
  expect(retained?.state).toBe('live');
  expect(Date.now()-Date.parse(retained!.checkedAt!)).toBeGreaterThan(23*60_000);
  // Reading never renews the evidence clock or pushes the next check out.
  await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '26 minutes' WHERE platform=${platform}`);
  await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '26 minutes' WHERE platform=${platform}`);
  expect((await getStreamCollaborators(host,{persistedOnly:true,limit:24}))[0]?.external?.activeStream).toBeNull();
  expect(await getExternalCollaboratorCandidates(host)).toEqual([]);
  expect((await readExternalLive(person,platform,database))?.state).toBe('unavailable');
});

it.each(['youtube','twitch'] as const)('does not carry %s LIVE through confirmed offline, provider failure or a changed account',async platform=>{
  await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
    VALUES(${host}::uuid,${person}::uuid,'approved')`);
  await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[live()],observedAt:new Date()});
  for(const state of ['offline','unavailable']) {
    await database.execute(sql`UPDATE external_streamer_live_state SET state=${state},checked_at=now()-interval '22 minutes' WHERE platform=${platform}`);
    expect((await getStreamCollaborators(host,{persistedOnly:true,limit:24}))[0]?.external?.activeStream).toBeNull();
    expect(await getExternalCollaboratorCandidates(host)).toEqual([]);
    expect((await readExternalLive(person,platform,database))?.state).not.toBe('live');
  }
  await database.execute(sql`UPDATE external_streamer_live_state SET state='live',checked_at=now()-interval '22 minutes',account_key='different-account' WHERE platform=${platform}`);
  expect((await getStreamCollaborators(host,{persistedOnly:true,limit:24}))[0]?.external?.activeStream).toBeNull();
  expect(await getExternalCollaboratorCandidates(host)).toEqual([]);
  expect((await readExternalLive(person,platform,database))?.state).not.toBe('live');
});

describe('guests on other members\' streams', () => {
  const hostB = '44444444-4444-4444-8444-444444444444';
  const channelB = '55555555-5555-4555-8555-555555555555';
  const oldBroadcast = '66666666-6666-4666-8666-666666666666';
  const newBroadcast = '77777777-7777-4777-8777-777777777777';

  it('names only the hosts linked to the chosen broadcast, so a stale host keeps the guest', async () => {
    // Host A (the fixture host) went live ten hours before the guest's new
    // broadcast and is still linked to the guest's previous one; host B is
    // linked to the current broadcast.
    await database.$client.unsafe(`
      UPDATE stream SET actual_start_at = now() - interval '10 hours' WHERE id = '${host}';
      INSERT INTO channel(id,is_active,review_status,display_name) VALUES ('${channelB}',true,'approved','Host B');
      INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at) VALUES ('${hostB}','${channelB}','live',false,now() - interval '5 minutes');
      INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,title,status,actual_start_at,expires_at)
      VALUES ('${oldBroadcast}','${person}','youtube','OLDVIDEO001','old','ended',now() - interval '11 hours',now() - interval '1 hour'),
             ('${newBroadcast}','${person}','youtube','NEWVIDEO001','new','live',now() - interval '4 minutes',now() + interval '1 hour');
      INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status,raw_name,external_youtube_stream_id)
      VALUES ('${host}','${person}','approved','Fixture','${oldBroadcast}'),
             ('${hostB}','${person}','approved','Fixture','${newBroadcast}');
      INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,current_stream_id,state,checked_at)
      VALUES ('${person}','youtube','UCfixture','${newBroadcast}','live',now())
      ON CONFLICT (external_streamer_id,platform) DO UPDATE SET account_key=EXCLUDED.account_key,
        current_stream_id=EXCLUDED.current_stream_id,state='live',checked_at=now();
      -- Triggers may relink collaborator rows on insert; pin the stale state.
      UPDATE stream_collaborator SET external_youtube_stream_id='${oldBroadcast}' WHERE stream_id='${host}';
      UPDATE stream_collaborator SET external_youtube_stream_id='${newBroadcast}' WHERE stream_id='${hostB}';
    `);
    const guests = await getLiveGuestCandidates();
    expect(guests.map(g => [g.streamId, g.hosts.map(h => h.displayName)])).toEqual([[newBroadcast, ['Host B']]]);
    // On host A's page the own-host query has nothing current for this guest,
    // so the global row must survive client filtering there.
    const own = await getExternalCollaboratorCandidates(host);
    expect(own).toEqual([]);
    const offered = guestCandidates(guests, host, own.map(g => g.streamId));
    expect(offered.map(c => [c.id, c.guestOf])).toEqual([[newBroadcast, ['Host B']]]);
  });
});


describe('Twitch capacity and destination regression', () => {
  async function seedLive() {
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
      VALUES(${host}::uuid,${person}::uuid,'approved')`);
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{
      streams:[{...live('123456789'),broadcastId:'123456789'}],observedAt:new Date(),
    });
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    provider.youtube.mockResolvedValue({streams:[]});
  }
  async function reserve(viewer=false,archive=false) {
    return reserveExternalTwitch(database,{viewer,archive});
  }
  it.each([['twitch',25],['youtube',8]] as const)('renews the oldest trusted %s account before a full startup cohort',async(platform,limit)=>{
    await database.execute(sql`UPDATE stream SET actual_start_at=now()-interval '1 hour' WHERE id=${host}::uuid`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
      VALUES(${host}::uuid,${person}::uuid,'approved')`);
    const oldVideo=platform==='twitch'?'123456789':'ABCDEFGHIJK';
    const oldLive={...live(oldVideo,60*60_000),broadcastId:platform==='twitch'?oldVideo:undefined};
    await finishExternalLive(database,(await claimExternalLive(database,platform))[0]!,{streams:[oldLive],observedAt:new Date()});
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now()+interval '1 day' WHERE platform<>${platform}`);
    await database.execute(sql`UPDATE external_streamer_live_state SET wanted_until=now()-interval '1 hour',event_until=NULL,
      checked_at=now()-interval '20 minutes 1 second',next_check_at=now()-interval '1 second' WHERE platform=${platform}`);
    await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '20 minutes 1 second' WHERE platform=${platform}::platform`);

    // These accounts keep current event/viewer interest and recur every 30s.
    const newHost='44444444-4444-4444-8444-444444444444';
    await database.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at)
      VALUES(${newHost}::uuid,${channel}::uuid,'live',false,now())`);
    for(let i=1;i<=limit;i++) {
      const startupPerson=`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
      const account=platform==='twitch'?String(200+i):`UCstartup${String(i).padStart(4,'0')}`;
      await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,display_name)
        VALUES(${startupPerson}::uuid,'approved',${platform},${account},${`startup_${i}`},'Startup collaborator')`);
      await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status)
        VALUES(${newHost}::uuid,${startupPerson}::uuid,'approved')`);
    }
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE platform=${platform}
      AND external_streamer_id<>${person}::uuid AND wanted_until>now() AND next_check_at<=now()`)).toHaveLength(limit);
    provider.twitch.mockImplementation(async (accounts,_signal,onRequest)=>{
      onRequest('helix');
      return accounts.map((account:{key:string;handle:string})=>({accountId:account.key,handle:account.handle,
        stream:account.key==='99'?oldLive:{...live(String(100_000_000+Number(account.key))),broadcastId:String(100_000_000+Number(account.key))}}));
    });
    provider.known.mockResolvedValue([oldLive]);
    provider.youtube.mockImplementation(async (account:string)=>({streams:[live(`NEWVIEW${account.slice(-4)}`)]}));
    await drainExternalLive({database});
    if(platform==='twitch') {
      expect(provider.twitch).toHaveBeenCalledTimes(1);
      expect(provider.twitch.mock.calls[0]![0]).toHaveLength(limit);
      expect(provider.twitch.mock.calls[0]![0]).toContainEqual({key:'99',handle:'fixture'});
    } else {
      expect(provider.known).toHaveBeenCalledTimes(1);
      expect(provider.known.mock.calls[0]![0]).toEqual([oldVideo]);
      expect(provider.youtube).toHaveBeenCalledTimes(limit-1);
      expect(provider.twitch).not.toHaveBeenCalled();
    }
    expect(provider.archives).not.toHaveBeenCalled();
    expect((await database.execute(sql`SELECT state,checked_at>now()-interval '1 minute' AS renewed,
      next_check_at>now()+interval '19 minutes' AS normal_deadline FROM external_streamer_live_state
      WHERE external_streamer_id=${person}::uuid AND platform=${platform}`))[0])
      .toMatchObject({state:'live',renewed:true,normal_deadline:true});
    expect((await getExternalLive(person,platform,database))?.state).toBe('live');
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE platform=${platform}
      AND external_streamer_id<>${person}::uuid AND last_attempt_at IS NOT NULL
      AND next_check_at=last_attempt_at+interval '30 seconds'`)).toHaveLength(limit-1);
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE platform=${platform}
      AND external_streamer_id<>${person}::uuid AND last_attempt_at IS NULL AND next_check_at<=now()`)).toHaveLength(1);
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE lease_token IS NOT NULL`)).toHaveLength(0);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget`)).toHaveLength(0);
    expect(await database.execute(sql`SELECT 1 FROM external_twitch_archive_budget`)).toHaveLength(0);
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(platform==='twitch'?4:0);
  });
  it('selects current viewer demand before 25 older viewer archive companions at the claim limit',async()=>{
    // Build real viewer-origin pending archives without host/event priority.
    for(let i=1;i<=25;i++) {
      const archivePerson=`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
      await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,display_name)
        VALUES(${archivePerson}::uuid,'approved','twitch',${String(200+i)},${`archive_${i}`},'Archive viewer')`);
      await getExternalLive(archivePerson,'twitch',database,true);
    }
    const liveClaims=await claimExternalLive(database,'twitch');
    expect(liveClaims).toHaveLength(25);
    for(const claim of liveClaims) {
      const broadcast=String(100_000_000+Number(claim.account_key));
      await finishExternalLive(database,claim,{streams:[{...live(broadcast),broadcastId:broadcast}],observedAt:new Date()});
    }
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),wanted_until=now()+interval '1 hour' WHERE platform='twitch'`);
    const offlineClaims=await claimExternalLive(database,'twitch');
    expect(offlineClaims).toHaveLength(25);
    for(const claim of offlineClaims)
      await finishExternalLive(database,claim,{streams:[],observedAt:new Date()});
    await database.execute(sql`UPDATE external_streamer_live_state SET wanted_until=now()-interval '1 hour',event_until=NULL,
      next_check_at=now()-interval '2 hours' WHERE platform='twitch'`);
    expect(await database.execute(sql`SELECT 1 FROM stream_collaborator`)).toHaveLength(0);
    expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE jsonb_array_length(pending_archives)=1`)).toHaveLength(25);
    const archivesBefore=await database.execute(sql`SELECT external_streamer_id,state,checked_at,current_stream_id,pending_archives
      FROM external_streamer_live_state ORDER BY external_streamer_id`);

    // This page request is already due, but has a later deadline than the backlog.
    await getExternalLive(person,'twitch',database,true);
    await database.execute(sql`UPDATE external_live_control SET twitch_requests=1000`);
    await database.execute(sql`INSERT INTO external_refresh_viewer_budget VALUES('twitch',current_date,252)`);
    await database.execute(sql`INSERT INTO external_twitch_archive_budget VALUES(true,current_date,400)`);
    provider.twitch.mockImplementation(async (_accounts,_signal,onRequest)=>{
      onRequest('helix');return [{accountId:'99',handle:'fixture',stream:{...live('999999999'),broadcastId:'999999999'}}];
    });
    const logged=vi.spyOn(log,'info');
    try {
      await drainExternalLive({database});
      expect(provider.twitch).toHaveBeenCalledTimes(1);
      expect(provider.twitch.mock.calls[0]![0]).toEqual([{key:'99',handle:'fixture'}]);
      expect(provider.archives).not.toHaveBeenCalled();
      expect((await getExternalLive(person,'twitch',database))?.state).toBe('live');
      expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(1004);
      expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget WHERE platform='twitch'`))[0]!.units_reserved).toBe(256);
      expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(400);
      expect(await database.execute(sql`SELECT external_streamer_id,state,checked_at,current_stream_id,pending_archives
        FROM external_streamer_live_state WHERE external_streamer_id<>${person}::uuid ORDER BY external_streamer_id`)).toEqual(archivesBefore);
      expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE lease_token IS NOT NULL`)).toHaveLength(0);
      expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE external_streamer_id<>${person}::uuid
        AND failures=1 AND next_check_at>now()+interval '19 minutes'`)).toHaveLength(24);
      expect(await database.execute(sql`SELECT 1 FROM external_streamer_live_state WHERE external_streamer_id<>${person}::uuid
        AND failures=0 AND next_check_at<now()`)).toHaveLength(1);
      expect(logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1]).toMatchObject({claims:25,
        lanes:{viewer:{operations:1,accounts:1,reserved:4,helix:1,denied:1}},denied:{viewer:1},providerFailures:0});
    } finally {logged.mockRestore();}
  });
  it.each(['expired','unavailable'] as const)('retains the later bound broadcast when Twitch is %s despite a newer offline YouTube check',async state=>{
    await seedLive();
    const oldYoutube=live('ABCDEFGHIJK',2*60*60_000);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[oldYoutube],observedAt:new Date()});
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{
      streams:[{...oldYoutube,status:'ended',actualEndAt:new Date(Date.now()-60*60_000),hasArchive:true}],observedAt:new Date(),
    });
    const binding=(await database.execute(sql`SELECT external_youtube_stream_id,external_twitch_stream_id FROM stream_collaborator WHERE stream_id=${host}::uuid`))[0]!;
    expect(binding.external_youtube_stream_id).not.toBeNull();
    expect(binding.external_twitch_stream_id).not.toBeNull();
    expect((await getStreamCollaborators(host,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('twitch');
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,state==='expired'?{deferred:true}:{unavailable:true});
    if (state==='expired') {
      await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '26 minutes' WHERE platform='twitch'`);
      await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '26 minutes' WHERE platform='twitch'`);
    }
    const chips=await getStreamCollaborators(host,{persistedOnly:true});
    expect(chips[0]?.external?.permanentPlatform).toBe('twitch');
    expect(chips[0]?.external?.activeStream).toBeNull();
    expect(await getExternalCollaboratorCandidates(host)).toHaveLength(0);
    const html=renderToStaticMarkup(createElement(CollaboratorChips,{collabs:chips,locale:'en'}));
    expect(html).toContain(`/live/external/${person}/twitch`);
    expect(html).toContain('External twitch channel');
    expect(html).not.toContain('ts-watch-collabs__partner-badge--live');

    // Real broadcast recency is platform-neutral, unlike a hard-coded preference.
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{streams:[live('ZYXWVUTSRQP',0)],observedAt:new Date()});
    expect((await getStreamCollaborators(host,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('youtube');
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='youtube'`);
    await finishExternalLive(database,(await claimExternalLive(database,'youtube'))[0]!,{unavailable:true});
    expect((await getStreamCollaborators(host,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('youtube');
  });
  it('records one actual 429 failure while the same adapter locally defers a later batch',async()=>{
    await seedLive();
    const viewer='44444444-4444-4444-8444-444444444444';
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now()+interval '1 day'`);
    await database.execute(sql`INSERT INTO external_streamer(id,review_status,platform,platform_channel_id,platform_handle,display_name)
      VALUES(${viewer}::uuid,'approved','twitch','100','viewer','Viewer')`);
    await getExternalLive(viewer,'twitch',database,true);
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{
      streams:[{...live('987654321'),broadcastId:'987654321'}],observedAt:new Date(),
    });
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),wanted_until=now()+interval '1 hour' WHERE platform='twitch'`);
    const before=await database.execute(sql`SELECT external_streamer_id,checked_at,current_stream_id FROM external_streamer_live_state WHERE platform='twitch' ORDER BY external_streamer_id`);
    const http=vi.fn().mockResolvedValueOnce(Response.json({access_token:'fixture-token',expires_in:3600}))
      .mockResolvedValueOnce(new Response('',{status:429,headers:{'Ratelimit-Reset':String(Math.floor(Date.now()/1000)+60)}}));
    const adapter=new TwitchAdapter({clientId:'fixture-id',clientSecret:'fixture-secret',fetch:http});
    provider.twitch.mockImplementation(adapter.fetchLiveByAccounts.bind(adapter));
    provider.archives.mockImplementation(adapter.fetchArchivesByAccount.bind(adapter));
    const logged=vi.spyOn(log,'info');
    try {
      await drainExternalLive({database});
      expect(http).toHaveBeenCalledTimes(2); // OAuth and the first batch's Helix 429 only.
      expect(provider.twitch).toHaveBeenCalledTimes(2);
      expect(provider.archives).not.toHaveBeenCalled();
      const after=await database.execute(sql`SELECT external_streamer_id,state,checked_at,current_stream_id,failures,lease_token,
        next_check_at>now()+interval '19 minutes' AS backed_off FROM external_streamer_live_state WHERE platform='twitch' ORDER BY external_streamer_id`);
      // The 429 is a failure, not evidence: the broadcast verified live keeps LIVE (Oct 22).
      expect(after[0]).toMatchObject({...before[0],state:'live',failures:1,lease_token:null,backed_off:true});
      expect(after[1]).toMatchObject({...before[1],state:'live',failures:1,lease_token:null,backed_off:true});
      expect((await getExternalLive(viewer,'twitch',database))?.state).toBe('live');
      expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(8);
      expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget WHERE platform='twitch'`))[0]!.units_reserved).toBe(4);
      const report=logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1];
      expect(report).toMatchObject({providerFailures:1,lanes:{live:{reserved:4,oauth:1,helix:1},viewer:{reserved:4,oauth:0,helix:0}}});
    } finally {logged.mockRestore();}
  });
  it('charges both subsets for viewer-origin archive-only companions without a host',async()=>{
    await getExternalLive(person,'twitch',database,true);
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{
      streams:[{...live('123456789'),broadcastId:'123456789'}],observedAt:new Date(),
    });
    // A later viewer check finds the broadcast offline before its VOD exists.
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),wanted_until=now()+interval '1 hour' WHERE platform='twitch'`);
    await finishExternalLive(database,(await claimExternalLive(database,'twitch'))[0]!,{streams:[],observedAt:new Date()});
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now(),wanted_until=now()-interval '1 hour',event_until=NULL WHERE platform='twitch'`);
    expect(await database.execute(sql`SELECT 1 FROM stream_collaborator`)).toHaveLength(0);
    const before=(await database.execute(sql`SELECT state,checked_at,current_stream_id,pending_archives FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
    expect(before.pending_archives).toHaveLength(1);
    await database.execute(sql`INSERT INTO external_twitch_archive_budget VALUES(true,current_date,512)`);
    provider.twitch.mockImplementation(async (_accounts,_signal,onRequest)=>{onRequest('helix');return [];});
    provider.archives.mockImplementation(async (_id,_signal,onRequest)=>{onRequest('helix');return [];});
    await drainExternalLive({database});
    expect(provider.twitch).not.toHaveBeenCalled();
    expect(provider.archives).not.toHaveBeenCalled();
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(0);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget`)).toHaveLength(0);
    expect((await database.execute(sql`SELECT state,checked_at,current_stream_id,pending_archives,failures,lease_token,
      next_check_at>now()+interval '19 minutes' AS backed_off FROM external_streamer_live_state WHERE platform='twitch'`))[0])
      .toMatchObject({...before,failures:1,lease_token:null,backed_off:true});

    // With capacity, the companion and exact VOD lookup each debit both subsets.
    await database.execute(sql`UPDATE external_twitch_archive_budget SET units_reserved=0`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    await drainExternalLive({database});
    expect(provider.twitch).toHaveBeenCalledTimes(1);
    expect(provider.archives).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(8);
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(8);
    expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget WHERE platform='twitch'`))[0]!.units_reserved).toBe(8);
    await database.execute(sql`UPDATE external_refresh_viewer_budget SET units_reserved=256 WHERE platform='twitch'`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    await drainExternalLive({database});
    expect(provider.twitch).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(8);
  });
  it.each(['admission','adapter-before-http','after-http'] as const)('handles cancellation at %s without inventing evidence or refunding quota',async boundary=>{
    await seedLive();
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now()+interval '1 day' WHERE platform='youtube'`);
    const before=(await database.execute(sql`SELECT checked_at,current_stream_id FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
    const controller=new AbortController();
    let dispatches=0;
    provider.twitch.mockImplementation(async (_accounts,signal,onRequest)=>{
      // Models the adapter's cached-token await before Helix dispatch.
      await Promise.resolve();
      if (boundary==='after-http') {onRequest('helix');dispatches++;}
      if (boundary!=='admission') controller.abort();
      signal.throwIfAborted();
      throw new Error('Expected fixture cancellation');
    });
    const logged=vi.spyOn(log,'info');
    try {
      if (boundary==='admission') {
        let drain: Promise<void> | undefined;
        await database.$client.begin(async locker=>{
          await locker`SELECT id FROM external_live_control FOR UPDATE`;
          drain=drainExternalLive({database,signal:controller.signal});
          await vi.waitFor(async()=>{
            const waiting=await database.execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%reserve_external_twitch%'`);
            expect(waiting).toHaveLength(1);
          },{timeout:2000,interval:20});
          controller.abort();
        });
        await drain;
      } else await drainExternalLive({database,signal:controller.signal});
      const afterDispatch=boundary==='after-http';
      expect(dispatches).toBe(afterDispatch?1:0);
      const after=(await database.execute(sql`SELECT state,checked_at,current_stream_id,failures,lease_token,
        next_check_at>now()+interval '19 minutes' AS backed_off FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
      // Even a dispatched, failed request keeps the verified live broadcast (Oct 22).
      expect(after).toMatchObject({...before,state:'live',failures:1,lease_token:null,backed_off:true});
      expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(4);
      expect(await getExternalCollaboratorCandidates(host)).toHaveLength(1);
      const report=logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1];
      expect(report).toMatchObject({providerFailures:afterDispatch?1:0,lanes:{live:{reserved:4,oauth:0,helix:afterDispatch?1:0}}});
    } finally {logged.mockRestore();}
  });
  it('reports bounded lane/HTTP accounting and separates budget denial from provider error',async()=>{
    const logged=vi.spyOn(log,'info');
    try {
      await seedLive();
      provider.twitch.mockImplementation(async (_accounts,_signal,onRequest)=>{
        onRequest('oauth'); onRequest('helix'); return [];
      });
      provider.archives.mockImplementation(async (_id,_signal,onRequest)=>{onRequest('helix'); return [];});
      await drainExternalLive({database});
      let report=logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1];
      expect(report).toMatchObject({claims:1,lanes:{live:{operations:1,accounts:1,reserved:4,oauth:1,helix:1},archive:{operations:1,accounts:1,reserved:4,oauth:0,helix:1}},providerFailures:0});
      await database.execute(sql`UPDATE external_live_control SET twitch_requests=4096`);
      await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
      await drainExternalLive({database});
      report=logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1];
      expect(report).toMatchObject({denied:{total:1},providerFailures:0,lanes:{live:{reserved:0,oauth:0,helix:0}}});
      await database.execute(sql`UPDATE external_live_control SET twitch_requests=0`);
      await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
      provider.twitch.mockRejectedValue(new Error('provider text must not be logged'));
      await drainExternalLive({database});
      report=logged.mock.calls.findLast(c=>c[0]==='external Twitch refresh')?.[1];
      expect(report).toMatchObject({providerFailures:1,denied:{total:0}});
      expect(JSON.stringify(report)).not.toContain('provider text');
    } finally {logged.mockRestore();}
  });
  it('preserves old caller limits and old tallies while enabling the partitioned worker', async()=>{
    await database.execute(sql`UPDATE external_live_control SET twitch_requests=512`);
    await database.execute(sql`INSERT INTO external_refresh_viewer_budget VALUES('twitch',current_date,48)`);
    await applyTwitchBudget();
    expect((await database.execute(sql`SELECT reserve_external_refresh('twitch',4,false) AS ok`))[0]!.ok).toBe(false);
    expect(await reserve(true)).toBe('admitted');
    expect((await database.execute(sql`SELECT twitch_requests FROM external_live_control`))[0]!.twitch_requests).toBe(516);
    expect((await database.execute(sql`SELECT units_reserved FROM external_refresh_viewer_budget`))[0]!.units_reserved).toBe(52);
  });
  it('enforces archive/viewer subsets concurrently, rolls back partial debits, and leaves live capacity',async()=>{
    await database.execute(sql`INSERT INTO external_twitch_archive_budget VALUES(true,current_date,508)`);
    const results=await Promise.all(Array.from({length:8},()=>reserve(false,true)));
    expect(results.filter(r=>r==='admitted')).toHaveLength(1);
    expect(results.filter(r=>r==='archive')).toHaveLength(7);
    expect(await reserve(true,true)).toBe('archive');
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget`)).toHaveLength(0);
    expect(await reserve()).toBe('admitted');
    await database.execute(sql`UPDATE external_live_control SET twitch_requests=4096`);
    await database.execute(sql`UPDATE external_twitch_archive_budget SET units_reserved=0`);
    expect(await reserve(true,true)).toBe('total');
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(0);
    expect(await database.execute(sql`SELECT 1 FROM external_refresh_viewer_budget`)).toHaveLength(0);
  });
  it('uses UTC regardless of session timezone, resets naturally, and rejects future ledgers/disabled/invalid calls',async()=>{
    const day=(await database.execute(sql`SELECT (now() AT TIME ZONE 'UTC')::date::text AS d`))[0]!.d;
    await database.execute(sql`UPDATE external_live_control SET twitch_day=${day}::date-1,twitch_requests=4096`);
    await database.execute(sql`INSERT INTO external_refresh_viewer_budget VALUES('twitch',${day}::date-1,256)`);
    await database.execute(sql`INSERT INTO external_twitch_archive_budget VALUES(true,${day}::date-1,512)`);
    await database.transaction(async tx=>{
      await tx.execute(sql`SET LOCAL TIME ZONE 'Pacific/Kiritimati'`);
      expect(await reserveExternalTwitch(tx,{viewer:true,archive:true})).toBe('admitted');
    });
    expect((await database.execute(sql`SELECT twitch_day::text AS d,twitch_requests FROM external_live_control`))[0]).toEqual({d:day,twitch_requests:4});
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(4);
    await database.execute(sql`UPDATE external_twitch_archive_budget SET usage_date=${day}::date+1`);
    expect(await reserve(true,true)).toBe('archive');
    await database.execute(sql`UPDATE external_live_control SET enabled=false`);
    expect(await reserve()).toBe('disabled');
    for (const role of ['anon','authenticated']) {
      expect((await database.execute(sql`SELECT has_function_privilege(${role},'reserve_external_twitch(integer,boolean,boolean)','EXECUTE') AS ok`))[0]!.ok).toBe(false);
      expect((await database.execute(sql`SELECT has_table_privilege(${role},'external_twitch_archive_budget','SELECT,INSERT,UPDATE,DELETE') AS ok`))[0]!.ok).toBe(false);
    }
    expect((await database.execute(sql`SELECT reserve_external_twitch(1,false,false) AS reason`))[0]!.reason).toBe('invalid');
    expect((await database.execute(sql`SELECT reserve_external_twitch(4,NULL,false) AS reason`))[0]!.reason).toBe('invalid');
  });
  it('retains real LIVE evidence on quota deferral, expires it on time, and keeps Twitch despite YouTube primary',async()=>{
    await seedLive();
    const before=(await database.execute(sql`SELECT checked_at,current_stream_id FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
    await database.execute(sql`UPDATE external_live_control SET twitch_requests=4096`);
    await drainExternalLive({database});
    expect(provider.twitch).not.toHaveBeenCalled();
    const after=(await database.execute(sql`SELECT state,checked_at,current_stream_id,failures,lease_token,
      next_check_at>now()+interval '19 minutes' AS backed_off FROM external_streamer_live_state WHERE platform='twitch'`))[0]!;
    expect(after).toMatchObject({...before,state:'live',failures:1,lease_token:null,backed_off:true});
    expect(await getExternalCollaboratorCandidates(host)).toHaveLength(1);
    await requestExternalLive(database,person,'twitch');
    expect(await claimExternalLive(database,'twitch')).toHaveLength(0);
    await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '26 minutes' WHERE platform='twitch'`);
    expect(await getExternalCollaboratorCandidates(host)).toHaveLength(0);
    const chips=await getStreamCollaborators(host,{persistedOnly:true,limit:24});
    expect(chips[0]?.external?.permanentPlatform).toBe('twitch');
    expect(chips[0]?.external?.activeStream).toBeNull();
    const html=renderToStaticMarkup(createElement(CollaboratorChips,{collabs:chips,locale:'en'}));
    expect(html).toContain(`/live/external/${person}/twitch`);
    expect(html).toContain('External twitch channel');
    expect(html).not.toContain('External youtube channel');
    expect(html).not.toContain('ts-watch-collabs__partner-badge--live');
  });
  it('keeps the exact bound Twitch destination after provider failure, but never after an account replacement or on an unrelated host',async()=>{
    await seedLive();
    provider.twitch.mockRejectedValue(new Error('upstream failed'));
    await drainExternalLive({database});
    // The failure keeps the verified live broadcast (Oct 22) until its
    // 25-minute evidence limit; the destination below outlives it.
    expect((await getExternalLive(person,'twitch',database))?.state).toBe('live');
    await database.execute(sql`UPDATE external_streamer_live_state SET checked_at=now()-interval '26 minutes' WHERE platform='twitch'`);
    await database.execute(sql`UPDATE external_stream SET last_polled_at=now()-interval '26 minutes' WHERE platform='twitch'`);
    expect((await getExternalLive(person,'twitch',database))?.state).toBe('unavailable');
    expect((await getStreamCollaborators(host,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('twitch');
    const second='22222222-2222-4222-8222-222222222223';
    await database.execute(sql`INSERT INTO stream(id,channel_id,status,is_hidden,actual_start_at) VALUES(${second}::uuid,${channel}::uuid,'live',false,now())`);
    await database.execute(sql`INSERT INTO stream_collaborator(stream_id,external_streamer_id,review_status) VALUES(${second}::uuid,${person}::uuid,'approved')`);
    expect((await getStreamCollaborators(second,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('youtube');
    await database.execute(sql`UPDATE external_streamer SET secondary_channel_id='100' WHERE id=${person}::uuid`);
    expect((await getStreamCollaborators(host,{persistedOnly:true}))[0]?.external?.permanentPlatform).toBe('youtube');
  });
  it('charges archive-only companion checks, never spends live capacity after archive exhaustion, and keeps fresh live evidence on archive denial',async()=>{
    await seedLive();
    provider.twitch.mockResolvedValue([]);
    provider.archives.mockResolvedValue([]);
    await drainExternalLive({database});
    expect(provider.archives).toHaveBeenCalledTimes(1);
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(4);
    await database.execute(sql`UPDATE stream SET status='ended',actual_end_at=now()`);
    await database.execute(sql`UPDATE external_streamer_live_state SET event_until=now()-interval '1 hour',wanted_until=now()-interval '1 hour',next_check_at=now() WHERE platform='twitch'`);
    await drainExternalLive({database});
    expect((await database.execute(sql`SELECT units_reserved FROM external_twitch_archive_budget`))[0]!.units_reserved).toBe(12);
    await database.execute(sql`UPDATE external_twitch_archive_budget SET units_reserved=512`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    const count=provider.twitch.mock.calls.length;
    await drainExternalLive({database});
    expect(provider.twitch).toHaveBeenCalledTimes(count);
    await database.execute(sql`UPDATE stream SET status='live',actual_start_at=now()`);
    await database.execute(sql`UPDATE external_streamer_live_state SET next_check_at=now() WHERE platform='twitch'`);
    provider.twitch.mockResolvedValue([{accountId:'99',handle:'fixture',stream:{...live('234567890',0),broadcastId:'234567890'}}]);
    await drainExternalLive({database});
    expect(provider.twitch).toHaveBeenCalledTimes(count+1);
    expect((await getExternalLive(person,'twitch',database))?.state).toBe('live');
  });
});
