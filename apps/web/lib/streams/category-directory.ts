/**
 * The /category directory — every category with its size and what is live in
 * it right now. Pure data layer (no React / Next), like ./queries.
 *
 * Two kinds of category share the wall, matching `buildCategoryCondition` in
 * ./queries so a tile's counts agree with the archive page it opens:
 *
 *   • games — grouped by `lower(trim(game_canonical))`, the classifier's
 *     free-form English name folded for case ("Valorant" / "VALORANT"). The
 *     label is the most common spelling, ties going to the first in sort
 *     order (what `mode() WITHIN GROUP` picked before the split below).
 *   • stream types — 雑談 / 歌枠 / 同時視聴 / コラボ / その他 from
 *     `stream_classification.stream_type`, plus フリーチャット from
 *     `stream.topic_slug` (a free-chat room classifies as `chat` but is its
 *     own category; the CASE below applies the same priority the archive
 *     condition does with `notFreeChatTopicSql`).
 *
 * "Streams" counts live broadcasts plus ended ones the public can still open
 * (`has_archive`), so the number is "what this tile leads to", not the raw
 * classification total.
 *
 * Two cache lifetimes. The all-time totals (counts, labels, last activity,
 * box art, mosaic thumbnails) scan every reachable stream — ~7,300 pages on
 * 2026-09-28, 68 ms warm but 5–10 s when the database's cached pages had been
 * swapped out — so they revalidate hourly and carry no tag. Only the live
 * overlay (live counts and channels) follows the `streams` tag the worker
 * pushes after every poll; it reads the live rows by index.
 *
 * Stream counts come only from the totals snapshot. The two caches refill
 * independently, so the overlay can be older or newer than the totals, and
 * adding its streams to a snapshot count could count one stream twice (one
 * that ended and was archived between the two fills, one revived, or one
 * reclassified). The overlay contributes live counts, live channels and last
 * activity, which are safe in either order; a category missing from the
 * snapshot gets a tile counted by its live streams. So a tile's count omits
 * streams that went live since its snapshot, and a live stream reclassified
 * into a category the snapshot lacks also stays counted under its old tile,
 * until the next refill. Snapshots are normally under an hour old, but
 * stale-while-revalidate serves an older one after an idle spell or a failed
 * refill.
 *
 * Each cache read is awaited before the next — see
 * docs/agent-context/no_parallel_queries_in_cached_query.md. Background
 * refills of stale entries can still overlap; each runs its own statements
 * one at a time.
 */
import { cachedQuery } from '@/lib/cached-query';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CategoryDirectoryStore } from './d1-category-directory-store';
import { getDb, visibleStream, sql } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { TYPE_CATEGORIES } from './categories';

import type { CategoryDirectoryChannel, CategoryDirectoryRow } from './category-directory-types';

export type {
  CategoryKind,
  CategoryDirectoryChannel,
  CategoryDirectoryRow,
} from './category-directory-types';
export { boxArtAt } from './category-directory-types';

/** How many art-less tiles get thumbnails fetched for the mosaic. */
const MOSAIC_TILE_LIMIT = 48;
const MOSAIC_THUMBS = 4;
const LIVE_CHANNELS_PER_TILE = 3;
/** The old aggregate kept the first eight live channel ids per tile. */
const LIVE_CHANNEL_CANDIDATES = 8;
export const TOTALS_REVALIDATE_SECONDS = 3600;
export const LIVE_REVALIDATE_SECONDS = 60;

type Db = ReturnType<typeof getDb>;
type Timestamp = string | Date | null;

interface ThumbRow {
  key: string;
  thumbnail_url: string;
}

export interface CategoryTotal {
  key: string;
  label: string;
  streams: number;
  lastAt: string | null;
  boxArtUrl: string | null;
  thumbs: string[];
}

/** One cached totals snapshot, read by a single statement. */
export interface CategoryTotals {
  rows: CategoryTotal[];
}

/** One game or type tile's live streams, aggregated in SQL. */
export interface LiveCategoryTile {
  kind: 'game' | 'type';
  key: string;
  /** Games: the most common live spelling, by the database's collation. */
  label: string | null;
  live: number;
  lastAt: string | null;
  /** The newest live streams, at most eight. */
  candidates: Array<{ channel: CategoryDirectoryChannel; thumbnailUrl: string | null }>;
}

const gameKeyExpr = sql`lower(trim(stream_classification.game_canonical))`;
const typeKeyExpr = sql`CASE WHEN stream.topic_slug = 'freechat' THEN 'freechat' ELSE stream_classification.stream_type END`;
const TYPE_KEYS = TYPE_CATEGORIES.map((c) => c.value);

/** Live, or ended with an archive the public can open. */
const reachableStream = sql`(stream.status = 'live' OR (stream.status = 'ended' AND stream.has_archive = true))`;

function typeWhere(): SQL {
  return sql`(stream.topic_slug = 'freechat' OR stream_classification.stream_type IN (${sql.join(
    TYPE_KEYS.filter((k) => k !== 'freechat').map((k) => sql`${k}`),
    sql`, `,
  )}))`;
}

function gameWhere(): SQL {
  return sql`stream_classification.game_canonical IS NOT NULL AND trim(stream_classification.game_canonical) <> ''`;
}

const iso = (v: Timestamp): string | null => (v == null ? null : new Date(v).toISOString());
const later = (a: string | null, b: string | null): string | null => (a == null ? b : b == null ? a : a > b ? a : b);

async function fetchThumbs(
  db: Db,
  keyExpr: SQL,
  where: SQL,
  keys: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (keys.length === 0) return out;
  const rows = (await db.execute(sql`
    SELECT key, thumbnail_url
      FROM (
        SELECT ${keyExpr} AS key,
               stream.thumbnail_url,
               row_number() OVER (
                 PARTITION BY ${keyExpr}
                 ORDER BY coalesce(stream.actual_start_at, stream.scheduled_start_at) DESC NULLS LAST
               ) AS rn
          FROM stream
          JOIN channel ON channel.id = stream.channel_id
          JOIN stream_classification ON stream_classification.stream_id = stream.id
         WHERE ${visibleStream}
           AND ${reachableStream}
           AND stream.thumbnail_url IS NOT NULL
           AND ${where}
           AND ${keyExpr} IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
      ) t
     WHERE rn <= ${MOSAIC_THUMBS}
     ORDER BY key, rn
  `)) as unknown as ThumbRow[];
  for (const r of rows) {
    const list = out.get(r.key);
    if (list) list.push(r.thumbnail_url);
    else out.set(r.key, [r.thumbnail_url]);
  }
  return out;
}

/**
 * Box art by game key, from the worker-maintained `category_art` table.
 *
 * Read separately from the aggregate, and tolerant of the table not existing
 * yet: migrations are applied by hand on this project (see
 * docs/agent-context/drizzle_migrations_tracking_empty.md), so a web deploy
 * can land before 0052 has been run. In that window the wall renders with
 * mosaics and placeholders instead of failing the whole page; the warning
 * makes the missing migration visible in the logs.
 */
async function fetchBoxArt(db: Db): Promise<Map<string, string>> {
  try {
    const rows = (await db.execute(sql`
      SELECT game_key, box_art_url FROM category_art WHERE box_art_url IS NOT NULL
    `)) as unknown as Array<{ game_key: string; box_art_url: string }>;
    return new Map(rows.map((r) => [r.game_key, r.box_art_url]));
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === '42P01') {
      console.warn('[category-directory] category_art table missing — run migration 0052; rendering without box art');
      return new Map();
    }
    throw err;
  }
}

/**
 * All-time game totals, box art, and mosaic thumbnails for the art-less games
 * with the most streams. Spellings are counted first (a hash aggregate over
 * ~900 names), then folded for case, instead of sorting every stream by key.
 */
export async function loadGameTotals(db: Db): Promise<CategoryTotals> {
  const games = (await db.execute(sql`
    SELECT lower(spelling)                                     AS key,
           (array_agg(spelling ORDER BY n DESC, spelling))[1]  AS label,
           sum(n)::int                                         AS streams,
           max(last_at)                                        AS last_at
      FROM (
        SELECT trim(stream_classification.game_canonical)                    AS spelling,
               count(*)                                                      AS n,
               max(coalesce(stream.actual_end_at, stream.actual_start_at))   AS last_at
          FROM stream
          JOIN channel ON channel.id = stream.channel_id
          JOIN stream_classification ON stream_classification.stream_id = stream.id
         WHERE ${visibleStream}
           AND ${reachableStream}
           AND ${gameWhere()}
         GROUP BY 1
      ) spellings
     GROUP BY 1
     ORDER BY streams DESC, key
  `)) as unknown as Array<{ key: string; label: string; streams: number; last_at: Timestamp }>;

  const boxArt = await fetchBoxArt(db);
  // Tiles that will draw the mosaic: the art-less games nearest the top of
  // the wall. The long tail past that renders a typographic placeholder
  // instead of paying for a thumbnail scan. Type tiles never draw one —
  // `TileArt` returns the generated cover for `kind === 'type'` before it
  // looks at `thumbs` — so no window scan runs for them. A live art-less game
  // outside this set borrows its live thumbnails in `mergeCategoryDirectory`.
  const artlessGameKeys = games
    .filter((g) => !boxArt.has(g.key))
    .slice(0, MOSAIC_TILE_LIMIT)
    .map((g) => g.key);
  const thumbs = await fetchThumbs(db, gameKeyExpr, gameWhere(), artlessGameKeys);

  return {
    rows: games.map((g) => ({
      key: g.key,
      label: g.label,
      streams: Number(g.streams),
      lastAt: iso(g.last_at),
      boxArtUrl: boxArt.get(g.key) ?? null,
      thumbs: thumbs.get(g.key) ?? [],
    })),
  };
}

/** All-time stream-type totals. */
export async function loadTypeTotals(db: Db): Promise<CategoryTotals> {
  const types = (await db.execute(sql`
    SELECT ${typeKeyExpr}                                                AS key,
           count(*)::int                                                 AS streams,
           max(coalesce(stream.actual_end_at, stream.actual_start_at))   AS last_at
      FROM stream
      JOIN channel ON channel.id = stream.channel_id
      LEFT JOIN stream_classification ON stream_classification.stream_id = stream.id
     WHERE ${visibleStream}
       AND ${reachableStream}
       AND ${typeWhere()}
     GROUP BY 1
  `)) as unknown as Array<{ key: string; streams: number; last_at: Timestamp }>;
  return {
    rows: types.map((t) => ({
      key: t.key,
      label: t.key,
      streams: Number(t.streams),
      lastAt: iso(t.last_at),
      boxArtUrl: null,
      thumbs: [],
    })),
  };
}

/**
 * Live tiles: every visible live stream grouped by the game and type tiles it
 * counts toward, with the same predicates as the totals so both sides fold
 * keys identically. Live counts and labels (`mode()`, as the old aggregate)
 * cover every live row; only the per-tile channel candidates are capped, so
 * the result is at most eight rows per live tile.
 */
export async function loadLiveCategoryTiles(db: Db): Promise<LiveCategoryTile[]> {
  const rows = (await db.execute(sql`
    WITH live AS MATERIALIZED (
      SELECT stream.id                                                    AS id,
             stream.channel_id, channel.slug, channel.display_name, channel.avatar_url, channel.accent_color,
             stream.actual_start_at, stream.thumbnail_url,
             CASE WHEN ${gameWhere()} THEN ${gameKeyExpr} END               AS game_key,
             CASE WHEN ${gameWhere()} THEN trim(stream_classification.game_canonical) END AS game_label,
             CASE WHEN ${typeWhere()} THEN ${typeKeyExpr} END               AS type_key
        FROM stream
        JOIN channel ON channel.id = stream.channel_id
        LEFT JOIN stream_classification ON stream_classification.stream_id = stream.id
       WHERE ${visibleStream}
         AND stream.status = 'live'
    ), tiles AS (
      SELECT 'game' AS kind, game_key AS key, game_label AS spelling, live.* FROM live WHERE game_key IS NOT NULL
      UNION ALL
      SELECT 'type' AS kind, type_key AS key, NULL AS spelling, live.* FROM live WHERE type_key IS NOT NULL
    ), per_tile AS (
      SELECT kind, key,
             count(*)::int                                   AS live,
             mode() WITHIN GROUP (ORDER BY spelling)         AS label,
             max(actual_start_at)                            AS last_at
        FROM tiles
       GROUP BY kind, key
    ), ranked AS (
      SELECT kind, key, channel_id, slug, display_name, avatar_url, accent_color, thumbnail_url,
             row_number() OVER (PARTITION BY kind, key ORDER BY actual_start_at DESC NULLS LAST, id) AS rn
        FROM tiles
    )
    SELECT per_tile.kind, per_tile.key, per_tile.live, per_tile.label, per_tile.last_at,
           ranked.channel_id, ranked.slug, ranked.display_name, ranked.avatar_url, ranked.accent_color, ranked.thumbnail_url
      FROM per_tile
      JOIN ranked ON ranked.kind = per_tile.kind AND ranked.key = per_tile.key
     WHERE ranked.rn <= ${LIVE_CHANNEL_CANDIDATES}
     ORDER BY per_tile.kind, per_tile.key, ranked.rn
  `)) as unknown as Array<{
    kind: 'game' | 'type';
    key: string;
    live: number;
    label: string | null;
    last_at: Timestamp;
    channel_id: string;
    slug: string;
    display_name: string;
    avatar_url: string | null;
    accent_color: string | null;
    thumbnail_url: string | null;
  }>;
  const out: LiveCategoryTile[] = [];
  let tile: LiveCategoryTile | undefined;
  for (const r of rows) {
    if (!tile || tile.kind !== r.kind || tile.key !== r.key) {
      tile = {
        kind: r.kind,
        key: r.key,
        label: r.label,
        live: Number(r.live),
        lastAt: iso(r.last_at),
        candidates: [],
      };
      out.push(tile);
    }
    tile.candidates.push({
      channel: {
        id: r.channel_id,
        slug: r.slug,
        displayName: r.display_name,
        avatarUrl: r.avatar_url,
        accentColor: r.accent_color,
      },
      thumbnailUrl: r.thumbnail_url,
    });
  }
  return out;
}

function pickLive(tile: LiveCategoryTile): CategoryDirectoryChannel[] {
  const out: CategoryDirectoryChannel[] = [];
  const seen = new Set<string>();
  for (const { channel } of tile.candidates.slice(0, LIVE_CHANNEL_CANDIDATES)) {
    if (seen.has(channel.id)) continue;
    seen.add(channel.id);
    out.push(channel);
    if (out.length >= LIVE_CHANNELS_PER_TILE) break;
  }
  return out;
}

interface Merged {
  total: CategoryTotal;
  tile: LiveCategoryTile | undefined;
}

function mergeKind(kind: 'game' | 'type', totals: CategoryTotals, live: readonly LiveCategoryTile[]): Merged[] {
  const tiles = new Map(live.filter((t) => t.kind === kind).map((t) => [t.key, t]));
  const out: Merged[] = totals.rows.map((total) => ({ total, tile: tiles.get(total.key) }));
  // A category missing from the snapshot (its first stream is live now) is
  // counted by its live streams; every other count is the snapshot's.
  const known = new Set(totals.rows.map((r) => r.key));
  for (const [key, tile] of tiles) {
    if (known.has(key)) continue;
    out.push({
      total: { key, label: tile.label ?? key, streams: tile.live, lastAt: null, boxArtUrl: null, thumbs: [] },
      tile,
    });
  }
  return out;
}

/**
 * Overlay the live tiles on the hourly totals. With both read at the same
 * instant this equals the old single-query result; see the PostgreSQL
 * equivalence test beside this file. Read at different instants, in either
 * order, no stream is counted twice within a tile.
 */
export function mergeCategoryDirectory(
  games: CategoryTotals,
  types: CategoryTotals,
  live: readonly LiveCategoryTile[],
): CategoryDirectoryRow[] {
  const byLiveThenStreams = (a: CategoryDirectoryRow, b: CategoryDirectoryRow) =>
    b.live - a.live || b.streams - a.streams || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  const gameRows: CategoryDirectoryRow[] = mergeKind('game', games, live).map(({ total, tile }) => {
    let thumbs = total.thumbs;
    if (tile && !total.boxArtUrl && thumbs.length === 0) {
      thumbs = tile.candidates
        .map((c) => c.thumbnailUrl)
        .filter((u): u is string => u != null)
        .slice(0, MOSAIC_THUMBS);
    }
    return {
      key: `game:${total.key}`,
      value: total.label,
      label: total.label,
      kind: 'game',
      streams: total.streams,
      live: tile?.live ?? 0,
      lastAt: later(total.lastAt, tile?.lastAt ?? null),
      boxArtUrl: total.boxArtUrl,
      thumbs,
      liveChannels: tile ? pickLive(tile) : [],
    };
  });

  const typeLabel = new Map(TYPE_CATEGORIES.map((c) => [c.value, c.label]));
  const typeRows: CategoryDirectoryRow[] = [];
  for (const { total, tile } of mergeKind('type', types, live)) {
    const label = typeLabel.get(total.key);
    if (!label) continue;
    typeRows.push({
      key: `type:${total.key}`,
      value: total.key,
      label,
      kind: 'type',
      streams: total.streams,
      live: tile?.live ?? 0,
      lastAt: later(total.lastAt, tile?.lastAt ?? null),
      boxArtUrl: null,
      thumbs: [],
      liveChannels: tile ? pickLive(tile) : [],
    });
  }
  return [...gameRows.sort(byLiveThenStreams), ...typeRows.sort(byLiveThenStreams)];
}

const EMPTY_TOTALS = (): CategoryTotals => ({ rows: [] });

const gameTotalsCached = cachedQuery(
  async (): Promise<CategoryTotals> => (skipBuildTimeQuery() ? EMPTY_TOTALS() : (getNativeWebStore(createD1CategoryDirectoryStore)?.gameTotals() ?? loadGameTotals(getDb()))),
  ['category-directory-games-v2'],
  { revalidate: TOTALS_REVALIDATE_SECONDS },
);

const typeTotalsCached = cachedQuery(
  async (): Promise<CategoryTotals> => (skipBuildTimeQuery() ? EMPTY_TOTALS() : (getNativeWebStore(createD1CategoryDirectoryStore)?.typeTotals() ?? loadTypeTotals(getDb()))),
  ['category-directory-types-v2'],
  { revalidate: TOTALS_REVALIDATE_SECONDS },
);

const liveCached = cachedQuery(
  async (): Promise<LiveCategoryTile[]> => (skipBuildTimeQuery() ? [] : (getNativeWebStore(createD1CategoryDirectoryStore)?.liveTiles() ?? loadLiveCategoryTiles(getDb()))),
  ['category-directory-live-v2'],
  { revalidate: LIVE_REVALIDATE_SECONDS, tags: ['streams'] },
);

export async function listCategoryDirectory(): Promise<CategoryDirectoryRow[]> {
  // Awaited one at a time; each fill has its own 10 s query budget.
  const games = await gameTotalsCached();
  const types = await typeTotalsCached();
  const live = await liveCached();
  return mergeCategoryDirectory(games, types, live);
}
