// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/streams/page.tsx at 6e343ca8 (lines 3, 10-26); only the
// function wrapper and its return are added. Never edit.
import { getDb, stream, channel, eq, desc } from '@tsukimi/db';

export async function adminStreamRowsSource() {
  const db = getDb();
  const rows = await db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      status: stream.status,
      isHidden: stream.isHidden,
      createdAt: stream.createdAt,
      channelDisplayName: channel.displayName,
      channelSlug: channel.slug,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .orderBy(desc(stream.createdAt))
    .limit(100);
  return rows;
}
