import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ChannelPlaylistReadStore} from './d1-read-store';
import { createPostgresChannelPlaylistReadStore } from './postgres-read-store';

export interface ChannelPlaylistRow {
  id: string;
  platformPlaylistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
  refreshedAt: Date;
}

export interface PlaylistItemRow {
  position: number;
  platformVideoId: string;
  title: string | null;
  thumbnailUrl: string | null;
  /** Set when the YT video matches a stream we've already ingested. */
  streamId: string | null;
}

export interface PlaylistDetail {
  id: string;
  channelId: string;
  platformPlaylistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
  refreshedAt: Date;
  items: PlaylistItemRow[];
}

export interface ChannelPlaylistReadStore {
  list(channelId: string): Promise<ChannelPlaylistRow[]>;
  detail(channelId: string, playlistId: string): Promise<PlaylistDetail | null>;
}

/** PostgreSQL stays authoritative until the complete website cutover is verified. */
export function getChannelPlaylistReadStore(): ChannelPlaylistReadStore {
  return getNativeWebStore(createD1ChannelPlaylistReadStore)??createPostgresChannelPlaylistReadStore();
}
