import { NextResponse } from 'next/server';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CategoryDirectoryStore } from '@/lib/streams/d1-category-directory-store';
import {
  getDb,
  channel,
  stream,
  streamClassification,
  sql,
  eq,
  and,
  desc,
  isNotNull,
  visibleStream,
} from '@tsukimi/db';

export const runtime = 'nodejs';
// Same rationale as /api/channels/index: `force-dynamic` keeps `next build`
// from prerendering a route that needs DATABASE_URL, and the CDN header
// below does the actual caching.
export const dynamic = 'force-dynamic';

/**
 * The category vocabulary the search autocomplete matches against, as one
 * cacheable document — the game half of the same trick `/api/channels/index`
 * plays for channels.
 *
 * Only the free-form classifier names live here. The curated slugs and the
 * stream types (雑談 / 歌枠 / …) are a static table the client already has
 * via `suggestCategories`, so shipping them again would be dead weight.
 *
 * It's a whole-table aggregate rather than a per-query one because the
 * per-query shape is the expensive one: filtering `game_canonical ILIKE
 * '%apex%'` first flips the planner to a nested loop over `stream_pkey`
 * (~540 ms, 12.9k buffers), while grouping the whole table hash-joins in
 * ~89 ms / 6.8k buffers. Aggregating everything once an hour is
 * cheaper than filtering per keystroke, and the result — 873 games, ~30 KB
 * of JSON — is small enough to match in the browser.
 */
export async function GET() {
  const native = getNativeWebStore(createD1CategoryDirectoryStore);
  const rows = native ? await native.indexRows() : await getDb()
    .select({
      // mode() picks the most common casing rather than an arbitrary one —
      // the classifier emits both "Valorant" and "VALORANT".
      label: sql<string>`mode() WITHIN GROUP (ORDER BY ${streamClassification.gameCanonical})`,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(streamClassification)
    .innerJoin(stream, eq(stream.id, streamClassification.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(
      and(
        visibleStream,
        isNotNull(streamClassification.gameCanonical),
      ),
    )
    .groupBy(sql`lower(${streamClassification.gameCanonical})`)
    .orderBy(desc(sql`COUNT(*)`));

  const games = rows
    .map((r) => ({ label: r.label?.trim() ?? '', count: Number(r.count) }))
    .filter((g) => g.label.length > 0);

  return NextResponse.json(
    { games },
    {
      headers: {
        // Stored for an hour by cloudflare/response-cache.mjs; a new game
        // reaches the autocomplete within that hour.
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      },
    },
  );
}
