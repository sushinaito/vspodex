import { NextResponse } from 'next/server';
import { getSubtitleQueue } from '@/lib/subtitles/catalog';
import { withOptionalDataDeadline } from '@/lib/optional-data-deadline';

export const dynamic = 'force-dynamic';
export const maxDuration = 10;
export async function GET() {
  try {
    const snapshot = await withOptionalDataDeadline('subtitle-queue', null, getSubtitleQueue);
    if (!snapshot) throw new Error('queue_unavailable');
    // Solo streams waiting for plan capacity change only when one starts, so a
    // queue of nothing else keeps the idle cadence (as the client does).
    const busy = snapshot.items.some((item) => item.stage !== 'waiting');
    return NextResponse.json(snapshot, { headers: {
      // Expiry must wait for a fresh read, as on the watch status endpoint.
      'Cache-Control': `public, max-age=0, s-maxage=${busy ? 60 : 300}`,
    } });
  } catch {
    // A failed read is not an empty queue; let clients retain their snapshot.
    return NextResponse.json({ error: 'queue_unavailable' }, { status: 503,
      headers: { 'Cache-Control': 'no-store' } });
  }
}
