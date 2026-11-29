import { NextResponse, type NextRequest } from 'next/server';
import { getPlaylistContentStore } from '@/lib/playlists/content-store';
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


  const playlistRows = await getPlaylistContentStore().exportHeader(session.profile.id, playlistId);
  const playlist = playlistRows[0];
  if (!playlist) return new NextResponse('Playlist not found', { status: 404 });

  const items = playlist.playlistType === 'music'
    ? await getPlaylistContentStore().exportMusic(playlist.id)
    : await getPlaylistContentStore().exportStreams(playlist.id);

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
