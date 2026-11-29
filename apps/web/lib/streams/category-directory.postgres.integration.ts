import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (cb: unknown) => cb }));
import {
  loadGameTotals,
  loadLiveCategoryTiles,
  loadTypeTotals,
  mergeCategoryDirectory,
  type CategoryTotals,
} from './category-directory';

const rawUrl = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!rawUrl) throw Error('TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(rawUrl);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname)
  || url.pathname !== '/tsukimi_pr_test' || url.search || url.hash) throw Error('Refusing non-isolated database');
const ns = `category_directory_${randomUUID().replaceAll('-', '')}`;
const pg = postgres(rawUrl, { max: 1, prepare: false, ssl: false, connection: { search_path: `${ns},public`, statement_timeout: 10000 } });
const db = drizzle(pg) as unknown as Parameters<typeof loadGameTotals>[0];
let created = false;

// The pre-split directory SQL, verbatim apart from inlined parameters.
const VISIBLE = `stream.is_hidden = false AND channel.is_active = true AND channel.review_status = 'approved'
  AND (stream.platform <> 'twitch' OR stream.platform_video_id NOT LIKE 'schedule:%')`;
const REACHABLE = `(stream.status = 'live' OR (stream.status = 'ended' AND stream.has_archive = true))`;
const TYPE_KEY = `CASE WHEN stream.topic_slug = 'freechat' THEN 'freechat' ELSE stream_classification.stream_type END`;
const REFERENCE_GAMES = `
  SELECT lower(trim(stream_classification.game_canonical)) AS key,
         mode() WITHIN GROUP (ORDER BY trim(stream_classification.game_canonical)) AS label,
         count(*)::int AS streams,
         count(*) FILTER (WHERE stream.status = 'live')::int AS live,
         max(coalesce(stream.actual_end_at, stream.actual_start_at)) AS last_at,
         (array_agg(stream.channel_id ORDER BY stream.actual_start_at DESC NULLS LAST)
            FILTER (WHERE stream.status = 'live'))[1:8] AS live_channel_ids
    FROM stream
    JOIN channel ON channel.id = stream.channel_id
    JOIN stream_classification ON stream_classification.stream_id = stream.id
   WHERE ${VISIBLE} AND ${REACHABLE}
     AND stream_classification.game_canonical IS NOT NULL AND trim(stream_classification.game_canonical) <> ''
   GROUP BY 1
   ORDER BY live DESC, streams DESC`;
const REFERENCE_TYPES = `
  SELECT ${TYPE_KEY} AS key,
         count(*)::int AS streams,
         count(*) FILTER (WHERE stream.status = 'live')::int AS live,
         max(coalesce(stream.actual_end_at, stream.actual_start_at)) AS last_at,
         (array_agg(stream.channel_id ORDER BY stream.actual_start_at DESC NULLS LAST)
            FILTER (WHERE stream.status = 'live'))[1:8] AS live_channel_ids
    FROM stream
    JOIN channel ON channel.id = stream.channel_id
    LEFT JOIN stream_classification ON stream_classification.stream_id = stream.id
   WHERE ${VISIBLE} AND ${REACHABLE}
     AND (stream.topic_slug = 'freechat' OR stream_classification.stream_type IN ('chat', 'karaoke', 'watchalong', 'collab', 'other'))
   GROUP BY 1`;
const TYPE_KEYS = new Set(['chat', 'karaoke', 'watchalong', 'collab', 'other', 'freechat']);

interface Comparable { key: string; label: string; streams: number; live: number; lastAt: string | null; liveChannels: string[] }
const firstThree = (ids: string[] | null) => [...new Set(ids ?? [])].slice(0, 3);
const iso = (v: Date | string | null) => (v == null ? null : new Date(v).toISOString());

async function reference(): Promise<Comparable[]> {
  const games = await pg.unsafe(REFERENCE_GAMES);
  const types = await pg.unsafe(REFERENCE_TYPES);
  return [
    ...games.map((g) => ({ key: `game:${g.key}`, label: g.label as string, streams: g.streams as number, live: g.live as number, lastAt: iso(g.last_at), liveChannels: firstThree(g.live_channel_ids) })),
    ...types.filter((t) => TYPE_KEYS.has(t.key)).map((t) => ({ key: `type:${t.key}`, label: t.key as string, streams: t.streams as number, live: t.live as number, lastAt: iso(t.last_at), liveChannels: firstThree(t.live_channel_ids) })),
  ].sort((a, b) => (a.key < b.key ? -1 : 1));
}

async function current(games?: Awaited<ReturnType<typeof loadGameTotals>>, types?: Awaited<ReturnType<typeof loadTypeTotals>>) {
  const rows = mergeCategoryDirectory(games ?? await loadGameTotals(db), types ?? await loadTypeTotals(db), await loadLiveCategoryTiles(db));
  return rows;
}
const comparable = (rows: Awaited<ReturnType<typeof current>>): Comparable[] => rows
  .map((r) => ({ key: r.key, label: r.kind === 'type' ? r.value : r.label, streams: r.streams, live: r.live, lastAt: r.lastAt, liveChannels: r.liveChannels.map((c) => c.id) }))
  .sort((a, b) => (a.key < b.key ? -1 : 1));

const c1 = randomUUID(), c2 = randomUUID(), c3 = randomUUID(), c4 = randomUUID(), pending = randomUUID(), inactive = randomUUID();
let seq = 0;
async function addStream(opts: {
  channel?: string; status?: string; archive?: boolean; hidden?: boolean; platform?: string; videoId?: string;
  topic?: string | null; game?: string | null; type?: string | null; classified?: boolean;
  start?: string | null; end?: string | null; thumb?: string | null;
}): Promise<string> {
  const id = randomUUID();
  seq++;
  await pg`INSERT INTO stream (id, channel_id, platform, platform_video_id, status, has_archive, is_hidden, topic_slug, thumbnail_url, actual_start_at, actual_end_at, scheduled_start_at)
    VALUES (${id}, ${opts.channel ?? c1}, ${opts.platform ?? 'youtube'}, ${opts.videoId ?? `v${seq}`}, ${opts.status ?? 'ended'}, ${opts.archive ?? true},
            ${opts.hidden ?? false}, ${opts.topic ?? null}, ${opts.thumb === undefined ? `https://thumb.test/${seq}` : opts.thumb},
            ${opts.start === undefined ? `2026-09-01T00:00:00Z` : opts.start}::timestamptz + ${opts.start === undefined ? `${seq} minutes` : '0 minutes'}::interval,
            ${opts.end ?? null}, ${'2026-09-01T00:00:00Z'})`;
  if (opts.classified !== false) {
    await pg`INSERT INTO stream_classification (stream_id, game_canonical, stream_type) VALUES (${id}, ${opts.game ?? null}, ${opts.type ?? 'other'})`;
  }
  return id;
}

beforeAll(async () => {
  await pg.unsafe(`CREATE SCHEMA ${ns}`); created = true;
  await pg.unsafe(`
    CREATE TABLE channel (id uuid PRIMARY KEY, slug text NOT NULL, display_name text NOT NULL, avatar_url text, accent_color text,
      is_active boolean NOT NULL, review_status text NOT NULL);
    CREATE TABLE stream (id uuid PRIMARY KEY, channel_id uuid NOT NULL REFERENCES channel(id), platform text NOT NULL, platform_video_id text NOT NULL,
      status text NOT NULL, has_archive boolean NOT NULL, is_hidden boolean NOT NULL, topic_slug text, thumbnail_url text,
      actual_start_at timestamptz, actual_end_at timestamptz, scheduled_start_at timestamptz);
    CREATE INDEX stream_status_scheduled_idx ON stream (status, scheduled_start_at);
    CREATE COLLATION lower_first (provider = icu, locale = 'und-u-kf-lower');
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY REFERENCES stream(id), game_canonical text COLLATE lower_first, stream_type text);
    CREATE TABLE category_art (game_key text PRIMARY KEY, box_art_url text);`);
  await pg`INSERT INTO channel VALUES
    (${c1}, 'one', 'One', 'https://avatar.test/1', '#111', true, 'approved'),
    (${c2}, 'two', 'Two', null, null, true, 'approved'),
    (${c3}, 'three', 'Three', null, '#333', true, 'approved'),
    (${c4}, 'four', 'Four', null, null, true, 'approved'),
    (${pending}, 'pending', 'Pending', null, null, true, 'pending'),
    (${inactive}, 'inactive', 'Inactive', null, null, false, 'approved')`;

  // Case and whitespace variants of one game, with a tied most-common spelling.
  // The column sorts lowercase first, unlike JavaScript's code-point order.
  for (const game of ['Apex Legends', 'Apex Legends', 'APEX LEGENDS', 'APEX LEGENDS', ' apex legends ']) await addStream({ game, type: 'other' });
  for (const game of ['Valorant', 'VALORANT', 'Valorant']) await addStream({ game, type: 'collab', end: '2026-09-20T00:00:00Z' });
  // Everything the visibility and reachability predicates must exclude.
  await addStream({ game: 'Apex Legends', hidden: true });
  await addStream({ game: 'Apex Legends', archive: false });
  await addStream({ game: 'Apex Legends', status: 'upcoming', archive: false });
  await addStream({ game: 'Apex Legends', platform: 'twitch', videoId: 'schedule:1', status: 'live' });
  await addStream({ game: 'Apex Legends', channel: pending });
  await addStream({ game: 'Apex Legends', channel: inactive, status: 'live' });
  await addStream({ game: '   ', type: 'chat' });
  await addStream({ game: '', type: 'karaoke' });
  await addStream({ game: null, type: 'watchalong' });
  // Free chat wins over its classification; unclassified free chat still counts as a type.
  await addStream({ topic: 'freechat', type: 'chat', game: 'Just Chatting' });
  await addStream({ topic: 'freechat', classified: false });
  await addStream({ type: 'freechat' });
  await addStream({ type: 'not-a-type', game: 'Minecraft' });
  // Live now: two channels in one game, one with two broadcasts, plus unknown start time.
  await addStream({ game: 'Valorant', type: 'collab', status: 'live', archive: false, channel: c2, start: '2026-09-10T01:00:00Z' });
  await addStream({ game: 'VALORANT', type: 'collab', status: 'live', archive: false, channel: c3, start: '2026-09-10T02:00:00Z' });
  await addStream({ game: 'Valorant', type: 'chat', status: 'live', archive: false, channel: c3, start: '2026-09-10T00:00:00Z' });
  await addStream({ game: 'Minecraft', type: 'chat', status: 'live', archive: false, channel: c4, start: null });
  await addStream({ topic: 'freechat', status: 'live', archive: false, channel: c1, start: '2026-09-10T03:00:00Z', thumb: null });
  // Sixty art-less games with distinct sizes exercise the 48-tile mosaic cap.
  await pg`INSERT INTO category_art VALUES ('apex legends', 'https://art.test/apex-{width}x{height}.jpg'), ('valorant', null)`;
  for (let g = 1; g <= 60; g++) for (let i = 0; i < g; i++) await addStream({ game: `Filler ${String(g).padStart(2, '0')}`, channel: [c1, c2, c3, c4][i % 4] });
  await pg.unsafe('ANALYZE stream; ANALYZE stream_classification; ANALYZE channel');
});
afterAll(async () => { if (created) await pg.unsafe(`DROP SCHEMA ${ns} CASCADE`); await pg.end(); });

describe('category directory split on PostgreSQL', () => {
  it('equals the single-query directory when totals and live are read together', async () => {
    const rows = await current();
    expect(comparable(rows)).toEqual(await reference());
    const apex = rows.find((r) => r.key === 'game:apex legends')!;
    expect(apex.label).toBe('Apex Legends');
    expect(apex.boxArtUrl).toBe('https://art.test/apex-{width}x{height}.jpg');
    expect(rows.find((r) => r.key === 'type:freechat')).toMatchObject({ streams: 3, live: 1 });
  });

  it('fetches the latest four thumbnails of the 48 largest art-less games; live ones outside borrow live thumbnails', async () => {
    const games = await loadGameTotals(db);
    const withThumbs = games.rows.filter((r) => r.thumbs.length > 0).map((r) => r.key);
    expect(withThumbs).toEqual(Array.from({ length: 48 }, (_, i) => `filler ${String(60 - i).padStart(2, '0')}`));
    const reference = await pg.unsafe(`
      SELECT thumbnail_url FROM stream JOIN channel ON channel.id = stream.channel_id
        JOIN stream_classification ON stream_classification.stream_id = stream.id
       WHERE ${VISIBLE} AND ${REACHABLE} AND thumbnail_url IS NOT NULL AND lower(trim(game_canonical)) = 'filler 60'
       ORDER BY coalesce(actual_start_at, scheduled_start_at) DESC NULLS LAST LIMIT 4`);
    expect(games.rows.find((r) => r.key === 'filler 60')!.thumbs).toEqual(reference.map((r) => r.thumbnail_url));
    const rows = await current(games);
    expect(rows.find((r) => r.key === 'game:apex legends')!.thumbs).toEqual([]);
    const liveValorant = await pg.unsafe(`
      SELECT thumbnail_url FROM stream JOIN stream_classification ON stream_classification.stream_id = stream.id
       WHERE status = 'live' AND platform = 'youtube' AND lower(trim(game_canonical)) = 'valorant'
       ORDER BY actual_start_at DESC NULLS LAST, stream.id`);
    expect(rows.find((r) => r.key === 'game:valorant')!.thumbs).toEqual(liveValorant.map((r) => r.thumbnail_url));
  });

  // Live fixtures avoid tied start times: the old aggregate left the order of
  // ties unspecified, while the overlay breaks them by stream id.
  const snapshotStreams = (games: CategoryTotals, types: CategoryTotals) => new Map<string, number>([
    ...games.rows.map((r) => [`game:${r.key}`, r.streams] as const),
    ...types.rows.map((r) => [`type:${r.key}`, r.streams] as const),
  ]);
  async function cleanup(added: string[]) {
    await pg`DELETE FROM stream_classification WHERE stream_id IN ${pg(added)}`;
    await pg`DELETE FROM stream WHERE id IN ${pg(added)}`;
  }

  it('overlay newer than the totals: live fields current, counts from the snapshot, new categories by their live streams', async () => {
    const games = await loadGameTotals(db);
    const types = await loadTypeTotals(db);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const added = [
      await addStream({ game: 'Valorant', type: 'karaoke', status: 'live', archive: false, channel: c1, start: future }),
      await addStream({ game: 'valorant', type: 'chat', status: 'live', archive: false, channel: c2, start: '2026-09-02T00:00:00Z' }),
      await addStream({ game: 'Just Chatting', type: 'karaoke', status: 'live', archive: false, channel: c3, start: null }),
      await addStream({ game: 'Brand New Game', type: 'watchalong', status: 'live', archive: false, channel: c4, start: '2026-09-03T00:00:00Z' }),
      await addStream({ topic: 'freechat', status: 'live', archive: false, channel: c2, start: '2026-09-04T00:00:00Z', classified: false }),
    ];
    try {
      const snapshot = snapshotStreams(games, types);
      const expected = (await reference()).map((r) => (snapshot.has(r.key) ? { ...r, streams: snapshot.get(r.key)! } : r));
      const rows = await current(games, types);
      expect(comparable(rows)).toEqual(expected);
      expect(rows.find((r) => r.key === 'game:brand new game')).toMatchObject({ label: 'Brand New Game', streams: 1, live: 1, boxArtUrl: null });
      expect(rows.find((r) => r.key === 'game:valorant')!.streams).toBe(snapshot.get('game:valorant'));
    } finally {
      await cleanup(added);
    }
  });

  it('overlay older than the totals: a stream that ended and was archived in between is counted once', async () => {
    const shortLived = await addStream({ game: 'Short Lived', type: 'collab', status: 'live', archive: false, channel: c4, start: '2026-09-05T00:00:00Z' });
    const live = await loadLiveCategoryTiles(db);
    const [ending] = await pg`SELECT stream.id FROM stream JOIN stream_classification ON stream_id = stream.id
      WHERE status = 'live' AND channel_id = ${c2} AND lower(trim(game_canonical)) = 'valorant'`;
    await pg`UPDATE stream SET status = 'ended', has_archive = true, actual_end_at = '2026-09-10T05:00:00Z' WHERE id IN ${pg([ending!.id, shortLived])}`;
    try {
      const rows = mergeCategoryDirectory(await loadGameTotals(db), await loadTypeTotals(db), live);
      const reference_ = new Map((await reference()).map((r) => [r.key, r.streams]));
      for (const r of rows) expect([r.key, r.streams]).toEqual([r.key, reference_.get(r.key)]);
      expect(rows.find((r) => r.key === 'game:short lived')).toMatchObject({ streams: 1, live: 1 });
    } finally {
      await pg`UPDATE stream SET status = 'live', has_archive = false, actual_end_at = null WHERE id = ${ending!.id}`;
      await cleanup([shortLived]);
    }
  });

  it('an archived stream revived to live after the snapshot is counted once', async () => {
    const revived = await addStream({ game: 'Revival Game', type: 'collab', channel: c3, start: '2026-09-06T00:00:00Z' });
    const games = await loadGameTotals(db);
    const types = await loadTypeTotals(db);
    await pg`UPDATE stream SET status = 'live', has_archive = false WHERE id = ${revived}`;
    try {
      const rows = await current(games, types);
      const reference_ = new Map((await reference()).map((r) => [r.key, r] as const));
      expect(rows.find((r) => r.key === 'game:revival game')).toMatchObject({ streams: 1, live: 1 });
      expect(reference_.get('game:revival game')).toMatchObject({ streams: 1, live: 1 });
      expect(rows.find((r) => r.key === 'type:collab')!.streams).toBe(reference_.get('type:collab')!.streams);
    } finally {
      await cleanup([revived]);
    }
  });

  it('a live stream reclassified after the snapshot keeps its old place in the counts until the next refill', async () => {
    const added = [
      await addStream({ game: 'Reclass From', status: 'live', archive: false, channel: c1, start: '2026-09-07T00:00:00Z' }),
      await addStream({ game: 'Reclass To', channel: c2, start: '2026-09-07T01:00:00Z' }),
      await addStream({ game: 'Reclass Other', status: 'live', archive: false, channel: c3, start: '2026-09-07T02:00:00Z' }),
    ];
    const games = await loadGameTotals(db);
    await pg`UPDATE stream_classification SET game_canonical = 'Reclass To' WHERE stream_id = ${added[0]!}`;
    await pg`UPDATE stream_classification SET game_canonical = 'Reclass Absent' WHERE stream_id = ${added[2]!}`;
    try {
      const rows = new Map((await current(games)).map((r) => [r.key, r] as const));
      // Counts stay where the snapshot put them; live state follows the overlay.
      expect(rows.get('game:reclass from')).toMatchObject({ streams: 1, live: 0 });
      expect(rows.get('game:reclass to')).toMatchObject({ streams: 1, live: 1 });
      expect(rows.get('game:reclass other')).toMatchObject({ streams: 1, live: 0 });
      // A category the snapshot lacks is counted by its live streams.
      expect(rows.get('game:reclass absent')).toMatchObject({ streams: 1, live: 1 });
      // After the next refill every count matches the old single query again.
      expect(comparable(await current())).toEqual(await reference());
    } finally {
      await cleanup(added);
    }
  });

  it('labels a live-only game by the database collation', async () => {
    const games = await loadGameTotals(db);
    const added = [
      await addStream({ game: 'TIE GAME', status: 'live', archive: false, channel: c1, start: '2026-09-04T00:00:00Z' }),
      await addStream({ game: 'Tie Game', status: 'live', archive: false, channel: c2, start: '2026-09-04T01:00:00Z' }),
    ];
    try {
      const row = (await current(games)).find((r) => r.key === 'game:tie game')!;
      expect(row.label).toBe('Tie Game');
      expect(row.label).toBe((await reference()).find((r) => r.key === 'game:tie game')!.label);
    } finally {
      await pg`DELETE FROM stream_classification WHERE stream_id IN ${pg(added)}`;
      await pg`DELETE FROM stream WHERE id IN ${pg(added)}`;
    }
  });

  it('counts every live row when there are hundreds, capping only the channel candidates', async () => {
    const added: string[] = [];
    const channels = [c1, c2, c3, c4];
    for (let i = 0; i < 205; i++) added.push(await addStream({ game: 'Overflow A', status: 'live', archive: false, channel: channels[i % 4], start: new Date(Date.UTC(2026, 8, 20, 0, i)).toISOString() }));
    for (let i = 0; i < 5; i++) added.push(await addStream({ game: 'Overflow B', status: 'live', archive: false, channel: channels[i % 4], start: i === 0 ? null : `2026-09-01T0${i}:00:00Z` }));
    try {
      const rows = await current();
      expect(comparable(rows)).toEqual(await reference());
      expect(rows.find((r) => r.key === 'game:overflow a')).toMatchObject({ live: 205, streams: 205 });
      expect(rows.find((r) => r.key === 'game:overflow b')).toMatchObject({ live: 5, streams: 5 });
    } finally {
      await pg`DELETE FROM stream_classification WHERE stream_id IN ${pg(added)}`;
      await pg`DELETE FROM stream WHERE id IN ${pg(added)}`;
    }
  });

  it('lags only the all-time fields of a stream that ends after the totals', async () => {
    const games = await loadGameTotals(db);
    const [ending] = await pg`SELECT stream.id FROM stream JOIN stream_classification ON stream_id = stream.id
      WHERE status = 'live' AND channel_id = ${c2} AND lower(trim(game_canonical)) = 'valorant'`;
    await pg`UPDATE stream SET status = 'ended', has_archive = true, actual_end_at = '2026-09-28T05:00:00Z' WHERE id = ${ending!.id}`;
    try {
      const valorant = (await current(games)).find((r) => r.key === 'game:valorant')!;
      const expected = (await reference()).find((r) => r.key === 'game:valorant')!;
      expect({ streams: valorant.streams, live: valorant.live, liveChannels: valorant.liveChannels.map((c) => c.id) })
        .toEqual({ streams: expected.streams, live: expected.live, liveChannels: expected.liveChannels });
      expect(expected.lastAt).toBe('2026-09-28T05:00:00.000Z');
      expect(valorant.lastAt).toBe(games.rows.find((r) => r.key === 'valorant')!.lastAt);
    } finally {
      await pg`UPDATE stream SET status = 'live', has_archive = false, actual_end_at = null WHERE id = ${ending!.id}`;
    }
  });
});
