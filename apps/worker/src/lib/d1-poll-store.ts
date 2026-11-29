import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  selectPollCandidates, drainStreamWebsubEvents, claimPoll, prepareOwnedPoll, applyOwnedPoll,
  withD1YouTubeCommit, openPollTick,
} from '@tsukimi/db/d1';
import { youtubeQuotaDay } from '@tsukimi/platform';
import type { PollStore } from './poll-store';
import type { QuotaSnapshotGetter } from './quota';
import { POLL_TRANSACTION_MS } from './poll-lease';
import { log } from './log';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** One native claim before HTTP; one atomic apply after it. No transaction is
 * held across HTTP, and an uncertain apply is never replaced by a failure write.
 * The shared quota runtime is required explicitly so no PostgreSQL read leaks in.
 */
export function createD1PollStore(binding: Binding, quotaSnapshot: PollStore['quotaSnapshot'] | QuotaSnapshotGetter): PollStore {
  if (typeof quotaSnapshot !== 'function') throw new Error('A native poll quota snapshot is required');
  return {
    quotaSnapshot,
    select: (options, signal) => withD1YouTubeCommit(POLL_TRANSACTION_MS, () => selectPollCandidates(binding, options), signal),
    drain: signal => withD1YouTubeCommit(POLL_TRANSACTION_MS, () => drainStreamWebsubEvents(binding), signal),
    async openTick({ batch }, signal) {
      // The send time bounds the sample's age and the mark orders it against
      // reads; only an acknowledged tick primes.
      const primer = 'prime' in quotaSnapshot ? quotaSnapshot : null;
      const usageDate = youtubeQuotaDay(), sentAt = Date.now(), mark = primer?.mark();
      const tick = await withD1YouTubeCommit(POLL_TRANSACTION_MS, () => openPollTick(binding, { batch, usageDate }), signal);
      if (primer && mark !== undefined) primer.prime({ ...tick.quota, usageDate }, sentAt, mark);
      return { drained: tick.drained, pool: tick.pool };
    },
    async claim(row, signal) {
      return (await withD1YouTubeCommit(POLL_TRANSACTION_MS, () => claimPoll(binding, row), signal))?.owner ?? null;
    },
    async apply(row, owner, attempt, signal) {
      signal?.throwIfAborted();
      let command;
      try {
        command = await prepareOwnedPoll(row, owner, 'snap' in attempt ? { snapshot: {
          channelId: row.channel_id, platform: row.platform, channelMeta: attempt.snap.channel, streams: attempt.snap.streams,
        } } : attempt);
      } catch (error) {
        // Preparation is local and has sent no SQL. A poisoned provider value
        // can safely settle attempted cadence without inventing success.
        signal?.throwIfAborted();
        if (!('snap' in attempt)) throw error;
        log.error('poll: native snapshot preparation failed', error, { platform: row.platform, id: row.platform_channel_id });
        command = await prepareOwnedPoll(row, owner, { outcome: 'write_failed' });
      }
      // Do not catch/retry after dispatch. Its original receipt may be committed
      // even when the response or wait is lost; a later normal claim sees cadence.
      return withD1YouTubeCommit(POLL_TRANSACTION_MS, () => applyOwnedPoll(binding, command), signal);
    },
  };
}
