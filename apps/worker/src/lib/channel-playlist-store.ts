import type { QuotaSnapshot } from './quota';

export interface PlaylistTarget {
  channelId: string;
  platformChannelId: string;
  slug: string;
  displayName: string;
}
export interface PlaylistMetadata {
  playlistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
}
export interface PlaylistItem {
  playlistId: string;
  position: number;
  platformVideoId: string;
  title?: string | null;
  thumbnailUrl?: string | null;
  streamId?: string | null;
}
export interface ChannelPlaylistStore {
  readonly storage: 'd1';
  quotaSnapshot(): Promise<QuotaSnapshot>;
  targets(slug: string | null, signal: AbortSignal): Promise<PlaylistTarget[]>;
  metadata(channelId: string, playlist: PlaylistMetadata, signal: AbortSignal): Promise<void>;
  hideMissing(channelId: string, listedIds: string[], signal: AbortSignal): Promise<number>;
  hide(platformPlaylistId: string, signal: AbortSignal): Promise<void>;
  findId(platformPlaylistId: string, signal: AbortSignal): Promise<string | null>;
  streams(videoIds: string[], signal: AbortSignal): Promise<{ id: string; vid: string }[]>;
  reconcile(playlistId: string, items: PlaylistItem[], signal: AbortSignal, deadlineMs?: number): Promise<{ changed: number; removed: number }>;
}
export function assertChannelPlaylistStore(value: ChannelPlaylistStore): void {
  if (!value || value.storage !== 'd1' || ['quotaSnapshot','targets','metadata','hideMissing','hide','findId','streams','reconcile'].some(key =>
    typeof (value as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete native channel-playlist store is required');
  }
}
