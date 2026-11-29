import { youtubeAdapter, type YouTubeVideoDetail } from '@tsukimi/platform';
import { db } from '../db';
import { log } from '../log';
import { nextGoogleQuotaResetIso } from '../google-quota-day';
import type { ClipEntryInput } from './ingest';
import { ClipQuotaDeferred, type ClipQuotaBudget } from './quota';
import { createClipRssFallbackBudget, type ClipRecoveryStore } from './rss-fallback-budget';

export const CLIP_RSS_FALLBACK_CHANNELS_PER_SWEEP = 10;
const CHANNEL_COOLDOWN_MS = 5 * 60_000;
const SWEEP_CHANNEL_COOLDOWN_MS = 6 * 60 * 60_000;
const MAX_COOLDOWN_CHANNELS = 600;
const attempted = new Map<string, number>();
export function resetClipRssFallbackCooldown(): void { attempted.clear(); }

/** Called only after RSS fails. Known push IDs avoid a playlist discovery call. */
export async function fetchClipRssFallback(
  platformChannelId: string,
  options: {
    signal?: AbortSignal; videoIds?: readonly string[]; budget: ClipQuotaBudget;
    sweepSlots?: { remaining: number }; recovery?: ClipRecoveryStore
  },
): Promise<{
  entries: ClipEntryInput[];
  videoDetails?: ReadonlyMap<string, YouTubeVideoDetail>;
  budget: ClipQuotaBudget;
} | null> {
  if (options.signal?.aborted || !/^UC[\w-]{22}$/.test(platformChannelId)) return null;
  const now = Date.now();
  const videoIds = options.videoIds && [...new Set(options.videoIds)].slice(0, 50);
  if (videoIds?.length === 0) return null;
  const key = `${videoIds ? 'push' : 'sweep'}:${platformChannelId}`;
  if ((attempted.get(key) ?? 0) > now) return null;
  if (!videoIds) {
    if (!options.sweepSlots || options.sweepSlots.remaining <= 0) return null;
    options.sweepSlots.remaining -= 1;
  }
  // Stamp before awaiting so overlapping sweep/push drains cannot duplicate work.
  attempted.delete(key);
  if (attempted.size >= MAX_COOLDOWN_CHANNELS) attempted.delete(attempted.keys().next().value!);
  attempted.set(key, now + (videoIds ? CHANNEL_COOLDOWN_MS : SWEEP_CHANNEL_COOLDOWN_MS));
  // A committed reservation is spent even if shared admission then denies it.
  let reserved = false;
  const budget = createClipRssFallbackBudget(options.recovery ?? db(), videoIds ? 'push' : 'sweep', options.budget,
    () => { reserved = true; });
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  // Cancellation belongs to this recovery request only; ingestion reuses the
  // returned budget later without it.
  const beforeRequest = (units: number) => budget.beforeRequest(units, signal);
  try {
    if (videoIds) {
      const fetched = await youtubeAdapter.fetchVideosByIds(videoIds, {
        signal, beforeRequest,
      });
      // Never attach an API response for another channel to this clipper.
      const videoDetails = new Map([...fetched].filter(([, d]) => d.channelId === platformChannelId));
      log.info('clip-rss: recovered push via API', { platformChannelId, entries: videoDetails.size });
      return { entries: [...videoDetails.values()], videoDetails, budget };
    }
    const entries = await youtubeAdapter.fetchUploads(`UU${platformChannelId.slice(2)}`, {
      maxVideos: 15, signal, beforeRequest,
    });
    log.info('clip-rss: recovered sweep via API', { platformChannelId, entries: entries.length });
    return { entries, budget };
  } catch (err) {
    if (!reserved && (err instanceof ClipQuotaDeferred || signal.aborted)) {
      // Admission denial, or cancellation while queued for admission, is not an
      // upstream attempt. Keep the sweep slot spent (at most ten eligibility
      // checks/pass), but retry eligibility after the budget's normal backoff or
      // Pacific reset, not six hours later. Never refund a persistent
      // reservation or shorten cooldown after one commits.
      const deferredAt = Date.now();
      const retryAt = Math.min(deferredAt + CHANNEL_COOLDOWN_MS,
        Date.parse(nextGoogleQuotaResetIso(deferredAt)));
      attempted.set(key, retryAt);
      log.info('clip-rss: API fallback deferred before request', {
        platformChannelId, source: videoIds ? 'push' : 'sweep',
        reason: err instanceof ClipQuotaDeferred ? err.reason : 'cancelled',
        retryAt: new Date(retryAt).toISOString(),
      });
    } else if (!(err instanceof ClipQuotaDeferred)) log.warn('clip-rss: API fallback failed', {
      platformChannelId, error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
