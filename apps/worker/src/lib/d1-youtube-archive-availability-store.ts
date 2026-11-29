import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  clearArchivesUnavailable,
  markArchivesUnavailable,
  selectArchiveSlice,
  selectArchivesEndedSince,
  selectFlaggedArchives,
  withD1YouTubeCommit,
} from '@tsukimi/db/d1';
import type { ArchiveAvailabilityStore } from './youtube-archive-availability';
import { POLL_TRANSACTION_MS } from './poll-lease';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** The archive-availability lane's native storage. Every call is one bounded D1 request (or one batch) under the
 * poll transaction deadline; an unknown acknowledgement throws and is never retried here (the writes are idempotent,
 * so the next run converges). */
export function createD1ArchiveAvailabilityStore(binding: Binding): ArchiveAvailabilityStore {
  const commit = <T>(run: () => Promise<T>, signal?: AbortSignal) => withD1YouTubeCommit(POLL_TRANSACTION_MS, run, signal);
  return {
    selectEndedSince: (fromStamp, limit, signal) => commit(() => selectArchivesEndedSince(binding, fromStamp, limit), signal),
    selectSlice: (slice, after, limit, signal) => commit(() => selectArchiveSlice(binding, slice, after, limit), signal),
    selectFlagged: (after, limit, signal) => commit(() => selectFlaggedArchives(binding, after, limit), signal),
    mark: (rowIds, stamp, signal) => commit(() => markArchivesUnavailable(binding, rowIds, stamp), signal),
    clear: (rowIds, signal) => commit(() => clearArchivesUnavailable(binding, rowIds), signal),
  };
}
