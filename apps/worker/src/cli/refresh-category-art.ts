/**
 * Refresh category box art from Twitch's category catalog.
 *
 * The /category directory draws a portrait wall (Twitch-style 3:4 art) for
 * every game the classifier has named. YouTube has no notion of category art,
 * so the art comes from Twitch, which serves box art for its whole catalog to
 * any Helix client — the same app credentials the poll loop already uses.
 *
 * Per run: pick the game names with no `category_art` row (plus misses older
 * than 30 days, in case Twitch has since added the game), look them up in
 * batches of 100 by exact name, then run one `/search/categories` per miss and
 * accept a hit only when the folded names agree (see lib/category-art-match).
 * Every name gets a row — a miss is stored as `source = 'none'` — so a name
 * Twitch does not know is not re-queried nightly.
 *
 * Costs nothing against the YouTube quota. Helix's app-token bucket is 800
 * points/min; a full first run over ~900 names is ~10 exact calls plus at
 * most ~900 searches, spaced 100 ms apart, so it stays well under that and
 * finishes in under two minutes.
 *
 * Tunables (env):
 *   CATEGORY_ART_MAX_PER_RUN — names looked up per run (default 400)
 */
import { sql } from '@tsukimi/db';
import { twitchAdapter, PlatformError } from '@tsukimi/platform';
import { db } from '../lib/db';
import type { CategoryArtCandidate as Candidate, CategoryArtRow as ArtRow, CategoryArtStore } from '../lib/category-art-store';
import { log, sleep } from '../lib/log';
import {
  foldGameName,
  normalizeBoxArtTemplate,
  pickCategoryMatch,
} from '../lib/category-art-match';

const MISS_RECHECK_DAYS = 30;
const SEARCH_SPACING_MS = 100;

function maxPerRun(): number {
  const raw = parseInt(process.env.CATEGORY_ART_MAX_PER_RUN ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 400;
}

export async function runRefreshCategoryArt({ signal, store }: { signal: AbortSignal; store?: CategoryArtStore }) {
  if (signal.aborted) return;
  if (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) {
    log.warn('refresh-category-art: TWITCH_CLIENT_ID/SECRET unset, skipping');
    return;
  }
  if (store !== undefined && (!store || store.storage !== 'd1' || typeof store.candidates !== 'function' || typeof store.write !== 'function')) {
    throw new Error('A complete native category-art store is required');
  }
  const dbi = store ? undefined : db();
  const limit = maxPerRun();

  const candidates = store ? await store.candidates(limit, MISS_RECHECK_DAYS, signal) : (await dbi!.execute(sql`
    SELECT lower(trim(sc.game_canonical))                                   AS key,
           mode() WITHIN GROUP (ORDER BY trim(sc.game_canonical))           AS label,
           count(*)::int                                                    AS n
      FROM stream_classification sc
      JOIN stream s ON s.id = sc.stream_id
      LEFT JOIN category_art ca ON ca.game_key = lower(trim(sc.game_canonical))
     WHERE sc.game_canonical IS NOT NULL
       AND trim(sc.game_canonical) <> ''
       AND s.is_hidden = false
       AND (ca.game_key IS NULL
            OR (ca.source = 'none'
                AND ca.checked_at < now() - make_interval(days => ${MISS_RECHECK_DAYS}))
            -- matched but art-less (a search hit whose URL failed to normalize): retry
            OR (ca.source <> 'none' AND ca.box_art_url IS NULL))
     GROUP BY 1
     ORDER BY n DESC
     LIMIT ${limit}
  `)) as unknown as Candidate[];

  if (candidates.length === 0) {
    log.info('refresh-category-art: nothing to look up');
    return;
  }
  log.info('refresh-category-art: looking up', { names: candidates.length });

  // Pass 1 — exact names, 100 per call.
  const byFold = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const f = foldGameName(c.label);
    const list = byFold.get(f);
    if (list) list.push(c);
    else byFold.set(f, [c]);
  }
  const resolved = new Map<string, ArtRow>();
  const exact = await twitchAdapter.getGamesByName(
    candidates.map((c) => c.label),
    signal,
  );
  for (const g of exact) {
    for (const c of byFold.get(foldGameName(g.name)) ?? []) {
      if (resolved.has(c.key)) continue;
      resolved.set(c.key, {
        key: c.key,
        twitchGameId: g.id,
        matchedName: g.name,
        boxArtUrl: normalizeBoxArtTemplate(g.box_art_url),
        source: 'twitch-exact',
      });
    }
  }
  if (signal.aborted) return;

  // Pass 2 — search the misses, one call each, accepting exact folds only.
  let searched = 0;
  let searchHits = 0;
  for (const c of candidates) {
    if (signal.aborted) return;
    if (resolved.has(c.key)) continue;
    searched += 1;
    try {
      const hits = await twitchAdapter.searchCategories(c.label, signal);
      const hit = pickCategoryMatch(c.label, hits);
      if (hit) {
        searchHits += 1;
        resolved.set(c.key, {
          key: c.key,
          twitchGameId: hit.id,
          matchedName: hit.name,
          boxArtUrl: normalizeBoxArtTemplate(hit.box_art_url),
          source: 'twitch-search',
        });
      } else {
        resolved.set(c.key, {
          key: c.key,
          twitchGameId: null,
          matchedName: null,
          boxArtUrl: null,
          source: 'none',
        });
      }
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'rate_limited') {
        // Leave the rest for tomorrow rather than hammering a throttled bucket;
        // rows already resolved this run are still written below.
        log.warn('refresh-category-art: rate limited, stopping early', { searched });
        break;
      }
      throw err;
    }
    await sleep(SEARCH_SPACING_MS, signal);
  }
  if (signal.aborted) return;

  const rows = [...resolved.values()];
  if (rows.length > 0 && store) {
    await store.write(rows, signal);
  } else if (rows.length > 0) {
    // One statement: a VALUES list so a run of 400 names is one round trip.
    const values = rows.map(
      (r) =>
        sql`(${r.key}, ${r.twitchGameId}, ${r.matchedName}, ${r.boxArtUrl}, ${r.source}, now())`,
    );
    await dbi!.execute(sql`
      INSERT INTO category_art (game_key, twitch_game_id, matched_name, box_art_url, source, checked_at)
      VALUES ${sql.join(values, sql`, `)}
      ON CONFLICT (game_key) DO UPDATE SET
        twitch_game_id = EXCLUDED.twitch_game_id,
        matched_name   = EXCLUDED.matched_name,
        box_art_url    = EXCLUDED.box_art_url,
        source         = EXCLUDED.source,
        checked_at     = EXCLUDED.checked_at
    `);
  }

  log.info('refresh-category-art: done', {
    names: candidates.length,
    exact: rows.filter((r) => r.source === 'twitch-exact').length,
    searched,
    searchHits,
    misses: rows.filter((r) => r.source === 'none').length,
    withArt: rows.filter((r) => r.boxArtUrl).length,
  });
}
