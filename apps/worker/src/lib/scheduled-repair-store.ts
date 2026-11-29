import type { PlatformStream } from '@tsukimi/platform';
import type { QuotaSnapshot } from './quota';

export interface StaleRow extends Record<string, unknown> {
  id: string;
  channel_id: string;
  platform_video_id: string;
}
/** Storage only: the existing repair caller retains provider dispatch and
 * grouping. Construction does not activate a daemon or change its cadence.
 */
export interface ScheduledRepairStore {
  quotaSnapshot(): Promise<QuotaSnapshot>;
  retire(signal?: AbortSignal): Promise<{ twitchSegmentsHidden: number; youtubeNoshowsHidden: number }>;
  select(limit: number, signal?: AbortSignal): Promise<StaleRow[]>;
  apply(channelId: string, streams: PlatformStream[], signal?: AbortSignal): Promise<void>;
  finish(attemptedIds: string[], goneIds: string[], signal?: AbortSignal): Promise<number>;
}
