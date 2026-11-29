// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/channels/page.tsx at 6e343ca8 (lines 3, 10-27); only the
// function wrapper and its return are added. Never edit.
import { getDb, channel, channelPlatformLink, eq, desc } from '@tsukimi/db';

export async function adminChannelRowsSource() {
  const db = getDb();
  const rows = await db
    .select({
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      reviewStatus: channel.reviewStatus,
      isActive: channel.isActive,
      avatarUrl: channel.avatarUrl,
      primaryPlatform: channel.primaryPlatform,
      createdAt: channel.createdAt,
      platformChannelId: channelPlatformLink.platformChannelId,
      platformHandle: channelPlatformLink.platformHandle,
    })
    .from(channel)
    .leftJoin(channelPlatformLink, eq(channelPlatformLink.channelId, channel.id))
    .orderBy(desc(channel.createdAt))
    .limit(200);
  return rows;
}
