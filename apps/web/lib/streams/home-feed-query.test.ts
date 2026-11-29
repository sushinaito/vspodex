import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  queries: [] as { text: string; params: unknown[] }[],
  execute: (async () => {
    throw new Error('fixture database not ready');
  }) as (text: string, params: unknown[]) => Promise<{ rows: unknown[][] }>,
  skipBuild: false,
  subtitles: vi.fn(async () => ({ tracks: [] as string[], jobs: [] as string[] })),
  caches: [] as { keys: string[]; options: unknown }[],
}));
vi.mock('@/lib/cached-query', () => ({
  cachedQuery: (cb: unknown, keys: string[], options: unknown) => {
    io.caches.push({ keys, options });
    return cb;
  },
}));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => io.skipBuild }));
vi.mock('@/lib/subtitles/queries', () => ({ getSubtitleKeySets: io.subtitles }));
vi.mock('@tsukimi/db', async () => {
  const original = await vi.importActual<typeof import('@tsukimi/db')>('@tsukimi/db');
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  const database = drizzle(async (text, params) => {
    io.queries.push({ text, params });
    return io.execute(text, params);
  });
  return { ...original, getDb: () => database };
});
import { HOME_FEED_LIMITS, HOME_FEED_HORIZON_HOURS, listHomeFeedSnapshot } from './queries';

// Reuse the DB package's existing offline PostgreSQL test runtime, rather than
// adding a second PGlite dependency to the web application.
interface FixtureDatabase {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[], options?: {
    rowMode: 'array'; parsers: Record<number, (value: string) => string>;
  }): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}
const dbRequire = createRequire(new URL('../../../../packages/db/package.json', import.meta.url));
const { PGlite } = dbRequire('@electric-sql/pglite') as { PGlite: new () => FixtureDatabase };
const db = new PGlite();
const NOW = Date.parse('2026-09-12T03:00:00Z');
const minute = 60_000;
const hour = 60 * minute;
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

async function add(n: number, status: 'live' | 'scheduled' | 'ended', options: {
  scheduled?: string | null; ended?: string | null; channel?: number; hidden?: boolean;
  archive?: boolean; platform?: 'youtube' | 'twitch'; video?: string; topic?: string;
  viewers?: number;
} = {}) {
  await db.query(`INSERT INTO stream(id, platform, platform_video_id, title, status,
    channel_id, scheduled_start_at, actual_start_at, actual_end_at, is_hidden,
    has_archive, topic_slug, concurrent_viewers)
    VALUES ($1,$2,$3,'Fixture stream',$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
    id(n), options.platform ?? 'youtube', options.video ?? `video-${n}`, status,
    id(options.channel ?? 1000), options.scheduled ?? (status === 'scheduled' ? at(hour) : null),
    status === 'scheduled' ? null : at(-hour),
    options.ended ?? (status === 'ended' ? at(-minute) : null),
    options.hidden ?? false, options.archive ?? true, options.topic ?? 'apex', options.viewers ?? 100,
  ]);
}

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE channel (id uuid PRIMARY KEY, slug text, display_name text, avatar_url text,
      accent_color text, country text, is_active boolean, review_status text);
    CREATE TABLE stream (id uuid PRIMARY KEY, platform text, platform_video_id text, title text,
      status text, channel_id uuid, scheduled_start_at timestamptz, actual_start_at timestamptz,
      actual_end_at timestamptz, thumbnail_url text, concurrent_viewers integer, topic_slug text,
      is_hidden boolean, has_archive boolean);
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY, stream_type text,
      game_canonical text, resolved_topic_slug text, classified_at timestamptz);
  `);
  // Match the string timestamp values passed to Drizzle by postgres-js.
  io.execute = (text, params) => db.query<unknown[]>(text, params, {
    rowMode: 'array', parsers: { 1184: (value) => value, 1114: (value) => value },
  });
}, 30_000);

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  io.skipBuild = false;
  io.queries.length = 0;
  io.subtitles.mockReset().mockResolvedValue({ tracks: [], jobs: [] });
  await db.exec('TRUNCATE stream_classification, stream, channel');
  for (const [n, country, active, review] of [
    [1000, 'JP', true, 'approved'], [1001, 'EN', true, 'approved'],
    [1002, 'JP', false, 'approved'], [1003, 'JP', true, 'pending'],
  ] as const) {
    await db.query('INSERT INTO channel VALUES ($1,$2,$2,NULL,NULL,$3,$4,$5)',
      [id(n), `channel-${n}`, country, active, review]);
  }
});
afterAll(async () => { vi.restoreAllMocks(); await db.close(); });

describe('home feed atomic SQL snapshot', () => {
  it('uses one statement and one cutoff with no gap at the five-minute boundary', async () => {
    await add(1, 'live');
    await add(2, 'scheduled', { scheduled: at(-90 * minute) });
    await add(3, 'scheduled', { scheduled: at(5 * minute) });
    await add(4, 'scheduled', { scheduled: '2026-09-12T03:05:00.000001Z' });
    await add(5, 'scheduled', { scheduled: at(7 * 24 * hour) });
    await add(6, 'scheduled', { scheduled: at(-90 * minute - 1) });
    await add(7, 'scheduled', { scheduled: at(7 * 24 * hour + 1) });
    await add(8, 'ended', { ended: '2026-09-10T03:00:00.000001Z' });
    await add(9, 'ended', { ended: at(-48 * hour) });
    await add(10, 'ended', { archive: false });
    await add(11, 'scheduled');
    await db.query('UPDATE stream SET scheduled_start_at=NULL WHERE id=$1', [id(11)]);

    const result = await listHomeFeedSnapshot();
    expect(result.snapshotAtMs).toBe(NOW);
    expect(ids(result.live)).toEqual([id(1), id(2), id(3)]);
    expect(ids(result.upcoming)).toEqual([id(4), id(5)]);
    expect(ids(result.recent)).toEqual([id(8)]);
    expect(result.upcoming[0]?.scheduledStartAt).toBeInstanceOf(Date);
    expect(io.queries).toHaveLength(1);
    const query = io.queries[0]!;
    expect(query.text.match(/union all/g)).toHaveLength(2);
    expect(query.text.match(/limit \$\d+/g)).toHaveLength(3);
    expect(query.params.filter((value) => value === 30)).toHaveLength(3);
    expect(query.params.filter((value) => value === at(5 * minute))).toHaveLength(2);
    expect(query.text).toContain('order by "bucket" asc, "position" asc');
    expect(io.subtitles).toHaveBeenCalledTimes(1);
  });

  it('moves a stream exactly once across the time and status transitions', async () => {
    await add(1, 'scheduled', { scheduled: at(5 * minute + 1) });
    const upcoming = await listHomeFeedSnapshot();
    expect(ids(upcoming.upcoming)).toEqual([id(1)]);
    expect(upcoming.live).toEqual([]);
    vi.mocked(Date.now).mockReturnValue(NOW + 1);
    const starting = await listHomeFeedSnapshot();
    expect(ids(starting.live)).toEqual([id(1)]);
    expect(starting.upcoming).toEqual([]);
    await db.query("UPDATE stream SET status='live', actual_start_at=$1 WHERE id=$2", [at(0), id(1)]);
    const live = await listHomeFeedSnapshot();
    expect(ids(live.live)).toEqual([id(1)]);
    await db.query("UPDATE stream SET status='ended', actual_end_at=$1 WHERE id=$2", [at(1), id(1)]);
    const ended = await listHomeFeedSnapshot();
    expect(ids(ended.recent)).toEqual([id(1)]);
    expect(ended.live).toEqual([]);
    expect(ended.upcoming).toEqual([]);
    expect(io.queries).toHaveLength(4); // One stream statement per snapshot.
  });

  it('bounds each bucket before returning rows and preserves tie ordering and subtitle flags', async () => {
    for (let n = 1; n <= 35; n++) {
      await add(n, 'live');
      await add(100 + n, 'scheduled');
      await add(200 + n, 'ended');
    }
    io.subtitles.mockResolvedValue({ tracks: ['youtube:video-1'], jobs: ['youtube:video-101'] });
    const result = await listHomeFeedSnapshot();
    expect(HOME_FEED_LIMITS).toEqual({ live: 30, upcoming: 30, recent: 30 });
    expect(HOME_FEED_HORIZON_HOURS).toEqual({ upcoming: 168, recent: 48 });
    expect(ids(result.live)).toEqual(Array.from({ length: 30 }, (_, i) => id(i + 1)));
    expect(ids(result.upcoming)).toEqual(Array.from({ length: 30 }, (_, i) => id(i + 101)));
    expect(ids(result.recent)).toEqual(Array.from({ length: 30 }, (_, i) => id(235 - i)));
    expect(result.live[0]?.hasSubtitles).toBe(true);
    expect(result.upcoming[0]?.hasSubtitlesPending).toBe(true);
    expect(result.live[0]).not.toHaveProperty('bucket');
    expect(result.live[0]).not.toHaveProperty('position');
    expect(io.queries).toHaveLength(1);
    expect(io.subtitles).toHaveBeenCalledTimes(1);
  });

  it('applies visibility, branch, game, platform and channel filters to every bucket', async () => {
    for (const [index, status] of ['live', 'scheduled', 'ended'].entries()) {
      const base = index * 100;
      const state = status as 'live' | 'scheduled' | 'ended';
      await add(base + 1, state);
      await add(base + 2, state, { topic: 'valorant' });
      await add(base + 3, state, { channel: 1001 });
      await add(base + 4, state, { hidden: true });
      await add(base + 5, state, { channel: 1002 });
      await add(base + 6, state, { channel: 1003 });
      await add(base + 7, state, { platform: 'twitch', video: 'schedule:placeholder' });
      await add(base + 8, state, { platform: 'twitch' });
      // A stale ingest topic must not override the authoritative classifier.
      await add(base + 9, state);
      await db.query(`INSERT INTO stream_classification VALUES ($1,'gaming','VALORANT','valorant',$2)`,
        [id(base + 9), at(0)]);
    }
    const result = await listHomeFeedSnapshot({ branchFilter: 'JP', gameFilter: 'apex', platformFilter: 'youtube' });
    expect(ids(result.live)).toEqual([id(1)]);
    expect(ids(result.upcoming)).toEqual([id(101)]);
    expect(ids(result.recent)).toEqual([id(201)]);
    const channel = await listHomeFeedSnapshot({ channelIdsFilter: [id(1001)] });
    expect(ids(channel.live)).toEqual([id(3)]);
    expect(ids(channel.upcoming)).toEqual([id(103)]);
    expect(ids(channel.recent)).toEqual([id(203)]);
    const unfiltered = await listHomeFeedSnapshot();
    const publicIds = ids([...unfiltered.live, ...unfiltered.upcoming, ...unfiltered.recent]);
    expect(publicIds).toEqual(expect.arrayContaining([id(8), id(108), id(208)]));
    expect(publicIds).not.toEqual(expect.arrayContaining([id(7)]));
    expect(publicIds).not.toEqual(expect.arrayContaining([id(107)]));
    expect(publicIds).not.toEqual(expect.arrayContaining([id(207)]));
    const empty = await listHomeFeedSnapshot({ channelIdsFilter: [] });
    expect(empty).toEqual({ snapshotAtMs: NOW, live: [], upcoming: [], recent: [] });
    expect(io.subtitles).toHaveBeenCalledTimes(3); // Empty rows need no decoration query.
  });

  it('keeps the home cache at 30 seconds and avoids all I/O during a placeholder build', async () => {
    expect(io.caches.find(({ keys }) => keys[0] === 'home-feed-snapshot')?.options)
      .toEqual({ revalidate: 30, tags: ['streams'] });
    io.skipBuild = true;
    expect(await listHomeFeedSnapshot()).toEqual({ snapshotAtMs: NOW, live: [], upcoming: [], recent: [] });
    expect(io.queries).toHaveLength(0);
    expect(io.subtitles).not.toHaveBeenCalled();
  });
});
