import type { ApplySnapshotArgs, ApplySnapshotResult } from '@tsukimi/db';

export interface ArchiveBackfillTarget {
  linkId: string;
  channelId: string;
  platformChannelId: string;
  slug: string;
  displayName: string;
}

/**
 * Native storage for `backfill-archives`. `applyArchive` writes one channel's
 * archive through the existing native stream-ingest command and, like the
 * source's single transaction, commits all of it or none of it. That command
 * holds at most 1,000 streams / 1 MiB, so a long archive is staged as several
 * commands in playlist order and then applied in one atomic batch; a re-run is
 * an idempotent upsert. The counts are the sums over those commands.
 * `maxArchiveVideos` is the most uploads one channel's walk may cover so that
 * its archive still fits that one atomic apply.
 */
export interface ArchiveBackfillStore {
  archiveBackfillStorage: 'd1';
  maxArchiveVideos: number;
  targets(): Promise<ArchiveBackfillTarget[]>;
  applyArchive(args: ApplySnapshotArgs): Promise<ApplySnapshotResult>;
}

export function assertArchiveBackfillStore(store: ArchiveBackfillStore): void {
  if (store?.archiveBackfillStorage !== 'd1' || typeof store.targets !== 'function' || typeof store.applyArchive !== 'function'
    || !Number.isSafeInteger(store.maxArchiveVideos) || store.maxArchiveVideos < 1) {
    throw new Error('A complete archive backfill store is required');
  }
}
