import type { AnyD1Database } from 'drizzle-orm/d1';
import { resolveYouTubeDailyQuotaLimit } from '@tsukimi/platform';
import { createD1WorkerQuotaRuntime } from './d1-youtube-quota-runtime';
import { createD1PollStore } from './d1-poll-store';
import { createD1ClassifierRuntime } from './classify/d1-runtime';
import { createD1ScheduledRepairStore } from './d1-scheduled-repair-store';
import { createD1YouTubeStatusRuntime } from './d1-youtube-status-runtime';
import { createD1YouTubeAvailabilityStore } from './d1-youtube-availability-store';
import { createYouTubeAvailabilityLane } from './youtube-availability';
import { createD1ArchiveAvailabilityStore } from './d1-youtube-archive-availability-store';
import { createArchiveAvailabilityLane } from './youtube-archive-availability';
import type { NativePollRuntime } from './poll-runtime';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** Inert: no registration, query, timer or environment switch. runPoll installs
 * this shared quota runtime before starting any of its provider producers.
 * The full serve bootstrap must reuse it for its other native producers.
 */
export function createD1PollRuntime(
  binding: Binding,
  options: { textProfile: string; dailyLimit?: number },
): NativePollRuntime {
  const limit = options.dailyLimit ?? resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);
  const quota = createD1WorkerQuotaRuntime(binding, limit);
  return {
    storage: 'd1',
    quota,
    poll: createD1PollStore(binding, quota.snapshot),
    classifier: createD1ClassifierRuntime(binding, { textProfile: options.textProfile, quota }),
    repair: createD1ScheduledRepairStore(binding, quota.snapshot),
    status: createD1YouTubeStatusRuntime(binding, limit),
    // The one members-only lane of this process: runPoll arms it, the daily job and
    // the CLI reach it as runtime.poll.availability. No I/O or timer until a run starts.
    availability: createYouTubeAvailabilityLane({ store: createD1YouTubeAvailabilityStore(binding), quotaSnapshot: quota.snapshot }),
    // The one archive-availability lane ("Unavailable" tags): armed by runPoll, run daily as runtime.poll.archiveAvailability.
    archiveAvailability: createArchiveAvailabilityLane({ store: createD1ArchiveAvailabilityStore(binding), quotaSnapshot: quota.snapshot }),
  };
}
