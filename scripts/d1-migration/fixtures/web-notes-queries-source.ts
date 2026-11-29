import { getDb, streamNote, stream, channel, eq, and, desc } from '@tsukimi/db';

interface StreamNoteRow {
  id: string;
  body: string;
  positionSeconds: number | null;
  createdAt: Date;
}

export async function listStreamNotesForUser(
  userProfileId: string,
  streamId: string,
): Promise<StreamNoteRow[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: streamNote.id,
      body: streamNote.body,
      positionSeconds: streamNote.positionSeconds,
      createdAt: streamNote.createdAt,
    })
    .from(streamNote)
    .where(and(eq(streamNote.userId, userProfileId), eq(streamNote.streamId, streamId)))
    .orderBy(desc(streamNote.createdAt));
  return rows;
}

export interface MyNoteRow extends StreamNoteRow {
  stream: {
    id: string;
    title: string;
    thumbnailUrl: string | null;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    status: 'scheduled' | 'live' | 'ended';
  };
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

/**
 * Notes the signed-in user has authored across every stream. Sorted by most
 * recent first so the latest activity sits at the top. Grouping by stream is
 * done in the UI — the query stays flat so pagination (LIMIT/OFFSET) lands
 * cleanly if we add it later.
 */
export async function listMyNotes(userProfileId: string, limit = 200): Promise<MyNoteRow[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: streamNote.id,
      body: streamNote.body,
      positionSeconds: streamNote.positionSeconds,
      createdAt: streamNote.createdAt,
      streamId: stream.id,
      streamTitle: stream.title,
      streamThumbnailUrl: stream.thumbnailUrl,
      streamPlatform: stream.platform,
      streamPlatformVideoId: stream.platformVideoId,
      streamStatus: stream.status,
      channelId: channel.id,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
    })
    .from(streamNote)
    .innerJoin(stream, eq(stream.id, streamNote.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(eq(streamNote.userId, userProfileId))
    .orderBy(desc(streamNote.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    body: r.body,
    positionSeconds: r.positionSeconds,
    createdAt: r.createdAt,
    stream: {
      id: r.streamId,
      title: r.streamTitle,
      thumbnailUrl: r.streamThumbnailUrl,
      platform: r.streamPlatform,
      platformVideoId: r.streamPlatformVideoId,
      status: r.streamStatus,
    },
    channel: {
      id: r.channelId,
      slug: r.channelSlug,
      displayName: r.channelDisplayName,
      avatarUrl: r.channelAvatarUrl,
    },
  }));
}
