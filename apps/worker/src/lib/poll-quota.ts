import { youtubeQuotaDay } from '@tsukimi/platform';
import type { ThrottleMode } from './quota';

interface QuotaInput {
  mode: ThrottleMode;
  unitsUsed: number;
  backgroundUnitsUsed?: number;
  limit: number;
  usageDate: string;
}

const SNAPSHOT_UNITS = 3;
const ADJACENT_DAY_MS = 120_000;
const USAGE_CACHE_MS = 30_000;

/** Keep aligned with admit_youtube_request in migration 0103. The protected
 * 6,020 status and 300 comment units are unavailable to other background jobs.
 */
export function backgroundQuotaLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 60_000) return 0;
  return Math.max(0, Math.min(50_980, Math.min(57_000, Math.floor(limit * 0.95)) - 6_020) - 300);
}

let boundary: { day: string; at: number } | undefined;
function nextPacificMidnight(now: Date, day: string): number {
  if (boundary?.day === day) return boundary.at;
  // Find the actual next day, including 23/25-hour DST days. Cache the one
  // boundary so this costs no repeated timezone search on ordinary ticks.
  let low = now.getTime(), high = low + 26 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (youtubeQuotaDay(new Date(middle)) === day) low = middle;
    else high = middle;
  }
  boundary = { day, at: high };
  return high;
}

interface PollCapacity { batch: number; tickMs: number; now?: Date }

/** Pace against the real background allowance throughout the day, instead of
 * granting unlimited late-day relief against the larger combined ceiling.
 * Admission remains the atomic authority; this avoids reaching its hard stop.
 */
export function decidePollQuota(quota: QuotaInput, { batch, tickMs, now = new Date() }: PollCapacity) {
  const backgroundLimit = backgroundQuotaLimit(quota.limit);
  const used = quota.backgroundUnitsUsed ?? quota.unitsUsed;
  const stopped = { mode: 'stop' as const, backgroundLimit, remainingUnits: 0, rolloverReserveUnits: 0, pollsPerTick: 0 };
  if (!Number.isFinite(now.getTime()) || !backgroundLimit ||
      !Number.isSafeInteger(quota.unitsUsed) || quota.unitsUsed < 0 ||
      !Number.isSafeInteger(used) || used < 0 || used > quota.unitsUsed ||
      !Number.isSafeInteger(batch) || batch <= 0 ||
      !Number.isSafeInteger(tickMs) || tickMs <= 0 ||
      quota.usageDate !== youtubeQuotaDay(now) || quota.unitsUsed >= Math.min(57_000, Math.floor(quota.limit * 0.95))) return stopped;

  // Both adjacent days are charged for two minutes around reset. Keep enough
  // old-day headroom for a new-day maximum-rate burst, cache lag and one tick
  // already in flight. Unused headroom expires naturally, never as a refund.
  const rolloverReserveUnits = SNAPSHOT_UNITS * batch * (Math.ceil((ADJACENT_DAY_MS + USAGE_CACHE_MS) / tickMs) + 1);
  const remainingUnits = Math.max(0, backgroundLimit - used - rolloverReserveUnits);
  const horizonMs = nextPacificMidnight(now, quota.usageDate) - now.getTime() + ADJACENT_DAY_MS;
  const pollsPerTick = Math.min(batch, remainingUnits * tickMs / (SNAPSHOT_UNITS * horizonMs));
  return { mode: remainingUnits > 0 ? 'normal' as const : 'stop' as const,
    backgroundLimit, remainingUnits, rolloverReserveUnits, pollsPerTick };
}

/** Fractional slots allow a smooth affordable cadence even below one poll per
 * tick. Credit never catches up after a pause, restart, or unused selection.
 */
export function createPollQuotaPacer() {
  let credits = 0, lastAt: number | undefined, day: string | undefined;
  return {
    take(quota: QuotaInput, capacity: PollCapacity): number {
      const now = capacity.now ?? new Date(), at = now.getTime();
      if (!Number.isFinite(at)) { credits = 0; return 0; }
      const decision = decidePollQuota(quota, { ...capacity, now });
      // Rejected samples must not move the accepted clock/day into the future.
      if (decision.mode === 'stop') { credits = 0; return 0; }
      if (lastAt !== undefined && at <= lastAt) {
        // Drop this rollback tick, then measure from the corrected timeline.
        // Retaining a future anchor would suppress every tick until it caught up.
        if (at < lastAt) { credits = 0; lastAt = at; }
        return 0;
      }
      const elapsed = lastAt === undefined ? capacity.tickMs : Math.min(capacity.tickMs, at - lastAt);
      lastAt = at;
      if (day !== quota.usageDate) { credits = 0; day = quota.usageDate; }
      credits += decision.pollsPerTick * elapsed / capacity.tickMs;
      const slots = Math.min(capacity.batch, Math.floor(credits), Math.floor(decision.remainingUnits / SNAPSHOT_UNITS));
      // All granted slots are spent here, even if selection uses fewer of them.
      credits -= Math.floor(credits);
      return slots;
    },
  };
}
