/**
 * External collaborators currently live on any member stream, for the
 * multi-view picker's "guest of another member" rows. Fetched only while
 * the picker panel is open (the tiles themselves never poll this).
 *
 * Cost: one bounded Postgres query (≤24 rows, a few KB), host-independent
 * so all watch pages share the in-process public-read cache and the CDN
 * entry. Zero YouTube/Twitch API calls.
 */
import { NextResponse } from 'next/server';
import { getLiveGuestCandidates } from '@/lib/streams/multi-view-suggest';

export const runtime = 'nodejs';

export async function GET() {
  const items = await getLiveGuestCandidates();
  return NextResponse.json(
    { items },
    {
      headers: {
        // Same policy as /api/streams/live: guest rows change only when the
        // worker observes a go-live or end, bounded by its poll cadence.
        'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      },
    },
  );
}
