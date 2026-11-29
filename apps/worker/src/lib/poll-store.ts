import type { Platform } from '@tsukimi/db';
import type { ChannelSnapshot } from '@tsukimi/platform';
import type { OwnedPollResult, PollPoolRow } from '@tsukimi/db/d1';
import type { QuotaSnapshot } from './quota';

export interface PollRow {
  link_id: string;
  channel_id: string;
  platform: Platform;
  platform_channel_id: string;
  last_polled_at: Date | null;
  poll_interval_seconds: number;
}
/** A YouTube poll inside the channel-metadata window carries no `channel`; its apply leaves profile fields alone. */
export type PollSnapshot = Omit<ChannelSnapshot, 'channel'> & { channel?: ChannelSnapshot['channel'] };
export type PollAttempt = { snap: PollSnapshot } | { outcome: 'quota_deferred' | 'adapter_failed'; retryEarly?: boolean };
/** One native tick prelude (R4): the WebSub drain receipt and the candidate pool. */
export interface PollTick { drained: { nudged: number; settled: number }; pool: PollPoolRow[] }

/** Explicit full-snapshot storage boundary. This alone is not a complete daemon:
 * status, classifier, maintenance and other producers need their own native stores.
 */
export interface PollStore {
  quotaSnapshot(): Promise<QuotaSnapshot>;
  select(options: { batch: number; youtubeLimit: number }, signal?: AbortSignal): Promise<Array<PollRow & { due_count: number }>>;
  claim(row: PollRow, signal?: AbortSignal): Promise<string | null>;
  apply(row: PollRow, owner: string, attempt: PollAttempt, signal?: AbortSignal): Promise<OwnedPollResult | null>;
  drain(signal?: AbortSignal): Promise<{ nudged: number; settled: number }>;
  /** The drain, the quota read and the candidate pool in one request; primes quotaSnapshot. */
  openTick(options: { batch: number }, signal?: AbortSignal): Promise<PollTick>;
}
