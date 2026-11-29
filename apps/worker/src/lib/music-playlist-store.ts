import type { PerformanceType, SongType } from '@tsukimi/db';
import type { MusicRosterEntry } from './music-metadata';
import type { QuotaSnapshot } from './quota';

export interface MusicPlaylistCandidate {
  streamId: string;
  channelId: string;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  startAt: Date | null;
  endAt: Date | null;
}
export interface MusicPlaylistMetadata {
  candidate: MusicPlaylistCandidate;
  canonicalTitle: string;
  performanceType: PerformanceType;
  songType: SongType;
  performerIds: string[];
}
export interface MusicPlaylistResult {
  inserted: number;
  songsCreated: number;
  performerLinksCreated: number;
}
export interface MusicPlaylistStore {
  readonly storage: 'd1';
  quotaSnapshot(): Promise<QuotaSnapshot>;
  candidates(videoIds: string[], signal: AbortSignal): Promise<MusicPlaylistCandidate[]>;
  roster(signal: AbortSignal): Promise<MusicRosterEntry[]>;
  commit(metadata: MusicPlaylistMetadata[], signal: AbortSignal): Promise<MusicPlaylistResult>;
}
export function assertMusicPlaylistStore(value: MusicPlaylistStore): void {
  if (!value || value.storage !== 'd1' || ['quotaSnapshot', 'candidates', 'roster', 'commit'].some(key =>
    typeof (value as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete native music-playlist store is required');
  }
}
