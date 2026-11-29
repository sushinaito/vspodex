import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  clearMembersOnly,
  clearMembersTrip,
  countMembersSpan,
  markMembersTrip,
  matchMembersPage,
  readAvailabilityDailyJob,
  readMembersTripState,
  selectFlaggedMembers,
  selectMembersEventCandidates,
  selectMembersLinks,
  setMembersOnly,
  withD1YouTubeCommit,
} from '@tsukimi/db/d1';
import type { YouTubeAvailabilityStore } from './youtube-availability';
import { POLL_TRANSACTION_MS } from './poll-lease';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;

/** The members-only lane's native storage. Every call is one bounded D1 request
 * (or one batch) under the poll transaction deadline; an unknown acknowledgement
 * throws and is never retried here (the writes are idempotent, so the next run
 * converges).
 */
export function createD1YouTubeAvailabilityStore(binding: Binding): YouTubeAvailabilityStore {
  const commit = <T>(run: () => Promise<T>, signal?: AbortSignal) => withD1YouTubeCommit(POLL_TRANSACTION_MS, run, signal);
  return {
    selectEventCandidates: (nowMs, signal) => commit(() => selectMembersEventCandidates(binding, nowMs), signal),
    selectLinks: signal => commit(() => selectMembersLinks(binding), signal),
    matchPage: (channelId, videoIds, signal) => commit(() => matchMembersPage(binding, channelId, videoIds), signal),
    spanCount: (channelId, sinceStamp, signal) => commit(() => countMembersSpan(binding, channelId, sinceStamp), signal),
    setMembers: (channelId, linkId, videoIds, nowMs, signal) => commit(() => setMembersOnly(binding, channelId, linkId, videoIds, nowMs), signal),
    selectFlagged: (channelId, signal) => commit(() => selectFlaggedMembers(binding, channelId), signal),
    clearMembers: (channelId, rowIds, cutoffStamp, signal) => commit(() => clearMembersOnly(binding, channelId, rowIds, cutoffStamp), signal),
    readDailyJob: signal => commit(() => readAvailabilityDailyJob(binding), signal),
    readTrips: signal => commit(() => readMembersTripState(binding), signal),
    markTrip: (linkId, marker, nowMs, signal) => commit(() => markMembersTrip(binding, linkId, marker, nowMs), signal),
    clearTrip: (linkId, observedAt, signal) => commit(() => clearMembersTrip(binding, linkId, observedAt), signal),
  };
}
