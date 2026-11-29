import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import type { SQL } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the real worker selection/upsert and the real web chip query against
// PostgreSQL. Only upstream availability and the unrelated roster cache are
// stubbed; no SQL response, materialized page, or chip result is mocked.
const io = vi.hoisted(() => ({
  execute: vi.fn(), snapshot: vi.fn(), quota: vi.fn(), orm: null as unknown,
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<object>(), getDb: () => io.orm ?? { execute: io.execute },
}));
vi.mock('../../../worker/src/lib/db', () => ({ db: () => ({ execute: io.execute }) }));
vi.mock('../../../worker/src/lib/quota', () => ({ getQuotaSnapshot: io.quota }));
vi.mock('../../../worker/src/lib/log', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tsukimi/platform', async (original) => ({
  ...await original<object>(), youtubeAdapter: { fetchChannelSnapshot: io.snapshot },
}));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: unknown) => fn }));
vi.mock('@/lib/streams/collab', async (original) => ({
  ...await original<object>(), loadCollabLookup: async () => ({ channels: [] }),
}));

import { getStreamCollaborators } from './queries';
import { loadCollabSnapshot } from './refresh-query';
import { getExternalCollaboratorCandidates, getLiveCollaboratorStreams, getLiveGuestCandidates } from '@/lib/streams/multi-view-suggest';
import { getOngoingEventMultiViews } from '@/lib/events/ongoing';
import { getStreamEventParticipation } from '@/lib/events/queries';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';
import {
  REFRESH_COOLDOWN_MS, refreshExternalStreamsForLiveHosts, resetExternalRefreshCooldowns,
} from '../../../worker/src/lib/refresh-external-streams';

import { resetYoutubeLiveRefreshBudget } from '../../../worker/src/lib/youtube-live-refresh-budget';

const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
// Query-builder readers (event previews) run on a real drizzle client; raw
// `execute` stays on the shared spy so read counts keep covering every path.
io.orm = new Proxy(drizzle(pg), { get(target, property) {
  if (property === 'execute') return io.execute;
  const value = Reflect.get(target, property);
  return typeof value === 'function' ? value.bind(target) : value;
} });
const db = { execute: io.execute } as never;
const HOST = '00000000-0000-4000-8000-000000000001';
const CHANNEL = '00000000-0000-4000-8000-000000000002';
const GUEST = '00000000-0000-4000-8000-000000000003';
const VIDEO = 'current-live';

beforeAll(async () => {
  io.execute.mockImplementation(async (statement: SQL) => {
    const query = dialect.sqlToQuery(statement);
    return (await pg.query(query.sql, query.params)).rows;
  });
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0071_youtube_live_refresh_budget.sql', import.meta.url), 'utf8'));
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0082_youtube_live_refresh_budget_5000.sql', import.meta.url), 'utf8'));
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0084_external_refresh_viewer_budget.sql', import.meta.url), 'utf8'));
  await pg.exec(`
    CREATE TYPE review_status AS ENUM ('pending','approved','rejected');
    CREATE TYPE stream_status AS ENUM ('scheduled','live','ended');
    CREATE TABLE channel (id uuid PRIMARY KEY, slug text, display_name text,
      avatar_url text, is_active boolean, review_status review_status);
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid, platform text,
      platform_video_id text, title text, description text, status stream_status,
      is_hidden boolean DEFAULT false, actual_start_at timestamptz, actual_end_at timestamptz,
      scheduled_start_at timestamptz, created_at timestamptz DEFAULT now(),
      thumbnail_url text, concurrent_viewers int);
    CREATE TABLE channel_platform_link (channel_id uuid, platform text, platform_handle text);
    CREATE TABLE stream_event (id uuid PRIMARY KEY, slug text, title text);
    CREATE TABLE stream_classification (stream_id uuid);
    CREATE TABLE stream_event_stream (stream_id uuid, event_id uuid);
    CREATE TABLE external_streamer (id uuid PRIMARY KEY, platform text,
      platform_handle text, platform_channel_id text, channel_url text, raw_name text,
      display_name text, avatar_url text, review_status review_status,
      secondary_platform text, secondary_handle text, secondary_channel_id text,
      updated_at timestamptz DEFAULT now());
    CREATE TABLE stream_collaborator (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      stream_id uuid, external_streamer_id uuid, matched_channel_id uuid,
      raw_name text, review_status review_status, confidence real,
      created_at timestamptz DEFAULT now());
    CREATE TABLE external_stream (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      external_streamer_id uuid, platform text, platform_video_id text, title text,
      description text, thumbnail_url text, status stream_status,
      scheduled_start_at timestamptz, actual_start_at timestamptz, actual_end_at timestamptz,
      detected_via_stream_id uuid, expires_at timestamptz, last_polled_at timestamptz,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
      UNIQUE(platform, platform_video_id));
  `);
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0080_external_live_destinations.sql',import.meta.url),'utf8'));
});

beforeEach(async () => {
  resetExternalRefreshCooldowns();
  resetYoutubeLiveRefreshBudget();
  io.snapshot.mockReset();
  io.quota.mockReset().mockResolvedValue({ mode: 'normal', pct: 0.35 });
  await pg.exec(`UPDATE external_live_control SET enabled=false;
    TRUNCATE youtube_live_refresh_budget,external_stream,stream_collaborator,external_streamer,
    stream_classification,stream_event_stream,stream_event,channel_platform_link,stream,channel CASCADE;
    INSERT INTO channel VALUES ('${CHANNEL}','host','Host',NULL,true,'approved');
    INSERT INTO stream (id,channel_id,platform,platform_video_id,title,status,actual_start_at)
      VALUES ('${HOST}','${CHANNEL}','youtube','host-live','APEX with guest','live',now()-interval '1 hour');
    INSERT INTO stream_classification VALUES ('${HOST}');
    INSERT INTO external_streamer (id,platform,platform_handle,platform_channel_id,
      raw_name,display_name,review_status) VALUES ('${GUEST}','youtube','@guest','UCguest','Guest','Guest','approved');
    INSERT INTO stream_collaborator (stream_id,external_streamer_id,raw_name,review_status,confidence)
      VALUES ('${HOST}','${GUEST}','Guest','approved',1);
    INSERT INTO external_stream (external_streamer_id,platform,platform_video_id,title,status,
      scheduled_start_at,expires_at,last_polled_at,detected_via_stream_id)
      VALUES ('${GUEST}','youtube','future-reveal','Costume reveal','scheduled',now()+interval '4 hours',
        now()+interval '40 hours',now()-interval '21 minutes','${HOST}');
  `);
});
afterAll(async () => { await pg.close(); });
afterEach(() => { invalidatePublicReads(); vi.unstubAllEnvs(); });

function broadcast(status: 'live' | 'scheduled' = 'live') {
  return {
    platformVideoId: status === 'live' ? VIDEO : 'future-reveal',
    title: status === 'live' ? 'Ranked today' : 'Costume reveal', description: null,
    thumbnailUrl: null, status,
    scheduledStartAt: status === 'scheduled' ? new Date(Date.now() + 4 * 3600_000) : null,
    actualStartAt: status === 'live' ? new Date(Date.now() - 5 * 60_000) : null,
    actualEndAt: null, hasArchive: false, concurrentViewers: 123, isMembersOnly: false,
  };
}
const snapshot = (live = true) => ({
  channel: { avatarUrl: null }, streams: live ? [broadcast('scheduled'), broadcast()] : [broadcast('scheduled')],
});
const chip = async () => (await getStreamCollaborators(HOST))[0]?.external?.activeStream;

describe('collaborator live discovery through worker, PostgreSQL and web query', () => {
  it('feeds permanent chips and both multiview readers from an actual reviewer write, preserving old host links',async()=>{
    vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED','1');
    await pg.exec(`UPDATE external_live_control SET enabled=true;
      UPDATE external_stream SET status='live',actual_start_at=now()-interval '5 minutes',last_polled_at=now(),expires_at=now()+interval '1 day';`);
    const chips=await getStreamCollaborators(HOST);
    expect(chips[0]?.external?.permanentPlatform).toBe('youtube');
    expect(chips[0]?.external?.activeStream?.status).toBe('live');
    const candidates=await getExternalCollaboratorCandidates(HOST);
    expect(candidates).toHaveLength(1);expect(candidates[0]?.externalStreamerId).toBe(GUEST);
    expect((await getLiveCollaboratorStreams(HOST)).some(c=>c.kind==='external')).toBe(true);
    const refreshed=await loadCollabSnapshot(HOST);
    expect(refreshed?.external[0]?.externalStreamerId).toBe(GUEST);
    await pg.exec(`UPDATE stream SET status='ended' WHERE id='${HOST}';
      INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,actual_start_at,expires_at,last_polled_at)
      VALUES('${GUEST}','youtube','later-live','Later','live',now(),now()+interval '1 day',now());`);
    const historical=await getStreamCollaborators(HOST);
    expect(historical[0]?.external?.activeStream?.platformVideoId).toBe('future-reveal');
    expect(historical[0]?.external?.permanentPlatform).toBeUndefined();
  });
  it('reuses live suggestions and event participation while preserving visibility after invalidation', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    await pg.exec(`
      INSERT INTO channel SELECT gen_random_uuid(),'peer-'||g,'Peer '||g,NULL,true,'approved'
        FROM generate_series(1,6) g;
      INSERT INTO stream (id,channel_id,platform,platform_video_id,title,status,actual_start_at)
        SELECT gen_random_uuid(),id,'youtube',slug,display_name,'live',now()-interval '1 hour'
        FROM channel WHERE slug LIKE 'peer-%';
      INSERT INTO stream_event VALUES ('00000000-0000-4000-8000-000000000004','public-event','Public event');
      INSERT INTO stream_event_stream SELECT id,'00000000-0000-4000-8000-000000000004' FROM stream;
      INSERT INTO stream_collaborator (stream_id,matched_channel_id,raw_name,review_status,confidence)
        SELECT '${HOST}',id,display_name,'approved',1 FROM channel WHERE slug='peer-1';
    `);
    io.execute.mockClear();
    const live = await getLiveCollaboratorStreams(HOST);
    const event = await getStreamEventParticipation(HOST);
    expect(live.some((c) => c.kind === 'roster' && c.candidate.platformVideoId === 'peer-1')).toBe(true);
    expect(event!.participants).toHaveLength(6);
    const coldReads = io.execute.mock.calls.length;
    expect(await getLiveCollaboratorStreams(HOST)).toEqual(live);
    expect(await getStreamEventParticipation(HOST)).toEqual(event);
    expect(io.execute).toHaveBeenCalledTimes(coldReads);
    await pg.exec("UPDATE stream SET is_hidden=true WHERE platform_video_id='peer-1'");
    invalidatePublicReads('streams');
    expect((await getLiveCollaboratorStreams(HOST)).some((c) => c.kind === 'roster')).toBe(false);
    expect((await getStreamEventParticipation(HOST))!.participants).toHaveLength(5);
    expect(io.execute.mock.calls.length).toBeGreaterThan(coldReads);
  });

  it('reuses public chips and external candidates, then honors local moderation invalidation', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    await pg.exec("UPDATE external_stream SET status='live'");
    io.execute.mockClear();
    const first = await getStreamCollaborators(HOST);
    const candidates = await getExternalCollaboratorCandidates(HOST);
    expect(first).toHaveLength(1); expect(candidates).toHaveLength(1);
    const coldReads = io.execute.mock.calls.length;
    expect(await getStreamCollaborators(HOST)).toEqual(first);
    expect(await getExternalCollaboratorCandidates(HOST)).toEqual(candidates);
    expect(io.execute).toHaveBeenCalledTimes(coldReads);
    await pg.exec("UPDATE external_streamer SET review_status='rejected'");
    invalidatePublicReads('collab-lookup');
    expect(await getStreamCollaborators(HOST)).toEqual([]);
    expect(await getExternalCollaboratorCandidates(HOST)).toEqual([]);
    expect(io.execute).toHaveBeenCalledTimes(coldReads * 2);
  });

  it('hides an approved guest whose only link to this host was explicitly rejected', async () => {
    await pg.exec("UPDATE external_stream SET status='live'");
    // Pending links keep the approve-the-person-once behaviour.
    await pg.exec("UPDATE stream_collaborator SET review_status='pending'");
    expect(await getStreamCollaborators(HOST)).toHaveLength(1);
    expect(await getExternalCollaboratorCandidates(HOST)).toHaveLength(1);
    // A reviewer rejection of this one mention (credit, absence, wrong
    // person) must hold even though the identity stays approved elsewhere.
    await pg.exec("UPDATE stream_collaborator SET review_status='rejected'");
    expect(await getStreamCollaborators(HOST)).toEqual([]);
    expect(await getExternalCollaboratorCandidates(HOST)).toEqual([]);
    expect((await getLiveCollaboratorStreams(HOST)).some((c) => c.kind === 'external')).toBe(false);
  });

  it('keeps a rejected duplicate mention from supplying the snapshot’s live broadcast', async () => {
    vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
    // A pending duplicate keeps the guest visible; only the rejected row is
    // bound to the live broadcast (bound before it was rejected).
    await pg.exec(`UPDATE external_live_control SET enabled=true;
      INSERT INTO stream_collaborator (stream_id,external_streamer_id,raw_name,review_status,confidence)
        VALUES ('${HOST}','${GUEST}','@guest','pending',1);
      UPDATE external_stream SET status='live',actual_start_at=now()-interval '5 minutes',last_polled_at=now(),expires_at=now()+interval '1 day';
      UPDATE stream_collaborator SET external_youtube_stream_id=NULL WHERE raw_name='@guest';
      UPDATE stream_collaborator SET review_status='rejected' WHERE raw_name='Guest';`);
    const snapshot = await loadCollabSnapshot(HOST);
    expect(snapshot?.chips).toHaveLength(1);
    expect(snapshot?.external).toEqual([]);
    expect(await getExternalCollaboratorCandidates(HOST)).toEqual([]);
    // Control: a non-rejected row bound to the same broadcast keeps it eligible.
    await pg.exec(`UPDATE stream_collaborator SET external_youtube_stream_id=
      (SELECT id FROM external_stream WHERE platform_video_id='future-reveal') WHERE raw_name='@guest'`);
    expect((await loadCollabSnapshot(HOST))?.external).toHaveLength(1);
  });

  it('keeps a rejected mention from supplying an ended host chip’s broadcast link', async () => {
    vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
    const OTHER_HOST = '00000000-0000-4000-8000-000000000009';
    await pg.exec(`UPDATE external_live_control SET enabled=true;
      UPDATE stream SET status='ended',actual_end_at=now()-interval '10 minutes' WHERE id='${HOST}';
      UPDATE stream_collaborator SET review_status='pending';
      INSERT INTO external_stream (external_streamer_id,platform,platform_video_id,title,status,
        actual_start_at,expires_at,last_polled_at,detected_via_stream_id)
        VALUES ('${GUEST}','youtube','elsewhere-live','Elsewhere','live',now()-interval '1 hour',
          now()+interval '1 day',now(),'${OTHER_HOST}');
      INSERT INTO stream_collaborator (stream_id,external_streamer_id,raw_name,review_status,confidence,external_youtube_stream_id)
        SELECT '${HOST}','${GUEST}','@guest','rejected',1,id FROM external_stream WHERE platform_video_id='elsewhere-live';`);
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal' });
    await pg.exec("UPDATE stream_collaborator SET review_status='pending' WHERE raw_name='@guest'");
    expect(await chip()).toMatchObject({ platformVideoId: 'elsewhere-live' });
  });

  it('drops a rejected host link from event previews and the all-live guest list', async () => {
    vi.stubEnv('EXTERNAL_LIVE_PAGES_ENABLED', '1');
    const PEER_CHANNEL = '00000000-0000-4000-8000-000000000005';
    const PEER = '00000000-0000-4000-8000-000000000006';
    const EVENT = '00000000-0000-4000-8000-000000000007';
    await pg.exec(`ALTER TABLE stream_event ADD COLUMN IF NOT EXISTS event_tag text,
        ADD COLUMN IF NOT EXISTS description jsonb, ADD COLUMN IF NOT EXISTS banner_hidden boolean DEFAULT false,
        ADD COLUMN IF NOT EXISTS starts_at timestamptz, ADD COLUMN IF NOT EXISTS ends_at timestamptz;
      UPDATE external_live_control SET enabled=true;
      INSERT INTO channel VALUES ('${PEER_CHANNEL}','peer','Peer',NULL,true,'approved');
      INSERT INTO stream (id,channel_id,platform,platform_video_id,title,status,actual_start_at)
        VALUES ('${PEER}','${PEER_CHANNEL}','youtube','peer-live','Peer','live',now()-interval '1 hour');
      INSERT INTO stream_event (id,slug,title) VALUES ('${EVENT}','event','Event');
      INSERT INTO stream_event_stream VALUES ('${HOST}','${EVENT}'),('${PEER}','${EVENT}');
      UPDATE external_stream SET status='live',actual_start_at=now()-interval '5 minutes',last_polled_at=now(),expires_at=now()+interval '1 day';
      UPDATE stream_collaborator SET review_status='rejected';`);
    // The host's only mention is rejected, though it is still bound to the broadcast.
    expect((await getOngoingEventMultiViews())[0]?.externals).toEqual([]);
    expect(await getLiveGuestCandidates()).toEqual([]);
    await pg.exec(`INSERT INTO stream_collaborator (stream_id,external_streamer_id,raw_name,review_status,confidence,external_youtube_stream_id)
      SELECT '${PEER}','${GUEST}','Guest','pending',1,id FROM external_stream WHERE platform_video_id='future-reveal'`);
    expect((await getOngoingEventMultiViews())[0]?.externals.map((e) => e.platformVideoId)).toEqual(['future-reveal']);
    expect((await getLiveGuestCandidates())[0]?.hosts.map((h) => h.streamId)).toEqual([PEER]);
  });

  it('replaces Uruca’s stale live broadcast through the real sweep, DB and chip query', async () => {
    await pg.exec("UPDATE external_stream SET platform_video_id='kDhud_FsLY4',status='live',actual_start_at=now()-interval '10 hours',last_polled_at=now()-interval '9 hours'");
    expect(await chip()).toMatchObject({ platformVideoId: 'kDhud_FsLY4', status: 'live' });
    const next = { ...broadcast(), platformVideoId: 'HVh68nCHHu0' };
    io.snapshot.mockResolvedValue({ channel: { avatarUrl: null }, streams: [next] });
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ refreshed: 1 });
    expect(await chip()).toMatchObject({ platformVideoId: 'HVh68nCHHu0', status: 'live' });
    expect((await pg.query("SELECT status FROM external_stream WHERE platform_video_id='kDhud_FsLY4'")).rows)
      .toEqual([{ status: 'ended' }]);
    const result = await loadCollabSnapshot(HOST);
    expect(result?.external[0]?.platformVideoId).toBe('HVh68nCHHu0');
    resetExternalRefreshCooldowns();
    resetYoutubeLiveRefreshBudget();
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    expect(io.snapshot).toHaveBeenCalledTimes(1);
  });

  it('preserves a stale YouTube live page on upstream failure or quota denial', async () => {
    await pg.exec("UPDATE external_stream SET status='live',actual_start_at=now()-interval '10 hours',last_polled_at=now()-interval '9 hours'");
    io.quota.mockResolvedValue({ mode: 'stop', pct: 0.95 });
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ skippedQuota: 1 });
    expect(io.snapshot).not.toHaveBeenCalled();
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal', status: 'live' });
    resetExternalRefreshCooldowns(); resetYoutubeLiveRefreshBudget();
    io.quota.mockResolvedValue({ mode: 'normal', pct: 0.35 });
    io.snapshot.mockRejectedValue(new Error('upstream unavailable'));
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ refreshed: 0 });
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal', status: 'live' });
    expect((await pg.query('SELECT units_reserved FROM youtube_live_refresh_budget')).rows)
      .toEqual([{ units_reserved: 4 }]);
  });

  it('finds a live POV despite a later waiting room and switches the chip without deleting the schedule', async () => {
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal', status: 'scheduled' });
    io.snapshot.mockResolvedValue(snapshot());
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 1, refreshed: 1 });
    expect(io.snapshot).toHaveBeenCalledTimes(1);
    expect(io.snapshot).toHaveBeenCalledWith('UCguest', { lastPolledAt: null }, expect.any(Object));
    expect(await chip()).toMatchObject({ platform: 'youtube', platformVideoId: VIDEO, status: 'live', liveVerified: true });
    const rows = (await pg.query('SELECT platform_video_id,status,detected_via_stream_id FROM external_stream ORDER BY platform_video_id')).rows;
    expect(rows).toEqual([
      { platform_video_id: VIDEO, status: 'live', detected_via_stream_id: HOST },
      { platform_video_id: 'future-reveal', status: 'scheduled', detected_via_stream_id: HOST },
    ]);
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    expect(io.snapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps an unknown upstream failure pending, throttles retries, then recovers through the same flow', async () => {
    const now = Date.now();
    io.snapshot.mockRejectedValueOnce(new Error('upstream unavailable')).mockResolvedValue(snapshot());
    expect(await refreshExternalStreamsForLiveHosts(db, { now })).toMatchObject({ attempted: 1, refreshed: 0 });
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal', status: 'scheduled' });
    expect(await refreshExternalStreamsForLiveHosts(db, { now: now + REFRESH_COOLDOWN_MS - 1 }))
      .toMatchObject({ attempted: 0 });
    expect(io.snapshot).toHaveBeenCalledTimes(1);
    expect(await refreshExternalStreamsForLiveHosts(db, { now: now + REFRESH_COOLDOWN_MS }))
      .toMatchObject({ attempted: 1, refreshed: 1 });
    expect(await chip()).toMatchObject({ platformVideoId: VIDEO, status: 'live' });
  });

  it('does not invent a live page when only the waiting room exists, even after process cooldown loss', async () => {
    io.snapshot.mockResolvedValue(snapshot(false));
    await refreshExternalStreamsForLiveHosts(db);
    expect(await chip()).toMatchObject({ platformVideoId: 'future-reveal', status: 'scheduled' });
    resetExternalRefreshCooldowns();
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    expect(io.snapshot).toHaveBeenCalledTimes(1);
  });

  it.each(['live-only', 'stop'])('retains the %s quota gate and retries no sooner than 20 minutes', async (mode) => {
    const now = Date.now();
    io.quota.mockResolvedValue({ mode });
    expect(await refreshExternalStreamsForLiveHosts(db, { now })).toMatchObject({ attempted: 1, skippedQuota: 1 });
    expect(io.snapshot).not.toHaveBeenCalled();
    io.quota.mockResolvedValue({ mode: 'normal', pct: 0.35 });
    io.snapshot.mockResolvedValue(snapshot());
    expect(await refreshExternalStreamsForLiveHosts(db, { now: now + 1 })).toMatchObject({ attempted: 0 });
    expect(await refreshExternalStreamsForLiveHosts(db, { now: now + REFRESH_COOLDOWN_MS }))
      .toMatchObject({ refreshed: 1 });
    expect(await chip()).toMatchObject({ platformVideoId: VIDEO });
  });

  it('does not discover or render rejected identities, and never discovers for ended or hidden hosts', async () => {
    await pg.exec("UPDATE external_streamer SET review_status='rejected'");
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    expect(await chip()).toBeUndefined();
    await pg.exec("UPDATE external_streamer SET review_status='approved'; UPDATE stream SET status='ended'");
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    await pg.exec("UPDATE stream SET status='live',is_hidden=true");
    expect(await refreshExternalStreamsForLiveHosts(db)).toMatchObject({ attempted: 0 });
    expect(io.snapshot).not.toHaveBeenCalled();
  });
});


describe('bounded public collaborator snapshots', () => {
  it('discovers a new live guest with the same candidate ID as the chip POV', async () => {
    expect((await loadCollabSnapshot(HOST))?.live).toEqual([]);
    io.snapshot.mockResolvedValue(snapshot());
    await refreshExternalStreamsForLiveHosts(db);
    const result = await loadCollabSnapshot(HOST);
    expect(result?.chips[0]?.external?.activeStream?.platformVideoId).toBe(VIDEO);
    expect(result?.external[0]).toMatchObject({platformVideoId: VIDEO, channelHandle: '@guest'});
    expect(result?.live[0]?.streamId).toBe(result?.external[0]?.streamId);
  });

  it('returns no hidden hosts, and drops rejected/expired guests', async () => {
    io.snapshot.mockResolvedValue(snapshot());
    await refreshExternalStreamsForLiveHosts(db);
    await pg.exec("UPDATE external_streamer SET review_status='rejected'");
    expect((await loadCollabSnapshot(HOST))?.chips).toEqual([]);
    await pg.exec("UPDATE external_streamer SET review_status='approved'; UPDATE external_stream SET expires_at=now()-interval '1 minute'");
    expect((await loadCollabSnapshot(HOST))?.live).toEqual([]);
    await pg.exec("UPDATE stream SET is_hidden=true");
    expect(await loadCollabSnapshot(HOST)).toBeNull();
  });

  it('resolves a roster POV outside the general live discovery feed', async () => {
    const partner='00000000-0000-4000-8000-000000000009';
    await pg.exec(`INSERT INTO channel VALUES ('${partner}','partner','Partner',NULL,true,'approved');
      INSERT INTO stream (id,channel_id,platform,platform_video_id,title,status,actual_start_at)
      VALUES ('00000000-0000-4000-8000-000000000010','${partner}','youtube','partner-pov','Partner POV','live',now());
      INSERT INTO stream_collaborator(stream_id,matched_channel_id,raw_name,review_status,confidence)
      VALUES ('${HOST}','${partner}','Partner','approved',1);
      INSERT INTO channel_platform_link VALUES ('${partner}','youtube','@primary'),('${partner}','youtube','@alternate');`);
    const result=await loadCollabSnapshot(HOST);
    expect(result?.live).toMatchObject([{kind:'roster',candidate:{platformVideoId:'partner-pov'}}]);
    await pg.exec(`UPDATE channel SET review_status='rejected' WHERE id='${partner}'`);
    expect((await loadCollabSnapshot(HOST))?.live).toEqual([]);
  });

  it('bypasses the initial-render cache and accounts for every bounded SQL result', async () => {
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    await getStreamCollaborators(HOST); // Populate the new staging DTO cache.
    await pg.exec("UPDATE external_streamer SET display_name='Updated guest'");
    const measures: number[] = [];
    io.execute.mockClear();
    const result = await loadCollabSnapshot(HOST, bytes => measures.push(bytes));
    expect(result?.chips[0]?.external?.displayName).toBe('Updated guest');
    const rawRows = await Promise.all(io.execute.mock.results.map(r => r.value));
    expect(measures).toEqual(rawRows.map(rows => Buffer.byteLength(JSON.stringify(rows))));
    expect(measures).toHaveLength(2);
    expect(measures.reduce((a, b) => a + b, 0)).toBeLessThan(8 * 1024);
    expect(io.execute.mock.calls.map(([q]) => dialect.sqlToQuery(q).sql)
      .every(q => !q.includes('s.description'))).toBe(true);
  });

  it('caps chip SQL rows and optional text without reading descriptions', async () => {
    await pg.exec(`INSERT INTO external_streamer(id,raw_name,display_name,review_status,avatar_url)
      SELECT gen_random_uuid(), 'guest-'||i, 'Guest '||i, 'approved', repeat('x',10000) FROM generate_series(1,30) i;
      INSERT INTO stream_collaborator(stream_id,external_streamer_id,raw_name,review_status,confidence)
      SELECT '${HOST}',id,raw_name,'approved',1 FROM external_streamer WHERE id!='${GUEST}';`);
    io.execute.mockClear();
    const result=await loadCollabSnapshot(HOST);
    expect(result?.chips).toHaveLength(24);
    expect(result?.chips.every(c=>c.external?.avatarUrl===null)).toBe(true);
    const statements=io.execute.mock.calls.map(([q])=>dialect.sqlToQuery(q).sql);
    expect(statements).toHaveLength(2); // host + chips, no active perspectives
    expect(statements.every(q=>!q.includes('s.description'))).toBe(true);
  });
});
