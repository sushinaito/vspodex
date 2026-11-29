import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Execute the exact SQL installed in Cursor prompts against PostgreSQL, then
// use the real web chip/snapshot readers. No worker or upstream request runs.
const io = vi.hoisted(() => ({
  execute: vi.fn(),
}));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<object>(), getDb: () => ({ execute: io.execute }),
}));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: unknown) => fn }));
vi.mock('@/lib/streams/collab', async (original) => ({
  ...await original<object>(), loadCollabLookup: async () => ({ channels: [] }),
}));

import { getStreamCollaborators } from './queries';
import { loadCollabSnapshot } from './refresh-query';
import { getExternalCollaboratorCandidates } from '@/lib/streams/multi-view-suggest';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';


const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
const HOST = '00000000-0000-4000-8000-000000000001';
const CHANNEL = '00000000-0000-4000-8000-000000000002';
const GUEST = '00000000-0000-4000-8000-000000000003';
const OTHER = '00000000-0000-4000-8000-000000000099';
const VIDEO = '41966353000';
const liveSql = readFileSync(new URL('../../../../docs/automations/grok-second-pass/twitch-live-upsert.sql', import.meta.url), 'utf8');

beforeAll(async () => {
  io.execute.mockImplementation(async (statement: SQL) => {
    const query = dialect.sqlToQuery(statement);
    return (await pg.query(query.sql, query.params)).rows;
  });
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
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
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE external_stream,stream_collaborator,external_streamer,
    stream_classification,stream_event_stream,stream_event,channel_platform_link,stream,channel;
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


interface Evidence {
  host_id: string; external_id: string; broadcaster_id: string; handle: string;
  broadcast_id: string; started_at: string; observed_at: string;
  expected_updated_at: string | null; title: string; thumbnail_url: string | null;
}
async function evidence(overrides: Partial<Evidence> = {}): Promise<Evidence> {
  // Use the database clock and retain microseconds for the real CAS check.
  const { rows } = await pg.query(`SELECT now()::text AS observed,
    (now()-interval '20 minutes')::text AS started`);
  return { host_id: HOST, external_id: GUEST, broadcaster_id: '123456', handle: 'naohiro21',
    broadcast_id: VIDEO, started_at: rows[0].started, observed_at: rows[0].observed,
    expected_updated_at: null, title: 'Verified live collaboration', thumbnail_url: null, ...overrides };
}
const apply = async (e: Evidence) => (await pg.query(liveSql, [JSON.stringify(e)])).rows;
const chip = async () => (await getStreamCollaborators(HOST, { persistedOnly: true }))[0]?.external;

beforeEach(async () => {
  await pg.exec(`DELETE FROM external_stream;
    UPDATE external_streamer SET platform='twitch', platform_handle='naohiro21',
      platform_channel_id='123456',channel_url='https://www.twitch.tv/naohiro21';
    `);
});

describe('verified Twitch reviewer write reaches live chips without a worker', () => {
  it('creates a live channel-backed chip and refresh/multiview destination with no VOD', async () => {
    expect((await chip())?.activeStream).toBeNull();
    const e = await evidence();
    expect(await apply(e)).toHaveLength(1);
    const result = await chip();
    expect(result?.activeStream).toMatchObject({ platform: 'twitch', platformVideoId: VIDEO, status: 'live' });
    const snapshot = await loadCollabSnapshot(HOST);
    expect(JSON.stringify(snapshot)).toContain(VIDEO);
    const candidates = await getExternalCollaboratorCandidates(HOST);
    expect(JSON.stringify(candidates)).toContain(VIDEO);
    const { rows } = await pg.query(`SELECT (expires_at-actual_start_at)=interval '36 hours' AS anchored,
      detected_via_stream_id,actual_end_at FROM external_stream`);
    expect(rows[0]).toMatchObject({ anchored: true, detected_via_stream_id: HOST, actual_end_at: null });
  });

  it('uses the verified secondary Twitch slot on a YouTube-primary person', async () => {
    await pg.exec(`UPDATE external_streamer SET platform='youtube',platform_handle='@guest',
      platform_channel_id='UCguest',secondary_platform='twitch',secondary_handle='naohiro21',
      secondary_channel_id='123456'`);
    expect(await apply(await evidence())).toHaveLength(1);
    expect((await chip())?.activeStream?.platform).toBe('twitch');
  });

  it('deduplicates a repeated detection without rewriting timestamps or expiry', async () => {
    const e = await evidence();
    await apply(e);
    const before = (await pg.query('SELECT updated_at,expires_at,last_polled_at FROM external_stream')).rows;
    expect(await apply(e)).toHaveLength(0);
    expect((await pg.query('SELECT updated_at,expires_at,last_polled_at FROM external_stream')).rows).toEqual(before);
  });

  it('reuses a ready page even when its key is the worker-matched VOD', async () => {
    const e = await evidence();
    await apply(e);
    await pg.exec(`UPDATE external_stream SET platform_video_id='2870000123'`);
    expect(await apply(e)).toHaveLength(0);
    expect((await chip())?.activeStream?.platformVideoId).toBe('2870000123');
  });

  it.each([
    ['unknown broadcaster', { broadcaster_id: '999' }],
    ['wrong handle', { handle: 'rrmy7' }],
    ['missing broadcast id', { broadcast_id: '' }],
    ['invented channel key', { broadcast_id: 'channel:naohiro21' }],
    ['old observation', { observed_at: new Date(Date.now()-6*60_000).toISOString() }],
    ['future start', { started_at: new Date(Date.now()+60_000).toISOString() }],
  ])('does not write for %s', async (_name, change) => {
    expect(await apply(await evidence(change))).toHaveLength(0);
  });

  it.each([
    "UPDATE stream SET is_hidden=true",
    "UPDATE stream SET status='ended'",
    "UPDATE channel SET review_status='rejected'",
    "UPDATE external_streamer SET review_status='rejected'",
    'DELETE FROM stream_collaborator',
  ])('revalidates host, approval and participation: %s', async (change) => {
    await pg.exec(change);
    expect(await apply(await evidence())).toHaveLength(0);
  });

  it('conditionally repairs a stale non-live target without changing curated fields or provenance', async () => {
    const e = await evidence();
    await apply(e);
    await pg.exec(`UPDATE external_stream SET status='scheduled',title='Curated title',
      description='Preserve this',thumbnail_url='https://example.test/art.jpg',
      updated_at=now()-interval '1 minute',last_polled_at=now()-interval '2 minutes'`);
    const expected = (await pg.query('SELECT updated_at::text AS revision FROM external_stream')).rows[0].revision;
    expect(await apply(await evidence({ started_at: e.started_at, expected_updated_at: expected }))).toHaveLength(1);
    expect((await pg.query('SELECT status,title,description,thumbnail_url,detected_via_stream_id FROM external_stream')).rows[0])
      .toMatchObject({ status: 'live', title: 'Curated title', description: 'Preserve this',
        thumbnail_url: 'https://example.test/art.jpg', detected_via_stream_id: HOST });
  });

  it('refuses a target changed since its observed revision', async () => {
    const e = await evidence(); await apply(e);
    const old = (await pg.query('SELECT updated_at::text AS revision FROM external_stream')).rows[0].revision;
    await pg.exec(`UPDATE external_stream SET status='ended',updated_at=now()+interval '1 second',
      last_polled_at=now()-interval '1 minute'`);
    expect(await apply(await evidence({ started_at: e.started_at, expected_updated_at: old }))).toHaveLength(0);
    expect((await pg.query('SELECT status FROM external_stream')).rows[0].status).toBe('ended');
  });

  it('does not recreate a target removed since the initial snapshot', async () => {
    const e = await evidence(); await apply(e);
    const revision = (await pg.query('SELECT updated_at::text AS revision FROM external_stream')).rows[0].revision;
    await pg.exec('DELETE FROM external_stream');
    expect(await apply(await evidence({ expected_updated_at: revision }))).toHaveLength(0);
  });

  it('makes a new live broadcast outrank the stale archive on the incident chip', async () => {
    const e = await evidence(); await apply(e);
    await pg.exec(`UPDATE external_stream SET platform_video_id='2873478736',status='ended',
      actual_start_at=now()-interval '5 hours',actual_end_at=now()-interval '30 minutes',
      last_polled_at=now()-interval '25 minutes'`);
    expect(await apply(await evidence())).toHaveLength(1);
    expect((await chip())?.activeStream).toMatchObject({ platformVideoId: VIDEO, status: 'live' });
    expect((await pg.query("SELECT status FROM external_stream WHERE platform_video_id='2873478736'")).rows[0].status).toBe('ended');
  });

  it('never steals a broadcast key from a different identity', async () => {
    const e = await evidence(); await apply(e);
    await pg.exec(`UPDATE external_stream SET external_streamer_id='${OTHER}',status='scheduled'`);
    const expected = (await pg.query('SELECT updated_at::text AS revision FROM external_stream')).rows[0].revision;
    expect(await apply(await evidence({ expected_updated_at: expected }))).toHaveLength(0);
  });

  it('does not resurrect an observation superseded by a later worker check', async () => {
    const e = await evidence(); await apply(e);
    await pg.exec(`UPDATE external_stream SET status='ended',last_polled_at=now()+interval '1 second'`);
    const expected = (await pg.query('SELECT updated_at::text AS revision FROM external_stream')).rows[0].revision;
    expect(await apply({ ...e, expected_updated_at: expected })).toHaveLength(0);
  });

  it('runs under the existing reviewer grants with no stream write or schema privileges', async () => {
    await pg.exec(`CREATE ROLE twitch_test_reviewer;
      GRANT USAGE ON SCHEMA public TO twitch_test_reviewer;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO twitch_test_reviewer;
      GRANT INSERT,UPDATE ON external_stream TO twitch_test_reviewer;`);
    const e = await evidence();
    await pg.exec('SET ROLE twitch_test_reviewer');
    try { expect(await apply(e)).toHaveLength(1); }
    finally { await pg.exec('RESET ROLE'); }
  });
});
