import type {
  UserPlaylistRepeatMode,
  UserPlaylistType,
  UserPlaylistVisibility,
} from '@tsukimi/db';
import type { MusicTrackRow } from '@/lib/music/queries';

export type MusicRepeatMode = 'off' | 'all' | 'one';
export type MusicPlaylistVisibility = 'private' | 'unlisted';
export type MusicPlaylistImportSource = 'manual' | 'tsubaki_share' | 'json' | 'youtube';

export interface MusicPlaylistTrack extends MusicTrackRow {
  addedAt: string;
}

export interface MusicPlaylist {
  id: string;
  name: string;
  description: string | null;
  visibility: MusicPlaylistVisibility;
  shareToken: string | null;
  publishedAt: string | null;
  importSource: MusicPlaylistImportSource;
  items: MusicPlaylistTrack[];
  repeatMode: MusicRepeatMode;
  shuffleEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Implicit queue — the surrounding tracks the user was browsing when they
 * picked one to play (e.g. /music's filtered grid, a channel shelf). Lets
 * skip / shuffle / repeat work even when there's no saved playlist active,
 * matching Spotify / Apple Music's "click a track in a list and the rest
 * becomes your queue" behavior.
 */
export interface MusicQueueContext {
  items: MusicPlaylistTrack[];
  sourceLabel: string | null;
}

export interface PlaylistStream {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  addedAt: string;
}

export type PlaylistStreamInput = Omit<PlaylistStream, 'addedAt'> & { addedAt?: string };

export interface StreamPlaylistSummary {
  id: string;
  name: string;
  isDefault: boolean;
  streamIds: string[];
}

export interface PlaylistSharingState {
  visibility: UserPlaylistVisibility;
  shareToken: string | null;
  shareUrl: string | null;
  description: string | null;
  publishedAt: string | null;
}

export interface PlaylistImportResult {
  playlistId: string;
  name: string;
  imported: number;
  skipped: number;
}

export interface YouTubePlaylistImportPreview {
  playlistId: string;
  sourceTitle: string | null;
  playlistType: UserPlaylistType;
  total: number;
  matched: number;
  skipped: number;
  items: Array<{
    platformVideoId: string;
    sourceTitle: string | null;
    matchedTitle: string;
    channelDisplayName: string;
    thumbnailUrl: string | null;
  }>;
}

export interface SharedMusicPlaylist {
  token: string;
  name: string;
  description: string | null;
  repeatMode: UserPlaylistRepeatMode;
  shuffleEnabled: boolean;
  owner: {
    username: string;
    displayName: string;
    avatarUrl: string | null;
  };
  items: MusicPlaylistTrack[];
}
