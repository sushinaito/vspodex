/**
 * Chat-highlights refresh endpoint for the watch page's stream-monitor panel.
 * Returns the same bundle the page RSC passes to `<ChatHighlightsPanel>` —
 * highlight events, monitor time-series, and the volatile stream fields the
 * panel derives seek offsets from — as plain JSON (Dates become ISO strings).
 *
 * Exists so the panel can keep its live chart fresh WITHOUT `router.refresh()`:
 * re-rendering the whole force-dynamic /watch RSC tree every 30s was knocking
 * the embedded YouTube player back to its unstarted state (the same failure
 * that made `StreamStatusRefresh` skip /watch routes) and rolled the dice on
 * a Supavisor connect stall killing the render at maxDuration.
 *
 * Cost: one indexed stream lookup + the highlight/monitor queries the page
 * already runs. Zero platform API calls; CDN-cacheable per stream.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { getDb, stream, channel, eq, and, visibleStream } from '@tsukimi/db';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1ChatReadStore } from '@/lib/chat/d1-read-store';
import { getStreamChatHighlights, getStreamMonitorSeries } from '@/lib/chat/queries';

export const runtime = 'nodejs';

export async function GET(
  _request: NextRequest,
  ctx: { params: Promise<{ platform: string; videoId: string }> },
) {
  const { platform, videoId } = await ctx.params;
  // Only YouTube chat is ingested (mirrors the shortcut in <ChatHighlights>).
  if (platform !== 'youtube') {
    return NextResponse.json({ error: 'unsupported_platform' }, { status: 400 });
  }
  if (!videoId || videoId.length > 128) {
    return NextResponse.json({ error: 'invalid_video_id' }, { status: 400 });
  }

  const native = getNativeWebStore(createD1ChatReadStore);
  const rows = native ? await native.lookup(platform, videoId) : await getDb()
    .select({
      id: stream.id,
      status: stream.status,
      actualStartAt: stream.actualStartAt,
      actualEndAt: stream.actualEndAt,
    })
    .from(stream)
    // `visibleStream`, not a bare is_hidden check — see the snapshot route.
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(eq(stream.platform, platform), eq(stream.platformVideoId, videoId), visibleStream))
    .limit(1);

  const row = rows[0];
  if (!row) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  // Same concurrency shape as the page RSC: the two bundles run in parallel
  // on separate pooled connections; each is internally sequential.
  const [data, monitor] = await Promise.all([
    getStreamChatHighlights(row.id),
    getStreamMonitorSeries(row.id, row.actualStartAt, row.actualEndAt),
  ]);

  return NextResponse.json(
    {
      status: row.status,
      actualStartAt: row.actualStartAt?.toISOString() ?? null,
      actualEndAt: row.actualEndAt?.toISOString() ?? null,
      data,
      monitor,
    },
    {
      headers: {
        // Clients poll every 30s; one CDN copy per stream absorbs the
        // audience so per-stream DB load stays flat regardless of viewers.
        'Cache-Control': 'public, max-age=0, s-maxage=15, stale-while-revalidate=30',
      },
    },
  );
}
