import type { AnyD1Database } from 'drizzle-orm/d1';
import { reconcileScheduledStreams, selectStaleScheduled, prepareChannelSnapshot, applyChannelSnapshot, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { ScheduledRepairStore } from './scheduled-repair-store';
import { POLL_TRANSACTION_MS } from './poll-lease';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** Explicit native storage; shared quota admission must also be native. The
 * partial snapshot flag is mandatory so unrelated live streams stay live.
 */
export function createD1ScheduledRepairStore(binding: Binding, quotaSnapshot: ScheduledRepairStore['quotaSnapshot']): ScheduledRepairStore {
  if (typeof quotaSnapshot !== 'function') throw new Error('A native repair quota snapshot is required');
  return {
    quotaSnapshot,
    retire: signal => withD1YouTubeCommit(POLL_TRANSACTION_MS, () => reconcileScheduledStreams(binding, null, null), signal),
    select: (limit, signal) => withD1YouTubeCommit(POLL_TRANSACTION_MS, () => selectStaleScheduled(binding, limit), signal),
    async apply(channelId, streams, signal) {
      signal?.throwIfAborted();
      const command = await prepareChannelSnapshot({ channelId, platform: 'youtube', streams, skipOrphanReconciliation: true });
      await withD1YouTubeCommit(POLL_TRANSACTION_MS, () => applyChannelSnapshot(binding, command), signal);
    },
    async finish(attemptedIds, goneIds, signal) {
      const result = await withD1YouTubeCommit(POLL_TRANSACTION_MS, () => reconcileScheduledStreams(binding, attemptedIds, goneIds), signal);
      return result.upstreamGoneHidden;
    },
  };
}
