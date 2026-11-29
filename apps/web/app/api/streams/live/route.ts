/**
 * Returns up to 24 currently-live streams with the channel platform handle
 * each (needed by the watch page's multi-view feature to embed Twitch chat /
 * use the `?channel=` player param). Returns the same shape the multi-view
 * grid consumes — no full StreamCardRow fields, just what's needed to mount
 * a player tile.
 *
 * Cost: one Postgres query with a left join to channel_platform_link. Zero
 * YouTube/Twitch API calls. Cached for 30s on the CDN since the underlying
 * data only updates when the worker poll loop runs.
 */
import { NextResponse } from 'next/server';
import { readPublicData } from '@/lib/cache/public-read-cache';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CoreStreamReadStore } from '@/lib/streams/d1-core-read-store';
import {
  getDb,
  stream,
  channel,
  channelPlatformLink,
  eq,
  and,
  desc,
  asc,
  visibleStream,
} from '@tsukimi/db';

export const runtime = 'nodejs';

interface LiveStreamSlot {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
  };
}

export async function GET() {
  const limit = 24;

  // Bounded 15s completed-DTO reuse inside warm isolates without OpenNext KV
  // writes or SWR stacking behind cloudflare/response-cache.mjs (30s edge TTL).
  const items = await readPublicData('live-slots', ['all'], async () => {
    const native = getNativeWebStore(createD1CoreStreamReadStore);
    const rows = native ? await native.liveSlots() : await getDb()
      .select({
        id: stream.id,
        platform: stream.platform,
        platformVideoId: stream.platformVideoId,
        title: stream.title,
        thumbnailUrl: stream.thumbnailUrl,
        concurrentViewers: stream.concurrentViewers,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelPlatformHandle: channelPlatformLink.platformHandle,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(
        channelPlatformLink,
        and(
          eq(channelPlatformLink.channelId, channel.id),
          eq(channelPlatformLink.platform, stream.platform),
        ),
      )
      .where(
        and(
          eq(stream.status, 'live'),
          visibleStream,
        ),
      )
      .orderBy(desc(stream.concurrentViewers), asc(stream.actualStartAt))
      .limit(limit);

    return rows.map((r): LiveStreamSlot => ({
      id: r.id,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      title: r.title,
      thumbnailUrl: r.thumbnailUrl,
      concurrentViewers: r.concurrentViewers,
      channel: {
        id: r.channelId,
        slug: r.channelSlug,
        displayName: r.channelDisplayName,
        avatarUrl: r.channelAvatarUrl,
        platformHandle: r.channelPlatformHandle ?? null,
      },
    }));
  });

  return NextResponse.json(
    { items },
    {
      headers: {
        // Same caching pattern as snapshot route. The list updates only when
        // streams transition to/from live, which is bounded by worker poll
        // cadence (≥60s). 30s of CDN caching collapses N viewers' multi-view
        // panels into a single DB query per worker tick.
        'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      },
    },
  );
}
