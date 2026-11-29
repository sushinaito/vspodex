import { NextResponse } from 'next/server';
import { listSongIndex } from '@/lib/music/catalog-queries';

export const runtime = 'nodejs';
// Same rationale as /api/channels/index and /api/categories/index:
// `force-dynamic` keeps `next build` from prerendering a route that needs
// DATABASE_URL, and the CDN header below does the actual caching.
export const dynamic = 'force-dynamic';

/**
 * The song catalogue as one cacheable document, for the search autocomplete.
 *
 * Third and smallest of the vocabulary indexes: 313 songs, ~20 KB. Shipping
 * the whole thing costs less than a filtered round-trip per keystroke would,
 * and it is the only way the browser can do the matching — folding hiragana
 * onto katakana so ひすてりっく reaches 「ヒステリックナイトガール」 is not
 * something an ILIKE can express, and `song.romanized_title` (0 of 313 rows
 * populated) offers no bridge either.
 */
export async function GET() {
  const songs = await listSongIndex();
  return NextResponse.json(
    { songs },
    {
      headers: {
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=86400',
      },
    },
  );
}
