/**
 * Newest published release date, for the sidebar's "new updates" dot.
 *
 * Cost: browsers ask at most once per six hours (see sidebar-updates.tsx);
 * the CDN answers repeats for five minutes, and a miss reads the same cached
 * entry /updates uses. No per-request Postgres work.
 */
import { NextResponse } from 'next/server';
import { getPublishedReleaseNotes } from '@/lib/release-notes/read';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const notes = await getPublishedReleaseNotes();
  return NextResponse.json(
    { latest: notes[0]?.id ?? null },
    { headers: { 'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=600' } },
  );
}
