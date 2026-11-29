import { NextResponse } from 'next/server';
import { getDb, channel, asc, visibleChannel } from '@tsukimi/db';
import { readPublicData } from '@/lib/cache/public-read-cache';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1RosterOptionsStore} from '@/lib/channels/d1-options-store';

export const runtime = 'nodejs';
// `force-dynamic` keeps Next.js from trying to prerender this route at
// build time (DATABASE_URL is unset in the Vercel build environment, which
// would crash `next build`). The 5-minute cache lives at the CDN edge via
// the Cache-Control header below — same effective TTL, served just as fast
// for warm traffic, but the first cold request after a deploy actually
// runs the DB query instead of trying to hydrate stale build artifacts.
export const dynamic = 'force-dynamic';

export async function GET() {
  // Bounded 15s completed-DTO reuse inside warm isolates without OpenNext KV
  // writes or SWR stacking behind cloudflare/response-cache.mjs (300s edge TTL).
  const rows = await readPublicData('channels-index', ['all'], async () => {
    const native = getNativeWebStore(createD1RosterOptionsStore);
    return native ? native.indexOptions() : getDb()
      .select({
        id: channel.id,
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        primaryPlatform: channel.primaryPlatform,
        country: channel.country,
        accentColor: channel.accentColor,
        generation: channel.generation,
        legacyTeam: channel.legacyTeam,
        aliases: channel.aliases,
      })
      .from(channel)
      .where(visibleChannel)
      .orderBy(asc(channel.displayName));
  });

  return NextResponse.json(
    { channels: rows },
    {
      headers: {
        // Mirror the route's revalidate at the CDN layer too: serve from
        // edge for 5 min, then keep serving stale for 24 h while a new copy
        // is fetched in the background. Worst-case TTFB stays edge-fast.
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=86400',
      },
    },
  );
}
