import type { Platform } from '@tsukimi/db';

export interface MusicSeedCandidate {
  streamId: string;
  channelId: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  /** Millisecond Dates, as the PostgreSQL query builder returns them. */
  startAt: Date | null;
  endAt: Date | null;
}
export interface MusicSeedPending {
  id: string;
  titleRaw: string;
  performanceType: string;
  classifierScore: number | null;
  classifierReason: string | null;
}
export interface MusicSeedPerformance {
  primaryChannelId: string;
  platform: Platform;
  platformVideoId: string;
  performanceType: string;
  titleRaw: string;
  releasedAt: Date | null;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  sourceStreamId: string;
  classifierScore: number;
  classifierReason: string;
}

/**
 * Native storage for `seed-music`. Reads keep the source's order: ended,
 * visible streams without a performance row, newest end first with
 * end-less streams ahead (PostgreSQL's DESC places NULLs first); pending
 * performances newest first. Each write is one statement in its own atomic
 * batch, so one failing row fails alone, as it does in the source.
 */
export interface MusicSeedStore {
  musicSeedStorage: 'd1';
  candidates(limit: number): Promise<MusicSeedCandidate[]>;
  insertPerformance(values: MusicSeedPerformance): Promise<boolean>;
  pending(limit: number): Promise<MusicSeedPending[]>;
  rejectPending(id: string, at: Date): Promise<void>;
  reclassifyPending(id: string, verdict: { type: string; score: number; reason: string }, at: Date): Promise<void>;
}

export function assertMusicSeedStore(store: MusicSeedStore): void {
  const methods = ['candidates', 'insertPerformance', 'pending', 'rejectPending', 'reclassifyPending'];
  if (store?.musicSeedStorage !== 'd1'
    || methods.some((key) => typeof (store as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete music seed store is required');
  }
}
