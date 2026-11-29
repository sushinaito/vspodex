import type { PollStore } from './poll-store';
import type { NativeClassifierRuntime } from './classify/runtime-store';
import type { ScheduledRepairStore } from './scheduled-repair-store';
import type { StatusRuntimeDependencies } from './youtube-status';
import type { WorkerYouTubeQuotaRuntime } from './youtube-quota-runtime';
import type { YouTubeAvailabilityLane } from './youtube-availability';
import type { ArchiveAvailabilityLane } from './youtube-archive-availability';

/** All database lanes owned by runPoll. Serve's other producers are separate. */
export interface NativePollRuntime {
  readonly storage: 'd1';
  readonly poll: PollStore;
  readonly classifier: NativeClassifierRuntime;
  readonly repair: ScheduledRepairStore;
  readonly status: StatusRuntimeDependencies;
  readonly quota: WorkerYouTubeQuotaRuntime;
  readonly availability: YouTubeAvailabilityLane;
  readonly archiveAvailability: ArchiveAvailabilityLane;
}

/** Reject incomplete composition before an optional argument could select a
 * helper's PostgreSQL default. This is configuration validation, not activation.
 */
export function assertNativePollRuntime(runtime: NativePollRuntime): void {
  const requirements: Array<[unknown, string[]]> = [
    [runtime?.poll, ['quotaSnapshot', 'select', 'claim', 'apply', 'drain', 'openTick']],
    [runtime?.classifier, ['reserveRequest', 'probeGuards', 'writeBlock', 'writeExhaustion',
      'readExhaustion', 'deleteExpiredBlocks', 'candidates', 'loadRoster', 'loadHostHandles',
      'discover', 'write', 'linkReverseMentions', 'sweepCollabOverlapEvents', 'request', 'drainDemandWrites']],
    [runtime?.repair, ['quotaSnapshot', 'retire', 'select', 'apply', 'finish']],
    [runtime?.status, ['claim', 'fetch', 'apply', 'changed', 'wait', 'keys', 'complete']],
    [runtime?.status?.clock, ['wall', 'monotonic']],
    [runtime?.quota, ['admission', 'onQuotaSpent', 'drain', 'snapshot']],
    [runtime?.availability, ['armEventRuns', 'isEventRunDue', 'runEventIfDue', 'run', 'runDaily', 'takeChanged', 'dailyJobState']],
    [runtime?.archiveAvailability, ['armEventRuns', 'isEventRunDue', 'runEventIfDue', 'runDaily', 'takeChanged']],
  ];
  if (runtime?.storage !== 'd1' || runtime?.classifier?.classifierStorage !== 'd1'
    || requirements.some(([value, methods]) => !value || methods.some(name =>
      typeof (value as Record<string, unknown>)[name] !== 'function'))) {
    throw new Error('A complete native polling runtime is required');
  }
}
