import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1SearchStore } from '@/lib/search/d1-store';
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, channel, stream, eq, and, desc, isNotNull, visibleStream } from '@tsukimi/db';
import { searchChannels, searchStreamSuggestions } from '@/lib/search/queries';
import { isSearchBusyError } from '@/lib/search/budget-error';
import { clientIp, consume } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
// Same caching pattern as /api/search: shared 60s cache window, with the
// stable JSON shape allowing CDN dedup across users. The command palette
// surfaces nothing auth-sensitive (no follow state, no per-user history) so
// we can lean on a public-cacheable response.
export const revalidate = 60;

interface ChannelHit {
  slug: string;
  displayName: string;
  avatarUrl: string | null;
}

interface StreamHit {
  id: string;
  platform: string;
  videoId: string;
  title: string;
  channelDisplayName: string;
}

/**
 * Backing API for the global Cmd-K palette. Two modes:
 *
 *   - empty query: returns the 5 most-recent-live streams (by actualStartAt
 *     desc) so the palette has something to show when the user just opens
 *     it cold. Channels are empty — the Pages section already gives plenty
 *     to navigate.
 *   - non-empty query: `searchChannels` + `searchStreamSuggestions`, the same
 *     helpers behind /search and the header dropdown, scoped to live and
 *     upcoming streams so the palette nudges toward something watchable now.
 *
 * Sharing those helpers is what makes a game name work here. The palette used
 * to carry its own inline query that matched `stream.title` alone, so "Apex"
 * found only streams with "Apex" typed in the title and missed every stream
 * the classifier had filed under Apex Legends; channels likewise matched on
 * name/slug with no alias arm, so a nickname resolved in the header dropdown
 * and came back empty here. Categories are matched client-side against
 * /api/categories/index, so neither costs a query on this path.
 */
export async function GET(request: NextRequest) {
  const rawQ = request.nextUrl.searchParams.get('q') ?? '';
  const q = rawQ.trim();
  const limit = 5;

  // Zero-cost input checks, before the rate limit and any read.
  if (q.includes('\u0000') || [...q].length > 64) {
    return NextResponse.json(
      { channels: [], streams: [], error: q.includes('\u0000') ? 'invalid_query' : 'query_too_long' },
      { status: 400 },
    );
  }

  // Same budget as /api/search (30 lookups / 10s / IP), which gates the
  // identical `searchStreamSuggestions` helper. This route ran ungated —
  // and per keystroke it is the more expensive of the two, since
  // `searchChannels` and the stream arm each evaluate the trigram + alias
  // channel-match clause. The `revalidate = 60` above is inert for CDN
  // purposes (the handler reads request.nextUrl.searchParams), so the gate
  // is the only thing between a scraper and three queries per keystroke.
  const gate = consume(`palette:${clientIp(request)}`, 30, 10_000);
  if (!gate.allowed) {
    return NextResponse.json(
      { channels: [], streams: [], error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(gate.retryAfterSeconds) } },
    );
  }

  try {
    return NextResponse.json(await paletteResults(q, limit));
  } catch (error) {
    // The D1 search budget refused this request (cloudflare/search-budget.ts).
    if (!isSearchBusyError(error)) throw error;
    return NextResponse.json(
      { channels: [], streams: [], error: 'busy' },
      { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds), 'Cache-Control': 'no-store' } },
    );
  }
}

async function paletteResults(q: string, limit: number): Promise<{ channels: ChannelHit[]; streams: StreamHit[] }> {
  if (q.length === 0) {
    const native = getNativeWebStore(createD1SearchStore);
    const recent = native ? await native.paletteRecent(limit) : await getDb()
      .select({
        id: stream.id,
        platform: stream.platform,
        platformVideoId: stream.platformVideoId,
        title: stream.title,
        channelDisplayName: channel.displayName,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          visibleStream,
          isNotNull(stream.actualStartAt),
        ),
      )
      .orderBy(desc(stream.actualStartAt))
      .limit(limit);

    const body: { channels: ChannelHit[]; streams: StreamHit[] } = {
      channels: [],
      streams: recent.map((s) => ({
        id: s.id,
        platform: s.platform,
        videoId: s.platformVideoId,
        title: s.title,
        channelDisplayName: s.channelDisplayName,
      })),
    };
    return body;
  }

  const [channelRows, streamRows] = await Promise.all([
    searchChannels(q, limit),
    searchStreamSuggestions(q, limit, ['live', 'scheduled']),
  ]);

  const body: { channels: ChannelHit[]; streams: StreamHit[] } = {
    channels: channelRows.map((c) => ({
      slug: c.slug,
      displayName: c.displayName,
      avatarUrl: c.avatarUrl,
    })),
    streams: streamRows.map((s) => ({
      id: s.id,
      platform: s.platform,
      videoId: s.platformVideoId,
      title: s.title,
      channelDisplayName: s.channelDisplayName,
    })),
  };
  return body;
}
