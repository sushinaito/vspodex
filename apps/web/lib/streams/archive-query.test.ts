import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  queries: [] as { text: string; params: unknown[] }[],
  execute: (async () => {
    throw new Error('fixture database not ready');
  }) as (text: string, params: unknown[], method: string) => Promise<{ rows: unknown[] }>,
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
  const database = drizzle(async (text, params, method) => {
    io.queries.push({ text, params });
    return io.execute(text, params, method);
  });
  return { ...original, getDb: () => database };
});
import { listArchiveStreams, getArchiveTotal, getArchiveFacetCounts, getArchiveDropCounts, listArchiveGameOptions, listUpcomingStreams, countFeedStreams } from './queries';
import { parseArchiveFilters } from './archive-filters';

// Reuse the DB package's existing offline PostgreSQL test runtime, rather than
// adding a second PGlite dependency to the web application.
interface FixtureDatabase {
  exec(sql: string): Promise<unknown>;
  query<T>(sql: string, params?: unknown[], options?: {
    rowMode?: 'array'; parsers: Record<number, (value: string) => string>;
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
    CREATE TABLE subtitle_track (platform text, platform_video_id text);
    CREATE TABLE stream_collaborator (stream_id uuid, review_status text);
    CREATE TABLE clip_video (source_stream_id uuid, status text);
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY, stream_type text,
      game_canonical text, resolved_topic_slug text, classified_at timestamptz);
  `);
  // Match the string timestamp values passed to Drizzle by postgres-js.
  io.execute = (text, params, method) => db.query<unknown[]>(text, params, {
    ...(method === 'execute' ? {} : { rowMode: 'array' as const }), parsers: { 1184: (value) => value, 1114: (value) => value },
  });
}, 30_000);

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  io.skipBuild = false;
  io.queries.length = 0;
  io.subtitles.mockReset().mockResolvedValue({ tracks: [], jobs: [] });
  await db.exec('TRUNCATE stream_classification, stream, channel, subtitle_track, stream_collaborator, clip_video');
  for (const [n, country, active, review] of [
    [1000, 'JP', true, 'approved'], [1001, 'EN', true, 'approved'],
    [1002, 'JP', false, 'approved'], [1003, 'JP', true, 'pending'],
  ] as const) {
    await db.query('INSERT INTO channel VALUES ($1,$2,$2,NULL,NULL,$3,$4,$5)',
      [id(n), `channel-${n}`, country, active, review]);
  }
});
afterAll(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await db.close(); });


const filters = (params: Record<string, string> = {}) => parseArchiveFilters(params);
const archive = (params: Record<string, string> = {}, offset = 0, limit = 36) =>
  listArchiveStreams({ filters: filters(params), offset, limit });

describe('unified archive SQL against PostgreSQL fixtures', () => {
  it.each(['new', 'old', 'long'])('paginates equal end times and lengths uniquely for sort=%s', async (sort) => {
    for (const n of [4, 2, 1, 3]) await add(n, 'ended');
    const first = await archive({ sort }, 0, 2);
    const second = await archive({ sort }, 2, 2);
    const expected = sort === 'old' ? [1, 2, 3, 4] : [4, 3, 2, 1];
    expect(ids([...first, ...second])).toEqual(expected.map(id));
    expect(io.queries).toHaveLength(2);
    expect(io.queries[0]!.text).toMatch(/order by .*"stream"\."id" (asc|desc) limit/);
  });

  it('keeps list, total, facets, rescue counts and game options on the same visible archive', async () => {
    await add(1, 'ended');
    await add(2, 'ended', { platform: 'twitch', channel: 1001 });
    await add(3, 'ended', { hidden: true });
    await add(4, 'ended', { archive: false });
    await add(5, 'ended', { channel: 1002 });
    await add(6, 'ended', { channel: 1003 });
    await add(7, 'scheduled');
    await add(8, 'ended', { platform: 'twitch', video: 'schedule:hidden' });
    await add(9, 'ended');
    await db.query('UPDATE stream SET actual_end_at=NULL WHERE id=$1', [id(9)]);
    await db.exec("INSERT INTO stream_classification SELECT id, 'gameplay', ' Fixture Game ', NULL, now() FROM stream");
    expect(ids(await archive())).toEqual([id(2), id(1)]);
    expect(await getArchiveTotal(filters())).toBe(2);
    const facets = await getArchiveFacetCounts();
    expect(facets).toMatchObject({ total: 2, platforms: { youtube: 1, twitch: 1 }, branches: { JP: 1, EN: 1 }, flags: { sub: 0, collab: 0, clip: null } });
    expect(facets.years).toEqual([{ year: 2026, count: 2 }]);
    expect(facets.members.map(m => m.slug)).toEqual(['channel-1000', 'channel-1001']);
    expect(await getArchiveDropCounts([filters(), filters({ platform: 'twitch' })])).toEqual([2, 1]);
    const games = await listArchiveGameOptions(1);
    expect(games).toEqual([{ value: 'Fixture Game', label: 'Fixture Game', count: 2 }]);
    // The picker trims its label. Selecting it must still match padded DB text.
    expect(await getArchiveTotal(filters({ game: games[0]!.value }))).toBe(2);
    expect(io.queries).toHaveLength(6);
    expect(io.queries.every(q => !/description|raw_json|cues/.test(q.text))).toBe(true);
  });

  it('uses EXISTS for duplicate flags, excludes pending/hidden markers and ANDs selected facets', async () => {
    for (const n of [1, 2, 3]) await add(n, 'ended');
    await db.query("INSERT INTO subtitle_track VALUES ('youtube','video-1'),('youtube','video-1')");
    await db.query("INSERT INTO stream_collaborator VALUES ($1,'approved'),($1,'approved'),($2,'pending')", [id(1), id(2)]);
    await db.query("INSERT INTO clip_video VALUES ($1,'visible'),($1,'visible'),($2,'hidden')", [id(1), id(2)]);
    expect(await getArchiveTotal(filters({ flag: 'sub,collab,clip', platform: 'youtube', member: 'channel-1000', branch: 'jp' }))).toBe(1);
    expect(ids(await archive({ flag: 'clip' }))).toEqual([id(1)]);
    expect(await getArchiveFacetCounts()).toMatchObject({ total: 3, flags: { sub: 1, collab: 1, clip: null } });
    expect(await getArchiveTotal(filters({ flag: 'sub', branch: 'en' }))).toBe(0);
  });

  it('includes an entire UTC end date and makes duration counts match filter boundaries', async () => {
    for (const [n, minutes] of [[1, 29], [2, 30], [3, 31], [4, 119], [5, 120], [6, 121], [7, null]] as const) {
      await add(n, 'ended');
      await db.query("UPDATE stream SET actual_end_at='2026-09-12T23:59:59.999999Z', actual_start_at=CASE WHEN $2::int IS NULL THEN NULL ELSE '2026-09-12T23:59:59.999999Z'::timestamptz - $2 * interval '1 minute' END WHERE id=$1", [id(n), minutes]);
    }
    await add(8, 'ended', { ended: '2026-09-13T00:00:00Z' });
    expect(await getArchiveTotal(filters({ from: '2026-09-12', to: '2026-09-12' }))).toBe(7);
    for (const [dur, expected] of [['short', [1]], ['mid', [2, 3, 4]], ['long', [5, 6]]] as const) {
      expect(ids(await archive({ dur, from: '2026-09-12', to: '2026-09-12', sort: 'old' }))).toEqual(expected.map(id));
      const facets = await getArchiveFacetCounts();
      expect(await getArchiveTotal(filters({ dur }))).toBe(facets.durations[dur]);
    }
  });

  it('keeps upcoming offset pages unique at tied scheduled times and retains the horizon', async () => {
    for (const n of [3, 1, 4, 2]) await add(n, 'scheduled');
    await add(5, 'scheduled', { scheduled: at(8 * 24 * hour) });
    const opts = { limit: 2, withinHours: 7 * 24, memberSlugsFilter: ['channel-1000'] };
    expect(ids(await listUpcomingStreams(opts))).toEqual([id(1), id(2)]);
    expect(ids(await listUpcomingStreams({ ...opts, offset: 2 }))).toEqual([id(3), id(4)]);
    expect(await countFeedStreams('upcoming', opts)).toBe(4);
  });

  it('counts the inclusive seven-day boundary so the 61st upcoming stream has a page', async () => {
    for (let n = 1; n <= 60; n++) await add(n, 'scheduled');
    await add(61, 'scheduled', { scheduled: at(168 * hour) });
    await add(62, 'scheduled', { scheduled: at(168 * hour + 1) });
    const opts = { limit: 60, withinHours: 168 };
    expect(await listUpcomingStreams(opts)).toHaveLength(60);
    expect(ids(await listUpcomingStreams({ ...opts, offset: 60 }))).toEqual([id(61)]);
    expect(await countFeedStreams('upcoming', opts)).toBe(61);
  });

  it('keeps expensive facet/game caches shared for five minutes without worker invalidation', () => {
    for (const key of ['get-archive-facet-counts', 'list-archive-game-options']) {
      expect(io.caches.find(c => c.keys.includes(key))?.options).toEqual({ revalidate: 300 });
    }
  });
});
