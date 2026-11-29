import type { AnyD1Database } from 'drizzle-orm/d1';
import { encodeJsonb, POSTGRES_TEXT_PROFILE, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { CategoryArtCandidate, CategoryArtStore } from './category-art-store';

type Binding = Pick<AnyD1Database, 'prepare'>;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const READ_BYTES = 131072, WRITE_BYTES = 524288, TIMEOUT_MS = 5000;
const byteLength = (value: string) => new TextEncoder().encode(value).length;

// Use the same immutable scalar map as native identity/classification. Fold
// distinct trimmed labels once, rather than each classification row. SQLite
// lower() alone and JS lowercasing disagree with PostgreSQL for Unicode.
const folded = "CASE WHEN length(CAST(label AS BLOB))=length(label) THEN lower(label) ELSE (" +
  "WITH RECURSIVE chars(i,c) AS (SELECT 1,substr(label,1,1) UNION ALL SELECT i+1,substr(label,i+1,1) FROM chars WHERE i<length(label)) " +
  "SELECT group_concat(mapped,'') FROM(SELECT coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode(c)),c) mapped FROM chars ORDER BY i)) END";
const candidatesSql = "WITH labels AS MATERIALIZED(" +
  "SELECT trim(sc.game_canonical) label,count(*) n FROM public__stream_classification sc " +
  "JOIN public__stream s ON s.id=sc.stream_id WHERE sc.game_canonical IS NOT NULL AND trim(sc.game_canonical)<>'' AND s.is_hidden=0 GROUP BY trim(sc.game_canonical))," +
  "folded AS MATERIALIZED(SELECT " + folded + " key,label,n FROM labels)," +
  "eligible AS(SELECT f.* FROM folded f LEFT JOIN public__category_art ca ON ca.game_key=f.key " +
  "WHERE ca.game_key IS NULL OR (ca.source='none' AND ca.checked_at<(strftime('%Y-%m-%dT%H:%M:%f'," + CLOCK + ",(-?)||' days')||'000Z')) OR(ca.source<>'none' AND ca.box_art_url IS NULL))," +
  "ranked AS(SELECT key,label,sum(n) OVER(PARTITION BY key) n,row_number() OVER(PARTITION BY key ORDER BY n DESC,label COLLATE BINARY) pos FROM eligible)," +
  "payload AS MATERIALIZED(SELECT json_group_array(json_object('key',key,'label',label,'n',n)) wire FROM(SELECT key,label,n FROM ranked WHERE pos=1 ORDER BY n DESC,key COLLATE BINARY LIMIT ?)) " +
  "SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=131072 THEN wire END wire FROM payload WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)";

function receipt(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') throw new Error('Unknown category-art receipt');
  const response = value as { success?: unknown; results?: unknown };
  if (response.success !== true || !Array.isArray(response.results) ||
      response.results.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('Unknown category-art receipt');
  }
  return response.results as Record<string, unknown>[];
}

/** Inert native storage. Explicit larger configured limits require the caller
 * to supply that finite budget; the default preserves the existing 400/run.
 */
export function createD1CategoryArtStore(
  binding: Binding,
  options: { textProfile: string; maxCandidates?: number },
): CategoryArtStore {
  if (!binding || typeof binding.prepare !== 'function') throw new Error('A native D1 binding is required');
  if (options.textProfile !== POSTGRES_TEXT_PROFILE.id) throw new Error('Unverified category-art text profile');
  const max = options.maxCandidates ?? 400;
  if (!Number.isSafeInteger(max) || max < 1 || max > 10000) throw new Error('Invalid category-art limit bound');
  return {
    storage: 'd1',
    async candidates(limit, missRecheckDays, signal) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > max ||
          !Number.isSafeInteger(missRecheckDays) || missRecheckDays < 1 || missRecheckDays > 365) {
        throw new Error('Category-art selection limit bound exceeded');
      }
      const raw = await withD1YouTubeCommit(TIMEOUT_MS, () =>
        binding.prepare(candidatesSql).bind(missRecheckDays, limit, options.textProfile).all(), signal);
      const rows = receipt(raw), first = rows[0];
      if (rows.length !== 1 || typeof first?.wire !== 'string' ||
          first.bytes !== byteLength(first.wire) || first.bytes > READ_BYTES) {
        throw new Error('Category-art candidate byte bound/receipt failed');
      }
      const value: unknown = JSON.parse(first.wire);
      if (!Array.isArray(value) || value.length > limit) throw new Error('Category-art candidate row bound');
      const keys = new Set<string>();
      for (const row of value as CategoryArtCandidate[]) {
        if (!row || typeof row.key !== 'string' || !row.key || typeof row.label !== 'string' || !row.label ||
            !Number.isSafeInteger(row.n) || row.n < 1 || keys.has(row.key)) throw new Error('Invalid category-art candidate receipt');
        keys.add(row.key);
      }
      return value as CategoryArtCandidate[];
    },
    async write(rows, signal) {
      signal.throwIfAborted();
      if (!Array.isArray(rows) || rows.length > max) throw new Error('Category-art write row bound');
      if (rows.length === 0) return;
      const keys = new Set<string>();
      for (const row of rows) {
        if (!row || typeof row.key !== 'string' || !row.key || keys.has(row.key) ||
            !['twitch-exact', 'twitch-search', 'none'].includes(row.source) ||
            [row.twitchGameId, row.matchedName, row.boxArtUrl].some(v => v !== null && typeof v !== 'string')) {
          throw new Error('Invalid category-art write');
        }
        keys.add(row.key);
      }
      const wire = encodeJsonb(rows);
      if (byteLength(wire) > WRITE_BYTES) throw new Error('Category-art write byte bound');
      // One JSON parameter avoids D1's 100-bind ceiling while retaining the
      // source's atomic multi-row UPSERT. No interactive transaction or retry.
      const raw = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "INSERT INTO public__category_art(game_key,twitch_game_id,matched_name,box_art_url,source,checked_at) " +
        "SELECT json_extract(value,'$.key'),json_extract(value,'$.twitchGameId'),json_extract(value,'$.matchedName'),json_extract(value,'$.boxArtUrl'),json_extract(value,'$.source')," + CLOCK +
        " FROM json_each(?) WHERE 1 ON CONFLICT(game_key) DO UPDATE SET twitch_game_id=excluded.twitch_game_id,matched_name=excluded.matched_name,box_art_url=excluded.box_art_url,source=excluded.source,checked_at=excluded.checked_at RETURNING game_key",
      ).bind(wire).all(), signal);
      const ack = receipt(raw);
      if (ack.length !== rows.length || ack.some(row => typeof row.game_key !== 'string' || !keys.delete(row.game_key)) || keys.size !== 0) {
        throw new Error('Unknown category-art write acknowledgement; do not retry');
      }
    },
  };
}
