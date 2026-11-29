import { currentQueryAbortSignal } from '@tsukimi/db';
import { postgresLowerSql, withD1YouTubeCommit } from '@tsukimi/db/d1';
import { assertNativeSearchAdmitted, type NativeWebBinding } from '@/lib/db/native-web-context';
import type { CategoryTotals, LiveCategoryTile } from './category-directory';
import { TYPE_CATEGORIES } from './categories';

const encoder = new TextEncoder();
const visible = "s.is_hidden=false AND c.is_active=1 AND c.review_status='approved' AND(s.platform<>'twitch' OR s.platform_video_id NOT GLOB 'schedule:*')";
const reachable = "(s.status='live' OR(s.status='ended' AND s.has_archive=true))";
const joins = 'FROM public__stream s JOIN public__channel c ON c.id=s.channel_id LEFT JOIN public__stream_classification k ON k.stream_id=s.id';
const gameWhere = "k.game_canonical IS NOT NULL AND trim(k.game_canonical)<>''";
const typeKey = "CASE WHEN s.topic_slug='freechat' THEN 'freechat' ELSE k.stream_type END";
const typeKeys = TYPE_CATEGORIES.filter(c => c.value !== 'freechat').map(c => c.value);
const typeWhere = "(s.topic_slug='freechat' OR k.stream_type IN(SELECT value FROM json_each(?)))";
const iso = (v: string | null) => v == null ? null : new Date(v).toISOString();
interface GameRow { key: string; label: string; streams: number; last_at: string | null; spellings: string }
interface LiveRow {
  kind: 'game' | 'type'; key: string; live: number; label: string | null; last_at: string | null;
  channel_id: string; slug: string; display_name: string; avatar_url: string | null;
  accent_color: string | null; thumbnail_url: string | null;
}
/** Explicit native read store. All writes and default backend selection remain outside it. */
export function createD1CategoryDirectoryStore(binding: NativeWebBinding) {
  async function read<T>(sql: string, parameters: Array<string | number | null> = []): Promise<T[]> {
    // Every read needs the Worker's ledger admission (search-budget.ts classes
    // `category` and `index`); an exempt or denied request reads nothing.
    assertNativeSearchAdmitted(true);
    if (encoder.encode(JSON.stringify(parameters)).length > 65536) throw new Error('Native category input exceeds 64KiB');
    const receipts = await withD1YouTubeCommit(5000,
      () => binding.batch([binding.prepare(sql).bind(...parameters)]), currentQueryAbortSignal());
    const result = receipts?.[0];
    if (!Array.isArray(receipts) || receipts.length !== 1 || result?.success !== true
      || !Array.isArray(result.results) || result.results.length > 100000
      || encoder.encode(JSON.stringify(receipts)).length > 2 * 1024 * 1024
      || !Number.isSafeInteger(result.meta?.rows_read) || result.meta.rows_read < 0
      || result.meta.rows_written !== 0 || !Number.isSafeInteger(result.meta?.size_after) || result.meta.size_after < 0) {
      throw new Error('Invalid native category read receipt');
    }
    return result.results as T[];
  }
  return {
    async gameTotals(): Promise<CategoryTotals> {
      const games = await read<GameRow>(`
        WITH labels AS MATERIALIZED(
          SELECT trim(k.game_canonical) AS label,count(*) AS n,
            max(coalesce(s.actual_end_at,s.actual_start_at)) AS last_at
          ${joins} WHERE ${visible} AND ${reachable} AND ${gameWhere} GROUP BY 1
        ), spellings AS MATERIALIZED(SELECT ${postgresLowerSql('label')} AS key,label,n,last_at FROM labels),
        ranked AS(SELECT key,label,sum(n)OVER(PARTITION BY key) AS streams,
          max(last_at)OVER(PARTITION BY key) AS last_at,
          json_group_array(label)OVER(PARTITION BY key) AS spellings,
          row_number()OVER(PARTITION BY key ORDER BY n DESC,label ASC) AS position FROM spellings)
        SELECT key,label,streams,last_at,spellings FROM ranked WHERE position=1 ORDER BY streams DESC,key
      `);
      const artRows = await read<{ game_key: string; box_art_url: string }>(
        'SELECT game_key,box_art_url FROM public__category_art WHERE box_art_url IS NOT NULL');
      const art = new Map(artRows.map(r => [r.game_key, r.box_art_url]));
      const mosaic = games.filter(g => !art.has(g.key)).slice(0, 48);
      const thumbs = new Map<string, string[]>();
      if (mosaic.length) {
        // Reuse the exact spelling-to-key map already computed by the totals.
        // This avoids recursively lowercasing every archive row for the mosaic.
        const labels = mosaic.flatMap(g => (JSON.parse(g.spellings) as string[]).map(label => ({ label, key: g.key })));
        const rows = await read<{ key: string; thumbnail_url: string }>(`
          WITH mapping AS MATERIALIZED(
            SELECT json_extract(value,'$.label') AS label,json_extract(value,'$.key') AS key FROM json_each(?)
          ), ranked AS(
            SELECT m.key,s.thumbnail_url,row_number()OVER(PARTITION BY m.key
              ORDER BY coalesce(s.actual_start_at,s.scheduled_start_at) DESC NULLS LAST) AS rn
            ${joins} JOIN mapping m ON m.label=trim(k.game_canonical)
            WHERE ${visible} AND ${reachable} AND s.thumbnail_url IS NOT NULL AND ${gameWhere}
          ) SELECT key,thumbnail_url FROM ranked WHERE rn<=4 ORDER BY key,rn
        `, [JSON.stringify(labels)]);
        for (const row of rows) { const list = thumbs.get(row.key) ?? []; list.push(row.thumbnail_url); thumbs.set(row.key, list); }
      }
      return { rows: games.map(g => ({ key: g.key, label: g.label, streams: Number(g.streams),
        lastAt: iso(g.last_at), boxArtUrl: art.get(g.key) ?? null, thumbs: thumbs.get(g.key) ?? [] })) };
    },
    async typeTotals(): Promise<CategoryTotals> {
      const rows = await read<{ key: string; streams: number; last_at: string | null }>(`
        SELECT ${typeKey} AS key,count(*) AS streams,max(coalesce(s.actual_end_at,s.actual_start_at)) AS last_at
        ${joins} WHERE ${visible} AND ${reachable} AND ${typeWhere} GROUP BY 1
      `, [JSON.stringify(typeKeys)]);
      return { rows: rows.map(r => ({ key: r.key, label: r.key, streams: Number(r.streams), lastAt: iso(r.last_at), boxArtUrl: null, thumbs: [] })) };
    },
    async liveTiles(): Promise<LiveCategoryTile[]> {
      const rows = await read<LiveRow>(`
        WITH live AS MATERIALIZED(
          SELECT s.id,s.channel_id,c.slug,c.display_name,c.avatar_url,c.accent_color,s.actual_start_at,s.thumbnail_url,
            CASE WHEN ${gameWhere} THEN ${postgresLowerSql('trim(k.game_canonical)')} END AS game_key,
            CASE WHEN ${gameWhere} THEN trim(k.game_canonical) END AS game_label,
            CASE WHEN ${typeWhere} THEN ${typeKey} END AS type_key
          ${joins} WHERE ${visible} AND s.status='live'
        ), tiles AS MATERIALIZED(
          SELECT 'game' AS kind,game_key AS key,game_label AS spelling,live.* FROM live WHERE game_key IS NOT NULL
          UNION ALL SELECT 'type' AS kind,type_key AS key,NULL AS spelling,live.* FROM live WHERE type_key IS NOT NULL
        ), per_tile AS(
          SELECT t.kind,t.key,count(*) AS live,max(t.actual_start_at) AS last_at,
            (SELECT spelling FROM tiles choice WHERE choice.kind=t.kind AND choice.key=t.key AND spelling IS NOT NULL
             GROUP BY spelling ORDER BY count(*) DESC,spelling ASC LIMIT 1) AS label
          FROM tiles t GROUP BY t.kind,t.key
        ), ranked AS(
          SELECT kind,key,channel_id,slug,display_name,avatar_url,accent_color,thumbnail_url,
            row_number()OVER(PARTITION BY kind,key ORDER BY actual_start_at DESC NULLS LAST,id) AS rn FROM tiles
        ) SELECT p.kind,p.key,p.live,p.label,p.last_at,r.channel_id,r.slug,r.display_name,r.avatar_url,r.accent_color,r.thumbnail_url
          FROM per_tile p JOIN ranked r ON r.kind=p.kind AND r.key=p.key WHERE r.rn<=8 ORDER BY p.kind,p.key,r.rn
      `, [JSON.stringify(typeKeys)]);
      const tiles: LiveCategoryTile[] = [];
      let tile: LiveCategoryTile | undefined;
      for (const row of rows) {
        if (!tile || tile.kind !== row.kind || tile.key !== row.key) {
          tile = { kind: row.kind, key: row.key, live: Number(row.live), label: row.label, lastAt: iso(row.last_at), candidates: [] };
          tiles.push(tile);
        }
        tile.candidates.push({ channel: { id: row.channel_id, slug: row.slug, displayName: row.display_name,
          avatarUrl: row.avatar_url, accentColor: row.accent_color }, thumbnailUrl: row.thumbnail_url });
      }
      return tiles;
    },
    async indexRows(): Promise<Array<{ label: string; count: number }>> {
      // Autocomplete deliberately groups raw classifier values BEFORE trimming the selected label.
      // It also includes visible scheduled/unarchived rows, unlike the directory's reachable set.
      return read<{ label: string; count: number }>(`
        WITH labels AS MATERIALIZED(SELECT k.game_canonical AS label,count(*) AS n ${joins}
          WHERE ${visible} AND k.game_canonical IS NOT NULL GROUP BY k.game_canonical),
        spellings AS MATERIALIZED(SELECT ${postgresLowerSql('label')} AS key,label,n FROM labels),
        ranked AS(SELECT key,label,sum(n)OVER(PARTITION BY key) AS count,
          row_number()OVER(PARTITION BY key ORDER BY n DESC,label ASC) AS position FROM spellings)
        SELECT label,count FROM ranked WHERE position=1 ORDER BY count DESC
      `);
    },
  };
}
