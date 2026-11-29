import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ execute: vi.fn(), transaction: vi.fn(), fetch: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<object>(), getDb: () => ({ execute: io.execute, transaction: io.transaction }),
}));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: unknown) => fn }));
import type { NextRequest } from 'next/server';
import { GET as snapshotGET } from '@/app/api/stream/[platform]/[videoId]/snapshot/route';
import { refreshKnownYoutubeStatus, refreshKnownYoutubeVideoStatus } from './known-youtube-status';
import { loadCollabSnapshot } from './refresh-query';

const { PGlite } = createRequire(new URL('../../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const dialect = new PgDialect();
const HOST = '00000000-0000-4000-8000-000000000001';
const CHANNEL = '00000000-0000-4000-8000-000000000002';
const GUEST = '00000000-0000-4000-8000-000000000003';
const VIDEO = 'iIRAsNn6Vjc';
const YT_CHANNEL = 'UCgmFrRcyH7d1zR9sIVQhFow';
const migration = readFileSync(new URL('../../../../packages/db/migrations/0076_watch_youtube_status.sql', import.meta.url), 'utf8');
const videoMigration = readFileSync(new URL('../../../../packages/db/migrations/0079_watch_youtube_video_status.sql', import.meta.url), 'utf8');

beforeAll(async () => {
  io.transaction.mockImplementation((run) => pg.transaction((tx: typeof pg) => run({
    execute: async (statement: SQL) => {
      const q = dialect.sqlToQuery(statement);
      return (await tx.query(q.sql, q.params)).rows;
    },
  })));
  io.execute.mockImplementation(async (statement: SQL) => {
    const q = dialect.sqlToQuery(statement);
    return (await pg.query(q.sql, q.params)).rows;
  });
  await pg.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE grok_second_pass;
    CREATE ROLE subtitle_runner; CREATE ROLE service_role;
    CREATE TYPE review_status AS ENUM ('pending','approved','rejected');
    CREATE TYPE stream_status AS ENUM ('scheduled','live','ended');
    CREATE TABLE channel(id uuid PRIMARY KEY,slug text,display_name text,avatar_url text,
      is_active boolean,review_status review_status);
    CREATE TABLE stream(id uuid PRIMARY KEY,channel_id uuid,platform text,platform_video_id text,
      title text,description text,status stream_status,is_hidden boolean DEFAULT false,
      actual_start_at timestamptz,actual_end_at timestamptz,scheduled_start_at timestamptz,
      created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),
      thumbnail_url text,concurrent_viewers int);
    CREATE TABLE channel_platform_link(channel_id uuid,platform text,platform_handle text);
    CREATE TABLE stream_classification(stream_id uuid);
    CREATE TABLE stream_event(id uuid PRIMARY KEY,slug text,title text);
    CREATE TABLE stream_event_stream(stream_id uuid,event_id uuid);
    CREATE TABLE external_streamer(id uuid PRIMARY KEY,platform text,platform_handle text,
      platform_channel_id text,channel_url text,raw_name text,display_name text,avatar_url text,
      review_status review_status,secondary_platform text,secondary_handle text,secondary_channel_id text);
    CREATE TABLE stream_collaborator(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid,
      external_streamer_id uuid,matched_channel_id uuid,raw_name text,review_status review_status,
      confidence real,created_at timestamptz DEFAULT now());
    CREATE TABLE external_stream(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),external_streamer_id uuid,
      platform text,platform_video_id text,title text,description text,thumbnail_url text,status stream_status,
      scheduled_start_at timestamptz,actual_start_at timestamptz,actual_end_at timestamptz,
      detected_via_stream_id uuid,expires_at timestamptz,last_polled_at timestamptz,
      created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
    CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used int,
      calls_count int,updated_at timestamptz DEFAULT now(),PRIMARY KEY(usage_date,api_key_suffix));
  `);
  await pg.exec(migration);
  await pg.exec(videoMigration);
  await pg.exec(`
    CREATE TABLE reverse_collaborator_budget(id boolean PRIMARY KEY,usage_date date,lookups integer,searches integer,ordinary integer);
    CREATE TABLE youtube_comments_budget(id boolean PRIMARY KEY,usage_date date,units_reserved integer);
    CREATE TABLE youtube_live_refresh_budget(id boolean PRIMARY KEY,usage_date date,units_reserved integer,updated_at timestamptz);
    INSERT INTO youtube_live_refresh_budget VALUES(true,(now() AT TIME ZONE 'America/Los_Angeles')::date,0,now());
  `);
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0084_external_refresh_viewer_budget.sql', import.meta.url), 'utf8'));
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0097_youtube_status_admission.sql', import.meta.url), 'utf8'));
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0116_status_claim_rejected_mentions.sql', import.meta.url), 'utf8'));

});
afterAll(async () => pg.close());
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
beforeEach(async () => {
  vi.stubEnv('YOUTUBE_API_KEYS', 'test-key-abcdef');
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
  vi.stubGlobal('fetch', io.fetch);
  io.fetch.mockReset();
  await pg.exec(`
    TRUNCATE external_stream,external_streamer,stream_collaborator,stream,channel,
      stream_classification,watch_youtube_status_budget,youtube_quota_usage;
    INSERT INTO channel VALUES('${CHANNEL}','host','Host',NULL,true,'approved');
    INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at)
      VALUES('${HOST}','${CHANNEL}','youtube','mX2hZcFAz1c','Host','live',now());
    INSERT INTO stream_classification VALUES('${HOST}');
    INSERT INTO external_streamer(id,platform,platform_channel_id,raw_name,display_name,review_status)
      VALUES('${GUEST}','youtube','${YT_CHANNEL}','Lauren','Lauren Iroas','approved');
    INSERT INTO stream_collaborator(stream_id,external_streamer_id,raw_name,review_status,confidence)
      VALUES('${HOST}','${GUEST}','Lauren','approved',1);
    INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,
      scheduled_start_at,expires_at,last_polled_at,detected_via_stream_id)
      VALUES('${GUEST}','youtube','${VIDEO}','Golf','scheduled',now()-interval '10 minutes',
      now()+interval '36 hours',now(),'${HOST}');
  `);
});

function video(overrides: Record<string, unknown> = {}) {
  return { id: VIDEO, snippet: { channelId: YT_CHANNEL, liveBroadcastContent: 'live' },
    status: { privacyStatus: 'public', embeddable: true },
    liveStreamingDetails: { actualStartTime: '2026-09-14T11:13:00Z' }, ...overrides };
}
const reply = (item = video()) => Response.json({ items: [item] });
const budget = async () => (await pg.query('SELECT units_reserved FROM watch_youtube_status_budget')).rows[0]?.units_reserved;
const stored = async () => (await pg.query('SELECT status,watch_status_checked_at,last_polled_at,actual_start_at FROM external_stream ORDER BY platform_video_id')).rows[0];
const claim = () => pg.query(`SELECT * FROM claim_watch_youtube_status('${HOST}','abcdef',60000)`);
const claimVideo = () => pg.query(`SELECT * FROM claim_watch_youtube_video_status('${VIDEO}','abcdef',60000)`);
const expireClaim = () => pg.exec("UPDATE external_stream SET watch_status_checked_at=now()-interval '3 minutes'");
const snapshot = () => snapshotGET({} as NextRequest, { params: Promise.resolve({ platform: 'youtube', videoId: VIDEO }) });

describe('known-video status from the watch snapshot, with no worker', () => {
  it('turns the incident waiting room into a live chip and playable multiview candidate in one refresh', async () => {
    const before = (await stored()).last_polled_at;
    io.fetch.mockResolvedValue(reply());
    const bytes: number[] = [];
    const snapshot = await loadCollabSnapshot(HOST, n => bytes.push(n));
    expect(snapshot?.chips[0]?.external?.activeStream).toMatchObject({ platform: 'youtube', platformVideoId: VIDEO, status: 'live' });
    expect(snapshot?.external[0]).toMatchObject({ platformVideoId: VIDEO, status: 'live', displayName: 'Lauren Iroas' });
    expect(snapshot?.live).toHaveLength(1);
    expect((await stored()).last_polled_at).toEqual(before);
    expect(bytes).toHaveLength(5);
    expect(bytes.reduce((a,b)=>a+b,0)).toBeLessThan(6*1024);
    expect(await budget()).toBe(1);
    expect((await pg.query('SELECT units_used,calls_count FROM youtube_quota_usage')).rows).toEqual([{ units_used: 1, calls_count: 1 }]);
    await loadCollabSnapshot(HOST);
    expect(io.fetch).toHaveBeenCalledTimes(1); // live rows leave the lane
    const [url,opts] = io.fetch.mock.calls[0]!;
    const requestUrl=new URL(url);
    expect(requestUrl.pathname).toBe('/youtube/v3/videos');
    expect(requestUrl.searchParams.get('id')).toBe(VIDEO);
    expect(requestUrl.searchParams.get('fields')).not.toMatch(/description|statistics/);
    expect(opts.cache).toBe('no-store');
  });

  it('claims multiple known videos in one batch and shares cooldown across subsequent callers', async () => {
    await pg.exec(`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,status,expires_at)
      SELECT external_streamer_id,platform,'abcdefghijk','scheduled',expires_at FROM external_stream`);
    io.fetch.mockResolvedValue(Response.json({ items: [] }));
    await refreshKnownYoutubeStatus(HOST);
    await refreshKnownYoutubeStatus(HOST);
    expect(io.fetch).toHaveBeenCalledTimes(1);
    expect(new URL(io.fetch.mock.calls[0]![0]).searchParams.get('id')!.split(',')).toHaveLength(2);
    expect(await budget()).toBe(1);
    await expireClaim();
    io.fetch.mockResolvedValue(Response.json({ items: [] }));
    await refreshKnownYoutubeStatus(HOST);
    expect(io.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["UPDATE stream SET is_hidden=true"],
    ["UPDATE stream SET status='ended'"],
    ["UPDATE channel SET review_status='pending'"],
    ["UPDATE external_streamer SET review_status='rejected'"],
    ["UPDATE external_stream SET expires_at=now()-interval '1 second'"],
    ["UPDATE external_stream SET status='live'"],
  ])('does not spend for invisible/ineligible data: %s', async (sql) => {
    await pg.exec(sql);
    expect((await claim()).rows).toEqual([]);
    expect(await budget()).toBeUndefined();
  });

  it('supports the known YouTube secondary identity slot', async () => {
    await pg.exec(`UPDATE external_streamer SET platform='twitch',platform_channel_id='123',
      secondary_platform='youtube',secondary_channel_id='${YT_CHANNEL}'`);
    io.fetch.mockResolvedValue(reply());
    await refreshKnownYoutubeStatus(HOST);
    expect((await stored()).status).toBe('live');
  });

  it('neither shows nor refreshes an approved external whose mention on this host was rejected', async () => {
    await pg.exec("UPDATE stream_collaborator SET review_status='rejected'");
    io.fetch.mockResolvedValue(reply());
    const snapshot = await loadCollabSnapshot(HOST);
    expect(snapshot?.chips).toEqual([]);
    expect(snapshot?.external).toEqual([]);
    expect(io.fetch).not.toHaveBeenCalled();
  });

  it.each(['platform_channel_id', 'secondary_channel_id'])('rejects a response after the %s account changes', async (slot) => {
    if (slot === 'secondary_channel_id') await pg.exec(`UPDATE external_streamer SET
      platform='twitch',platform_channel_id='123',secondary_platform='youtube',secondary_channel_id='${YT_CHANNEL}'`);
    io.fetch.mockImplementation(async () => {
      await pg.exec(`UPDATE external_streamer SET ${slot}='UCanotherAccount123456789'`);
      return reply();
    });
    await refreshKnownYoutubeStatus(HOST);
    expect((await stored()).status).toBe('scheduled');
  });

  it('propagates the outer byte guard after canonical updates', async () => {
    io.fetch.mockResolvedValue(reply());
    let reads = 0;
    await expect(refreshKnownYoutubeStatus(HOST, () => {
      if (++reads === 2) throw new Error('fill-byte-budget');
    })).rejects.toThrow('fill-byte-budget');
    expect(reads).toBe(2);
  });

  it.each([
    ['VOD', { liveStreamingDetails: undefined }],
    ['not confirmed live', { snippet: { channelId: YT_CHANNEL, liveBroadcastContent: 'none' } }],
    ['wrong identity', { snippet: { channelId: 'UCwrong', liveBroadcastContent: 'live' } }],
    ['not public', { status: { privacyStatus: 'private', embeddable: true } }],
    ['not embeddable', { status: { privacyStatus: 'public', embeddable: false } }],
  ])('does not promote %s based on playback or incomplete evidence', async (_name, fields) => {
    io.fetch.mockResolvedValue(reply(video(fields)));
    await refreshKnownYoutubeStatus(HOST);
    expect((await stored()).status).toBe('scheduled');
  });

  it('records a finished broadcast as ended, not live', async () => {
    io.fetch.mockResolvedValue(reply(video({ liveStreamingDetails: {
      actualStartTime:'2026-09-14T10:00:00Z', actualEndTime:'2026-09-14T11:00:00Z',
    } })));
    await refreshKnownYoutubeStatus(HOST);
    expect((await stored()).status).toBe('ended');
  });

  it('ends a live temp page from its own snapshot after the roster host has ended', async () => {
    // Keep the archive inside its 24-hour TTL regardless of the calendar date.
    const now = Date.now();
    const startedAt = new Date(now - 12 * 60 * 60_000).toISOString();
    const endedAt = new Date(now - 60 * 60_000).toISOString();
    await pg.exec(`UPDATE stream SET status='ended', actual_end_at=now();
      UPDATE external_stream SET status='live', actual_start_at=now()-interval '12 hours'`);
    expect((await claim()).rows).toEqual([]);
    io.fetch.mockResolvedValue(reply(video({ liveStreamingDetails: {
      actualStartTime: startedAt, actualEndTime: endedAt,
    } })));
    const response = await snapshot();
    expect(await response.json()).toMatchObject({
      status: 'ended', actualEndAt: endedAt,
    });
    expect((await stored()).status).toBe('ended');
    expect((await pg.query('SELECT watch_status_checked_at FROM external_stream')).rows[0].watch_status_checked_at).not.toBeNull();
    expect(await budget()).toBe(1);
    await snapshot();
    expect(io.fetch).toHaveBeenCalledTimes(1);
  });

  it('renews verified evidence for a still-live temp page after spending the confirmation unit', async () => {
    await pg.exec(`UPDATE stream SET status='ended';
      UPDATE external_stream SET status='live', actual_start_at=now()-interval '1 hour'`);
    const before = (await stored()).last_polled_at;
    io.fetch.mockResolvedValue(reply());
    expect(await refreshKnownYoutubeVideoStatus(VIDEO)).toBe(true);
    expect((await stored()).status).toBe('live');
    expect((await stored()).last_polled_at).toEqual(before);
    expect(await budget()).toBe(1);
  });

  it('shares the daily budget with host-chip claims and skips roster duplicates', async () => {
    await pg.exec(`INSERT INTO watch_youtube_status_budget VALUES(true,
      (now() AT TIME ZONE 'America/Los_Angeles')::date,1499,now())`);
    expect((await claimVideo()).rows).toHaveLength(1);
    expect(await budget()).toBe(1500);
    await expireClaim();
    expect((await claimVideo()).rows).toEqual([]);
    await pg.exec("UPDATE watch_youtube_status_budget SET units_reserved=0");
    await pg.exec(`INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)
      VALUES('00000000-0000-4000-8000-000000000099','${CHANNEL}','youtube','${VIDEO}','Dup','live')`);
    expect((await claimVideo()).rows).toEqual([]);
  });

  it('keeps data and the reservation on provider failure, without retrying', async () => {
    io.fetch.mockRejectedValue(new Error('upstream timeout'));
    const snapshot = await loadCollabSnapshot(HOST);
    expect(snapshot?.chips[0]?.external?.activeStream?.status).toBe('scheduled');
    expect(snapshot?.external).toEqual([]);
    expect(await budget()).toBe(1);
    await refreshKnownYoutubeStatus(HOST);
    expect(io.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a newer canonical state while the provider request is pending', async () => {
    io.fetch.mockImplementation(async () => {
      await pg.exec("UPDATE external_stream SET status='ended'");
      return reply();
    });
    await refreshKnownYoutubeStatus(HOST);
    expect((await stored()).status).toBe('ended');
  });

  it('stops at the durable daily budget and rolls it over without resetting ledger history', async () => {
    await pg.exec(`INSERT INTO watch_youtube_status_budget VALUES(true,
      (now() AT TIME ZONE 'America/Los_Angeles')::date,1500,now())`);
    expect((await claim()).rows).toEqual([]);
    expect(await budget()).toBe(1500);
    await pg.exec("UPDATE watch_youtube_status_budget SET usage_date=usage_date-1");
    await expireClaim();
    expect((await claim()).rows).toHaveLength(1);
    expect(await budget()).toBe(1);
  });

  it('fails closed at 90% shared usage and keeps the denied-video cooldown', async () => {
    await pg.exec(`INSERT INTO youtube_quota_usage VALUES(
      (now() AT TIME ZONE 'America/Los_Angeles')::date,'worker',54000,1,now())`);
    expect((await claim()).rows).toEqual([]);
    expect(await budget()).toBe(0);
    expect((await stored()).watch_status_checked_at).not.toBeNull();
  });

  it.each([45000,48000,53999])('continues at normal daily usage and admits the last unit below 90%: %i', async (used) => {
    await pg.exec(`INSERT INTO youtube_quota_usage VALUES(
      (now() AT TIME ZONE 'America/Los_Angeles')::date,'worker',${used},1,now())`);
    expect((await claim()).rows).toHaveLength(1);
    expect(await budget()).toBe(1);
    expect((await pg.query('SELECT sum(units_used)::int AS total FROM youtube_quota_usage')).rows[0].total).toBe(used+1);
  });

  it('caps the SQL claim and preserves deny-all privileges after idempotent reapplication', async () => {
    await pg.exec(`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,status,expires_at)
      SELECT '${GUEST}','youtube','x'||lpad(g::text,10,'0'),'scheduled',now()+interval '1 day'
      FROM generate_series(1,30) g`);
    expect((await claim()).rows).toHaveLength(24);
    await pg.exec(migration);
    await pg.exec(videoMigration);
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0097_youtube_status_admission.sql', import.meta.url), 'utf8'));
  await pg.exec(readFileSync(new URL('../../../../packages/db/migrations/0116_status_claim_rejected_mentions.sql', import.meta.url), 'utf8'));

    expect(await budget()).toBe(1);
    for (const role of ['anon','authenticated','grok_second_pass','subtitle_runner','service_role']) {
      expect((await pg.query(`SELECT has_function_privilege('${role}',
        'claim_watch_youtube_status(uuid,text,integer)','execute') AS allowed`)).rows[0].allowed).toBe(false);
      expect((await pg.query(`SELECT has_function_privilege('${role}',
        'claim_watch_youtube_video_status(text,text,integer)','execute') AS allowed`)).rows[0].allowed).toBe(false);
    }
    expect((await pg.query("SELECT relrowsecurity FROM pg_class WHERE oid='watch_youtube_status_budget'::regclass")).rows[0].relrowsecurity).toBe(true);
    // Replaying 0097 alone restores the unfiltered host-mention EXISTS; with
    // 0116 replayed after it, a rejected-only mention still claims nothing.
    await pg.exec("UPDATE external_stream SET watch_status_checked_at=NULL; UPDATE stream_collaborator SET review_status='rejected'");
    expect((await claim()).rows).toHaveLength(0);
    await pg.exec("UPDATE stream_collaborator SET review_status='pending'");
    expect((await claim()).rows.length).toBeGreaterThan(0);
  });
});
