import type { NativeExternalLiveQueue } from '@tsukimi/db';

export interface ExternalBackfillStreamer {
  id: string;
  display_name: string | null;
  platform: string;
  platform_handle: string | null;
  platform_channel_id: string | null;
}

/**
 * Native storage for `backfill-external-streams`. Under D1 the watch-page
 * fetch runs only through the permanent external-live queue: the command
 * records demand for each approved identity and the daemon's external-live
 * drain does the provider work under its own reservations. The direct
 * legacy fetch stays PostgreSQL-only, as it already is for the classifier.
 */
export interface ExternalBackfillStore {
  externalBackfillStorage: 'd1';
  liveQueue: NativeExternalLiveQueue;
  /** Approved identities with a checkable account, oldest first. */
  streamers(ids: readonly string[]): Promise<ExternalBackfillStreamer[]>;
}

export function assertExternalBackfillStore(store: ExternalBackfillStore): void {
  if (store?.externalBackfillStorage !== 'd1' || typeof store.streamers !== 'function'
    || store.liveQueue?.externalLiveStorage !== 'd1' || typeof store.liveQueue.request !== 'function') {
    throw new Error('A complete external backfill store is required');
  }
}
