import { getQuotaSnapshot } from '../quota';

/** Existing default daily cardinalities: 200 profiles + 600 × 50 uploads. */
export const MAX_CLIP_RUN_UNITS = 4 + 600 * (1 + 1 + 50);

export class ClipQuotaDeferred extends Error {
  constructor(public readonly reason: 'quota' | 'run_budget') {
    super(`Optional clip request deferred: ${reason}`);
    this.name = 'ClipQuotaDeferred';
  }
}

interface SharedAllowance {
  day: string;
  observed: number;
  reserved: number;
}

let allowances = new WeakMap<typeof getQuotaSnapshot, SharedAllowance>();

export interface ClipQuotaBudget {
  beforeRequest(units: number): Promise<void>;
}

/**
 * Per-HTTP admission, shared across overlapping RSS/push/daily jobs. Snapshot
 * reads reuse the existing 30s cache. Reservations happen synchronously AFTER
 * the await, so two jobs cannot spend the same local allowance. We deliberately
 * do not refund successful/failed requests when the best-effort ledger catches
 * up: double-counting is conservative and preserves the stream-poll reserve.
 * Other processes and the cached ledger can still lag; this is not a global
 * transaction against Google's counter.
 */
export function createClipQuotaBudget(maxUnits = MAX_CLIP_RUN_UNITS, readSnapshot = getQuotaSnapshot): ClipQuotaBudget {
  const limit = Number.isFinite(maxUnits)
    ? Math.max(0, Math.min(MAX_CLIP_RUN_UNITS, Math.floor(maxUnits)))
    : 0;
  let used = 0;
  return {
    async beforeRequest(units) {
      if (!Number.isSafeInteger(units) || units <= 0) {
        throw new ClipQuotaDeferred('run_budget');
      }
      const quota = await readSnapshot();
      let shared = allowances.get(readSnapshot);
      if (!shared) { shared = { day: '', observed: 0, reserved: 0 }; allowances.set(readSnapshot, shared); }
      if (used + units > limit) throw new ClipQuotaDeferred('run_budget');
      // A late read from yesterday must not reset today's shared reservations.
      if (shared.day && quota.usageDate < shared.day) throw new ClipQuotaDeferred('quota');
      if (shared.day !== quota.usageDate) {
        shared = {
          day: quota.usageDate,
          observed: quota.unitsUsed,
          reserved: 0,
        };
        allowances.set(readSnapshot, shared);
      }
      shared.observed = Math.max(shared.observed, quota.unitsUsed);
      if (
        quota.mode !== 'normal' ||
        shared.observed + shared.reserved + units > Math.floor(quota.limit * 0.8)
      ) {
        throw new ClipQuotaDeferred('quota');
      }
      used += units;
      shared.reserved += units;
    },
  };
}

/** Test seam; production resets only at the Pacific quota-day rollover. */
export function resetClipQuotaAllowance(): void {
  allowances = new WeakMap();
}
