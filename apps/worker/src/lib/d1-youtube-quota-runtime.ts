import type { AnyD1Database } from 'drizzle-orm/d1';
import { resolveYouTubeDailyQuotaLimit } from '@tsukimi/platform';
import {
  createD1Db, createYouTubeAdmission as createNativeAdmission,
  addYouTubeQuotaUsage, readYouTubeQuotaBudget, withD1YouTubeCommit,
} from '@tsukimi/db/d1';
import { createQuotaAccounting, createQuotaSnapshotGetter, QUOTA_ACCOUNTING_TIMEOUT_MS } from './quota';
import type { WorkerYouTubeQuotaRuntime } from './youtube-quota-runtime';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const dailyLimit = () => resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);

/** Native counterpart for the existing worker adapter. It adds no transport,
 * credentials or environment switch; the full runtime supplies its binding.
 */
export function createD1WorkerQuotaRuntime(binding: Binding, limit = dailyLimit()): WorkerYouTubeQuotaRuntime {
  const native = createD1Db(binding);
  const accounting = createQuotaAccounting(async (day, suffix, units, signal) => {
    await withD1YouTubeCommit(QUOTA_ACCOUNTING_TIMEOUT_MS,
      () => addYouTubeQuotaUsage(native, day, suffix, units), signal);
  });
  return {
    admission: createNativeAdmission(binding, limit),
    onQuotaSpent: accounting.recordQuotaFireAndForget,
    drain: accounting.drainQuotaAccounting,
    snapshot: createQuotaSnapshotGetter(async day => {
      try { return await withD1YouTubeCommit(1000, () => readYouTubeQuotaBudget(native, day)); }
      catch { return { unitsUsed: Infinity, backgroundUnitsUsed: Infinity }; }
    }),
  };
}
