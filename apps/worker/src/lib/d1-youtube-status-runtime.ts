import type { AnyD1Database } from 'drizzle-orm/d1';
import { resolveYouTubeDailyQuotaLimit } from '@tsukimi/platform';
import { claimYouTubeStatusFrame, applyYouTubeStatus, completeYouTubeStatusReconcile } from '@tsukimi/db/d1';
import { createWorkerYouTubeStatusRuntime, type StatusClaim, type StatusRuntimeDependencies } from './youtube-status';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** Explicit native storage for the existing frame/loop/maintenance controller.
 * Defaults, provider transport and scheduling stay shared with the PG runtime;
 * constructing this object does not query, start a loop or change control mode.
 */
export function createD1YouTubeStatusRuntime(
  binding: Binding,
  dailyLimit = resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT),
): StatusRuntimeDependencies {
  return createWorkerYouTubeStatusRuntime({
    async claim(frame, keySuffix, signal, reconcile = false) {
      // Control-only receipts intentionally have no dispatch permit. The native
      // decoder validates active permits; the frame constructs/consumes their
      // authorization only after its existing mode, ownership and work checks.
      return await claimYouTubeStatusFrame(binding, frame, keySuffix, dailyLimit, signal, reconcile) as StatusClaim;
    },
    apply: (generation, observations, signal, frame) => applyYouTubeStatus(binding, generation, observations, frame, signal),
    complete: (generation, frame, signal) => completeYouTubeStatusReconcile(binding, generation, frame, signal),
  });
}
