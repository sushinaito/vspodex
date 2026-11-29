// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/page.tsx at 6e343ca8 (lines 2, 14-21); only the
// function wrapper and its return are added. Never edit.
import { getDb, channel, stream, count } from '@tsukimi/db';

export async function adminOverviewCountsSource() {
  const db = getDb();
  const [channelCounts, streamCounts] = await Promise.all([
    db
      .select({ status: channel.reviewStatus, count: count() })
      .from(channel)
      .groupBy(channel.reviewStatus),
    db.select({ status: stream.status, count: count() }).from(stream).groupBy(stream.status),
  ]);
  return { channelCounts, streamCounts };
}
