import { NextResponse, type NextRequest } from 'next/server';
import {
  and,
  asc,
  channel,
  eq,
  getDb,
  performance,
  song,
  stream,
  userPlaylist,
  userPlaylistItem,
  visibleChannel,
  visibleStream,
} from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import { isUuid } from '@/lib/utils';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: NextRequest, ctx: { params: Promise<{ playlistId: string }> }) {
  const session = await getSession();
  if (!session?.profile) return new NextResponse('Not signed in', { status: 401 });
  const { playlistId } = await ctx.params;
  // The id is compared against a uuid column; a non-uuid string would throw a
  // Postgres cast error (a 500) instead of the 404 it deserves.
  if (!isUuid(playlistId)) return new NextResponse('Playlist not found', { status: 404 });
  const db = getDb();

  const playlistRows = await db
    .select({
      id: userPlaylist.id,
      playlistType: userPlaylist.playlistType,
      name: userPlaylist.name,
      description: userPlaylist.description,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, session.profile.id)))
    .limit(1);
  const playlist = playlistRows[0];
  if (!playlist) return new NextResponse('Playlist not found', { status: 404 });

  const items = playlist.playlistType === 'music'
    ? await db
        .select({
          platform: performance.platform,
          platformVideoId: performance.platformVideoId,
          canonicalTitle: song.canonicalTitle,
          titleRaw: performance.titleRaw,
          channelDisplayName: channel.displayName,
        })
        .from(userPlaylistItem)
        .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
        .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
        .leftJoin(song, eq(song.id, performance.songId))
        .where(and(
          eq(userPlaylistItem.playlistId, playlist.id),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
          visibleChannel,
        ))
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt))
    : await db
        .select({
          platform: stream.platform,
          platformVideoId: stream.platformVideoId,
          canonicalTitle: stream.title,
          titleRaw: stream.title,
          channelDisplayName: channel.displayName,
        })
        .from(userPlaylistItem)
        .innerJoin(stream, eq(stream.id, userPlaylistItem.streamId))
        .innerJoin(channel, eq(channel.id, stream.channelId))
        .where(and(
          eq(userPlaylistItem.playlistId, playlist.id),
          visibleStream,
        ))
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));

  const exported = {
    version: 1,
    source: 'tsubaki',
    exportedAt: new Date().toISOString(),
    playlist: {
      playlistType: playlist.playlistType,
      name: playlist.name,
      description: playlist.description,
      repeatMode: playlist.repeatMode,
      shuffleEnabled: playlist.shuffleEnabled,
      items: items.map((item) => ({
        kind: playlist.playlistType,
        platform: item.platform,
        platformVideoId: item.platformVideoId,
        title: item.canonicalTitle ?? item.titleRaw,
        channel: item.channelDisplayName,
      })),
    },
  };

  const filename = `${slugify(playlist.name)}.tsubaki-playlist.json`;
  return NextResponse.json(exported, {
    headers: {
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  });
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'playlist';
}
