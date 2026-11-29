// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/external-streamers/page.tsx at 6e343ca8 (lines 13, 18, 29-70); only the
// function wrapper and its return are added. Never edit.
import { getDb, externalStreamer, stream, channel, eq, desc, sql } from '@tsukimi/db';

type ReviewFilter = 'pending' | 'approved' | 'rejected' | 'all';

export async function adminExternalStreamersSource(status: ReviewFilter) {
  const db = getDb();
  // Pull the latest 200 rows scoped to the filter, with the first-seen
  // stream's video id + host display name joined in so the reviewer can
  // click through to context. LEFT JOIN — first_seen_stream_id may have
  // been nulled out by ON DELETE SET NULL, and we still want the row.
  const baseQuery = db
    .select({
      id: externalStreamer.id,
      rawName: externalStreamer.rawName,
      displayName: externalStreamer.displayName,
      platform: externalStreamer.platform,
      channelUrl: externalStreamer.channelUrl,
      platformHandle: externalStreamer.platformHandle,
      platformChannelId: externalStreamer.platformChannelId,
      avatarUrl: externalStreamer.avatarUrl,
      reviewStatus: externalStreamer.reviewStatus,
      createdAt: externalStreamer.createdAt,
      firstSeenStreamId: externalStreamer.firstSeenStreamId,
      firstSeenVideoId: stream.platformVideoId,
      firstSeenPlatform: stream.platform,
      firstSeenTitle: stream.title,
      firstSeenHost: channel.displayName,
      mentionCount: sql<number>`
        (SELECT count(*)::int FROM stream_collaborator sc
         WHERE sc.external_streamer_id = ${externalStreamer.id})
      `,
    })
    .from(externalStreamer)
    .leftJoin(stream, eq(stream.id, externalStreamer.firstSeenStreamId))
    .leftJoin(channel, eq(channel.id, stream.channelId))
    .orderBy(desc(externalStreamer.createdAt))
    .limit(200);

  const rows =
    status === 'all'
      ? await baseQuery
      : await baseQuery.where(eq(externalStreamer.reviewStatus, status));

  const counts = await db
    .select({ status: externalStreamer.reviewStatus, count: sql<number>`count(*)::int` })
    .from(externalStreamer)
    .groupBy(externalStreamer.reviewStatus);
  return { rows, counts };
}
