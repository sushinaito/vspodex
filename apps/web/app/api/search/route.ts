import { NextResponse, type NextRequest } from 'next/server';
import { searchStreamSuggestions } from '@/lib/search/queries';
import { isSearchBusyError } from '@/lib/search/budget-error';
import { clientIp, consume } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const revalidate = 30;

/**
 * Stream half of the header autocomplete. Channels are matched client-side
 * against /api/channels/index, so this route carries one DB query per
 * keystroke instead of two.
 *
 * Shares `searchStreamSuggestions` with the /search page rather than carrying
 * its own copy of the match logic — the dropdown and the results page were
 * previously two separate title-only queries that could disagree, and a
 * dropdown that finds nothing for a query the results page answers with
 * thousands of rows reads as "no results" to the user.
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')?.trim();
  if (!q || q.length < 1) {
    return NextResponse.json({ streams: [] });
  }
  // Zero-cost input checks, before the rate limit and any read. The header
  // sends at most what a person types; 64 code points is far above that.
  if (q.includes('\u0000') || [...q].length > 64) {
    return NextResponse.json(
      { streams: [], error: q.includes('\u0000') ? 'invalid_query' : 'query_too_long' },
      { status: 400 },
    );
  }

  // 30 lookups per 10 s per IP. The autocomplete dropdown debounces by ~200 ms,
  // so a real user types maybe 5–10 queries in a 10 s window — 30 leaves headroom
  // for paste-and-correct sequences while shutting down any per-keystroke scraper.
  const gate = consume(`search:${clientIp(request)}`, 30, 10_000);
  if (!gate.allowed) {
    return NextResponse.json(
      { streams: [], error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSeconds) } },
    );
  }

  let streamRows: Awaited<ReturnType<typeof searchStreamSuggestions>>;
  try {
    streamRows = await searchStreamSuggestions(q, 8);
  } catch (error) {
    // The D1 search budget refused this request (cloudflare/search-budget.ts).
    if (!isSearchBusyError(error)) throw error;
    return NextResponse.json(
      { streams: [], error: 'busy' },
      { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }

  return NextResponse.json({
    streams: streamRows.map((s) => ({
      id: s.id,
      platform: s.platform,
      platformVideoId: s.platformVideoId,
      title: s.title,
      status: s.status,
      thumbnailUrl: s.thumbnailUrl,
      channel: {
        slug: s.channelSlug,
        displayName: s.channelDisplayName,
        avatarUrl: s.channelAvatarUrl,
      },
    })),
  });
}
