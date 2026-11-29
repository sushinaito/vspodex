import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
const state = vi.hoisted(() => ({ getDb: vi.fn() }));
const favoriteAuth = vi.hoisted(() => ({ requireProfile: vi.fn(async () => ({ id: 'owner' })) }));
vi.mock('@/lib/actions/kernel', () => favoriteAuth);
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/security/rate-limit', () => ({ consume: () => ({ allowed: true }) }));
const youtubeStatus = vi.hoisted(() => ({
  refreshKnownYoutubeVideoStatus: vi.fn(async () => false),
}));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (run: unknown) => run }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
vi.mock('@/lib/collaborators/known-youtube-status', () => youtubeStatus);
import { listClips, listFavoriteClips } from './clips/queries';
import { moveFavoriteClipAction, removeFavoriteClipAction, toggleClipFavoriteAction } from './actions/clips';
import { getStreamPreviewThumbnail } from './og/queries';
import { GET } from '@/app/api/stream/[platform]/[videoId]/snapshot/route';

// Reuse the DB package's existing test-only dependency; no service or URL.
const { PGlite } = createRequire(new URL('../../../packages/db/package.json', import.meta.url))('@electric-sql/pglite');
const pg = new PGlite();
const statements: string[] = [];
const databaseResponseBytes: number[] = [];
const originalQuery = pg.query.bind(pg);
pg.query = async (...args: unknown[]) => {
  const result = await originalQuery(...args);
  databaseResponseBytes.push(Buffer.byteLength(JSON.stringify(result.rows)));
  return result;
};
const db = drizzle(pg, { logger: { logQuery(query) { statements.push(query); } } });
const dialect = new PgDialect();
const execute = vi.fn(async (query: SQL) => {
  const built = dialect.sqlToQuery(query); statements.push(built.sql);
  const result = await pg.query(built.sql, built.params);
  return result.rows;
});
beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE channel (id text PRIMARY KEY, slug text, is_active boolean, review_status text, display_name text, avatar_url text);
    CREATE TABLE stream (id text PRIMARY KEY, channel_id text, platform text, platform_video_id text,
      title text, thumbnail_url text, is_hidden boolean, status text, concurrent_viewers integer,
      actual_start_at timestamptz, actual_end_at timestamptz, scheduled_start_at timestamptz, updated_at timestamptz);
    CREATE TABLE external_streamer (id text PRIMARY KEY, review_status text);
    CREATE TABLE external_stream (id text PRIMARY KEY, external_streamer_id text, platform text, platform_video_id text,
      title text, thumbnail_url text, status text, actual_start_at timestamptz, actual_end_at timestamptz,
      scheduled_start_at timestamptz, updated_at timestamptz, expires_at timestamptz);
    CREATE TABLE clip_channel (id text PRIMARY KEY, display_name text, avatar_url text, platform_channel_id text, language text, review_status text);
    CREATE TABLE clip_video (id text PRIMARY KEY, platform_video_id text, title text, thumbnail_url text,
      duration_seconds integer, is_short boolean, published_at timestamptz, language text, clip_channel_id text,
      source_stream_id text, status text);
    CREATE TABLE clip_video_talent (clip_video_id text, channel_id text, is_primary boolean DEFAULT false);
    CREATE TABLE user_clip_favorite (id text PRIMARY KEY DEFAULT gen_random_uuid(), user_id text, clip_video_id text, display_order integer, created_at timestamptz DEFAULT now(), UNIQUE(user_id, clip_video_id));
    CREATE TABLE user_clip_block (user_id text, clip_video_id text);
    CREATE TABLE user_clip_channel_block (user_id text, clip_channel_id text);
    INSERT INTO channel VALUES ('roster', 'talent', true, 'approved', 'Talent', NULL);
    INSERT INTO clip_channel VALUES ('clipper','Clipper',NULL,'uploader','en','approved'), ('blocked','Blocked',NULL,'blocked','ja','approved'), ('rejected','Rejected',NULL,'rejected','en','rejected');
    INSERT INTO clip_video SELECT 'clip-' || n, 'video-' || n, 'Older favorite ' || n, 'https://i.ytimg.com/vi/video-' || n || '/hqdefault.jpg', 120, false, now() - interval '1 year', 'ja', 'clipper', NULL, 'visible' FROM generate_series(1,30) n;
    INSERT INTO user_clip_favorite SELECT 'fav-' || lpad(n::text,2,'0'), 'owner', 'clip-' || n, 0 FROM generate_series(1,30) n;
    INSERT INTO user_clip_favorite VALUES ('other-fav','other','clip-1',0);
    INSERT INTO clip_video VALUES ('hidden','hidden','Hidden',NULL,30,true,now(),NULL,'clipper',NULL,'hidden'), ('blocked','blocked','Blocked',NULL,30,true,now(),NULL,'blocked',NULL,'visible'), ('rejected','rejected','Rejected',NULL,30,true,now(),NULL,'rejected',NULL,'visible');
    INSERT INTO user_clip_favorite VALUES ('early-hidden','owner','hidden',-2), ('early-blocked','owner','blocked',-2), ('early-rejected','owner','rejected',-2);
    INSERT INTO user_clip_block VALUES ('owner','clip-2');
    INSERT INTO user_clip_channel_block VALUES ('owner','blocked');
    INSERT INTO clip_video_talent (clip_video_id, channel_id) VALUES ('clip-30','roster');
    INSERT INTO external_streamer VALUES ('guest','approved');
    INSERT INTO external_stream VALUES ('guest-stream','guest','youtube','guest-video','Guest',NULL,'scheduled',NULL,NULL,now(),now(),now()+interval '1 day');
  `);
}, 30_000);
beforeEach(() => {
  statements.length = 0; databaseResponseBytes.length = 0; execute.mockClear();
  youtubeStatus.refreshKnownYoutubeVideoStatus.mockClear().mockResolvedValue(false);
  favoriteAuth.requireProfile.mockResolvedValue({ id: 'owner' });
  state.getDb.mockClear().mockReturnValue({ select: db.select.bind(db), insert: db.insert.bind(db), delete: db.delete.bind(db), execute });
});

it('filters years/custom dates in UTC and matches any selected member without duplicates', async () => {
  await pg.exec(`
    INSERT INTO channel VALUES ('roster-b', 'second', true, 'approved', 'Second', NULL);
    INSERT INTO clip_video (id,platform_video_id,title,clip_channel_id,status,published_at) VALUES
      ('year-end','year-end','Year end','clipper','visible','2025-12-31 23:59:59.999+00'),
      ('year-start','year-start','Year start','clipper','visible','2026-01-01 00:00:00+00'),
      ('date-end','date-end','Date end','clipper','visible','2026-01-31 23:59:59.999+00'),
      ('date-outside','date-outside','Outside','clipper','visible','2026-02-01 00:00:00+00');
    INSERT INTO clip_video_talent VALUES ('year-end','roster',false), ('year-start','roster',false),
      ('year-start','roster-b',false), ('date-end','roster-b',false), ('date-outside','roster-b',false);
    INSERT INTO user_clip_favorite (user_id,clip_video_id,display_order) VALUES ('owner','year-start',50),('owner','date-end',51);
  `);
  try {
    const filters = { range: '7d' as const, year: 2025, talentSlugs: ['talent', 'second'] };
    const previous = await listClips(filters);
    expect(previous.clips.map((c) => c.id)).toContain('year-end');
    expect(previous.clips.map((c) => c.id)).not.toContain('year-start');
    const custom = { ...filters, from: '2026-01-01', to: '2026-01-31' };
    const page = await listClips(custom);
    expect(page.clips.map((c) => c.id)).toEqual(['date-end', 'year-start']);
    expect(page.total).toBe(2);
    const privatePage = await listFavoriteClips('owner', custom);
    expect(privatePage.clips.map((c) => c.id)).toEqual(['year-start', 'date-end']);
    expect(privatePage.total).toBe(2);
  } finally {
    await pg.exec(`DELETE FROM user_clip_favorite WHERE clip_video_id IN ('year-start','date-end');
      DELETE FROM clip_video_talent WHERE clip_video_id IN ('year-end','year-start','date-end','date-outside');
      DELETE FROM clip_video WHERE id IN ('year-end','year-start','date-end','date-outside'); DELETE FROM channel WHERE id='roster-b';`);
  }
});

it('maintains one owner-scoped favorite playlist: previous saves, reorder, idempotent removal, and new hearts', async () => {
  const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003'];
  await pg.exec(`INSERT INTO clip_video (id,platform_video_id,title,clip_channel_id,status,published_at)
    SELECT id,id,'Saved','clipper','visible',now()-interval '2 years'
    FROM unnest(ARRAY['${ids.join("','")}']) id;`);
  favoriteAuth.requireProfile.mockResolvedValue({ id: 'playlist-owner' });
  try {
    await toggleClipFavoriteAction(ids[0]!);
    await toggleClipFavoriteAction(ids[1]!);
    await toggleClipFavoriteAction(ids[2]!);
    expect((await listFavoriteClips('playlist-owner')).clips.map((c) => c.id)).toEqual(ids);
    // Rejected moves/removals cannot touch another user's favorites.
    favoriteAuth.requireProfile.mockResolvedValue({ id: 'other-owner' });
    await moveFavoriteClipAction(ids[1]!, 'up');
    await removeFavoriteClipAction(ids[0]!);
    expect((await listFavoriteClips('playlist-owner')).clips.map((c) => c.id)).toEqual(ids);
    favoriteAuth.requireProfile.mockResolvedValue({ id: 'playlist-owner' });
    await moveFavoriteClipAction(ids[1]!, 'up');
    expect((await listFavoriteClips('playlist-owner')).clips.map((c) => c.id)).toEqual([ids[1], ids[0], ids[2]]);
    // A blocked entry must not swallow a move between visible neighbors.
    await pg.query('INSERT INTO user_clip_block VALUES ($1,$2)', ['playlist-owner', ids[0]]);
    await moveFavoriteClipAction(ids[2]!, 'up');
    expect((await listFavoriteClips('playlist-owner')).clips.map((c) => c.id)).toEqual([ids[2], ids[1]]);
    await removeFavoriteClipAction(ids[2]!);
    await removeFavoriteClipAction(ids[2]!);
    expect((await listFavoriteClips('playlist-owner')).clips.map((c) => c.id)).toEqual([ids[1]]);
    expect(await toggleClipFavoriteAction(ids[1]!)).toEqual({ favorited: false });
    expect((await listFavoriteClips('playlist-owner')).total).toBe(0);
    favoriteAuth.requireProfile.mockRejectedValueOnce(new Error('Not signed in.'));
    await expect(removeFavoriteClipAction(ids[1]!)).rejects.toThrow('Not signed in.');
  } finally {
    await pg.exec(`DELETE FROM user_clip_favorite WHERE user_id='playlist-owner'; DELETE FROM user_clip_block WHERE user_id='playlist-owner';
      DELETE FROM clip_video WHERE id IN ('${ids.join("','")}');`);
  }
});
afterAll(async () => { await pg.close(); });

it('indexes owner favorites after visibility/blocks with one narrow 24-row select', async () => {
  const first = await listFavoriteClips('owner');
  expect(first.clips).toHaveLength(24); expect(first.hasNext).toBe(true);
  expect(first.clips.map((clip) => clip.id)).not.toContain('clip-2');
  expect(first.clips[0]?.language).toBe('en'); // channel authority
  expect(first.clips.every((clip) => clip.talents.length === 0)).toBe(true);
  expect(first.total).toBe(29);
  expect(statements).toHaveLength(1);
  expect(statements[0]).toContain('count(*) over()::int');
  expect(statements[0]).not.toMatch(/description/i);
  const rowBytes = databaseResponseBytes[0]!;
  expect(rowBytes).toBeGreaterThan(0); expect(rowBytes).toBeLessThan(20_000);
  const fixtureBytes = Buffer.byteLength(JSON.stringify(first));
  expect(fixtureBytes).toBeLessThan(20_000);
  const second = await listFavoriteClips('owner', {}, 2);
  expect(second.total).toBe(29);
  expect(second.clips).toHaveLength(5); expect(second.hasNext).toBe(false);
  expect(new Set([...first.clips, ...second.clips].map((clip) => clip.id)).size).toBe(29);
  expect((await listFavoriteClips('other')).clips.map((clip) => clip.id)).toEqual(['clip-1']);
  expect((await listFavoriteClips('owner', { talentSlug: 'talent', languages: ['en'], shorts: false })).clips.map((clip) => clip.id)).toEqual(['clip-30']);
  const pastEnd = await listFavoriteClips('owner', {}, 1e9);
  expect(pastEnd.clips).toEqual([]); expect(pastEnd.total).toBe(29);
  console.info(`favorites fixture: ${rowBytes} serialized DB row bytes / 24 rows with total; ${fixtureBytes} JSON bytes / 24 cards`);
});

it('counts the filtered public clip set and walks tied timestamps without overlap', async () => {
  const first = await listClips({ languages: ['en'] });
  expect(first.total).toBe(30); expect(first.clips).toHaveLength(24);
  expect(statements.filter((q) => q.includes('count(*)'))).toHaveLength(1);
  expect(databaseResponseBytes.reduce((a, b) => a + b, 0)).toBeLessThan(20_000);
  const second = await listClips({ languages: ['en'] }, { offset: 24 });
  expect(second.total).toBe(30); expect(second.clips).toHaveLength(6);
  expect(new Set([...first.clips, ...second.clips].map((clip) => clip.id)).size).toBe(30);
  expect((await listClips({ shorts: true })).total).toBe(1);
  expect((await listClips({ talentSlug: 'talent' })).total).toBe(1);
  expect((await listClips({ languages: ['ko'] })).total).toBe(0);
  const pastEnd = await listClips({ languages: ['en'] }, { offset: 12_000 });
  expect(pastEnd.clips).toEqual([]); expect(pastEnd.total).toBe(30);
});

it('paginates before source decoration without dropping clips with hidden or missing sources', async () => {
  await pg.exec(`BEGIN;
    INSERT INTO stream (id,platform,platform_video_id,title,is_hidden) VALUES
      ('source-public','youtube','public-video','Public source',false),
      ('source-hidden','youtube','hidden-video','Hidden source',true);
    UPDATE clip_video SET published_at='2026-01-01', source_stream_id=CASE id
      WHEN 'clip-9' THEN 'source-public' WHEN 'clip-8' THEN 'source-hidden'
      WHEN 'clip-7' THEN 'source-missing' ELSE NULL END WHERE clip_channel_id='clipper';
  `);
  try {
    const first = await listClips({ languages: ['en'] }, { limit: 2 });
    expect(first.total).toBe(30);
    expect(first.clips.map((c) => c.id)).toEqual(['clip-9', 'clip-8']);
    expect(first.clips[0]?.source).toEqual({ streamId: 'source-public', platform: 'youtube', platformVideoId: 'public-video', title: 'Public source' });
    expect(first.clips[1]?.source).toBeNull();
    expect(statements).toHaveLength(2); // same card + talent round trips
    const second = await listClips({ languages: ['en'] }, { limit: 2, offset: 2 });
    expect(second.total).toBe(30);
    expect(second.clips.map((c) => c.id)).toEqual(['clip-7', 'clip-6']);
    expect(second.clips.every((c) => c.source === null)).toBe(true);
    expect(second.hasNext).toBe(true);
  } finally { await pg.exec('ROLLBACK'); }
});

const snapshot = (platform = 'youtube', videoId = 'guest-video') => GET({} as NextRequest, { params: Promise.resolve({ platform, videoId }) });
it('applies publication windows before clip counts, pages, favorites and deep-page recovery', async () => {
  await pg.exec(`BEGIN;
    INSERT INTO clip_video (id,platform_video_id,title,is_short,published_at,clip_channel_id,status)
    VALUES ('dated-new','dated-new','New',true,now()-interval '1 day','clipper','visible'),
      ('dated-inside','dated-inside','Inside',false,now()-interval '7 days'+interval '1 minute','clipper','visible'),
      ('dated-outside','dated-outside','Outside',false,now()-interval '7 days'-interval '1 minute','clipper','visible'),
      ('dated-null','dated-null','Unknown date',false,NULL,'clipper','visible');
    INSERT INTO user_clip_favorite (id,user_id,clip_video_id,display_order)
    SELECT id,'owner',id,0 FROM clip_video WHERE id LIKE 'dated-%';
  `);
  try {
    const recent = await listClips({ languages: ['en'], range: '7d' });
    expect(recent.total).toBe(2);
    expect(recent.clips.map((clip) => clip.id)).toEqual(['dated-new', 'dated-inside']);
    expect(statements).toHaveLength(2); // existing card + talent reads only
    expect((await listClips({ languages: ['en'], range: 'all' })).total).toBe(34);
    expect((await listClips({ languages: ['en'], range: '3d' })).total).toBe(1);
    expect((await listClips({ languages: ['en'], range: '1m' })).total).toBe(3);
    expect((await listClips({ languages: ['en'], range: '7d', shorts: false })).total).toBe(1);
    expect((await listClips({ range: '7d', talentSlug: 'talent' })).total).toBe(0);
    const deep = await listClips({ languages: ['en'], range: '7d' }, { offset: 24 });
    expect(deep.total).toBe(2); expect(deep.clips).toEqual([]);
    const favorite = await listFavoriteClips('owner', { range: '7d' });
    expect(favorite.total).toBe(2);
    expect((await listFavoriteClips('owner', { range: '7d' }, 2)).total).toBe(2);
    expect((await listFavoriteClips('other', { range: '7d' })).total).toBe(0);
  } finally { await pg.exec('ROLLBACK'); }
});

it('serves guest lifecycle in one statement, serializes dates and respects roster precedence/expiry', async () => {
  let response = await snapshot();
  const initial = await response.json();
  expect(initial).toMatchObject({ status: 'scheduled', concurrentViewers: null, title: 'Guest' });
  expect(initial.updatedAt).toMatch(/Z$/); expect(execute).toHaveBeenCalledOnce();
  expect(youtubeStatus.refreshKnownYoutubeVideoStatus).toHaveBeenCalledWith('guest-video');
  expect(response.headers.get('cache-control')).toContain('s-maxage=10, stale-while-revalidate=20');
  const snapshotBytes = Buffer.byteLength(JSON.stringify(initial));
  expect(snapshotBytes).toBeLessThan(600);
  console.info(`guest snapshot fixture: ${snapshotBytes} JSON bytes / response`);
  await pg.exec("UPDATE external_stream SET status='live', actual_start_at=now()");
  expect(await (await snapshot()).json()).toMatchObject({ status: 'live', actualStartAt: expect.any(String) });
  await pg.exec("UPDATE external_stream SET status='ended', actual_end_at=now()");
  expect(await (await snapshot()).json()).toMatchObject({ status: 'ended', actualEndAt: expect.any(String) });
  await pg.exec("INSERT INTO stream (id,channel_id,platform,platform_video_id,is_hidden,status,updated_at) VALUES ('duplicate','roster','youtube','guest-video',false,'live',now())");
  youtubeStatus.refreshKnownYoutubeVideoStatus.mockClear();
  expect(await (await snapshot()).json()).toMatchObject({ status: 'live', title: null });
  expect(youtubeStatus.refreshKnownYoutubeVideoStatus).not.toHaveBeenCalled();
  await pg.exec("DELETE FROM stream; UPDATE external_streamer SET review_status='rejected'");
  response = await snapshot(); expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=10');
  await pg.exec("UPDATE external_streamer SET review_status='approved'; UPDATE external_stream SET expires_at=now()-interval '1 day'");
  expect((await snapshot()).status).toBe(404);
});
it('rejects malformed IDs before SQL and makes database failures retryable and uncacheable', async () => {
  expect((await snapshot('other')).status).toBe(400); expect((await snapshot('youtube', 'x'.repeat(129))).status).toBe(400);
  expect(execute).not.toHaveBeenCalled();
  execute.mockRejectedValueOnce(new Error('database unavailable'));
  const response = await snapshot();
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('retry-after')).toBe('15');
});
it('gets a visible clip thumbnail in the existing one-row image query without reviving hidden clips', async () => {
  expect(await getStreamPreviewThumbnail('youtube', 'video-30')).toContain('/video-30/');
  expect(execute).toHaveBeenCalledOnce();
  expect(await getStreamPreviewThumbnail('youtube', 'hidden')).toBeNull();
  expect(await getStreamPreviewThumbnail('youtube', 'rejected')).toBeNull();
  expect(await getStreamPreviewThumbnail('twitch', 'video-30')).toBeNull();
});
