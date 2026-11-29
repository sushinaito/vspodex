import type { ClipJobChannel, ClipJobsStore } from '../clip/jobs-store';
import type { ClipIngestStore } from '../clip/store';

/**
 * Native storage for `backfill-clips`. `ingest` is the runtime's clip store
 * with one change: a full-history walk may hand `ingestClipChannel` up to
 * `MAX_BACKFILL_VIDEOS` uploads in one call (the daily poll is capped at 50),
 * so the existing-row lookup is split into the store's 50-id reads. Every
 * write, cache and quota budget is still the runtime clip store's.
 */
export interface ClipBackfillStore {
  clipBackfillStorage: 'd1';
  jobs: ClipJobsStore;
  ingest: ClipIngestStore;
  /** Approved clip channels, oldest first (optionally one platform channel). */
  channels(onlyPlatformChannelId: string | null, limit: number): Promise<ClipJobChannel[]>;
}

export function assertClipBackfillStore(store: ClipBackfillStore): void {
  if (store?.clipBackfillStorage !== 'd1' || typeof store.channels !== 'function'
    || typeof store.ingest?.assertInput !== 'function' || typeof store.jobs?.repairOrphans !== 'function'
    || typeof store.jobs?.quotaSnapshot !== 'function') {
    throw new Error('A complete clip backfill store is required');
  }
}
