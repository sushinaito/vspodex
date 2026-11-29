/**
 * Confirmed daily provider exhaustion, cached in process and persisted through
 * classify/guards.ts. Only an explicit daily quota violation may create a mark.
 * Google resets at Pacific midnight; expiry is checked against resetAt so UTC
 * rollover neither reopens an exhausted model early nor extends a stale mark.
 */
import { googleQuotaDayKey, nextGoogleQuotaResetIso } from './google-quota-day';

/** UTC calendar-day key, e.g. "2026-05-29". */
export function utcDayKey(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Next 00:00 UTC after `now`, as an ISO string (for logging). */
export function nextUtcMidnightIso(now: number = Date.now()): string {
  const d = new Date(now);
  d.setUTCHours(24, 0, 0, 0);
  return d.toISOString();
}

interface ExhaustionEntry {
  /** Pacific quota day this model was marked exhausted. */
  day: string;
  /** ISO timestamp of the next Pacific midnight when the bucket refills. */
  resetAt: string;
}

/** One (model, Pacific quota day) exhaustion fact for the persister. */
export interface ExhaustionRecord {
  model: string;
  /** Pacific calendar-day key, e.g. "2026-07-25". */
  day: string;
  /** ISO timestamp of the next Pacific midnight when the bucket refills. */
  resetAt: string;
}

/**
 * Sink invoked (fire-and-forget) the first time a model is marked exhausted
 * on a given Pacific day. Installed by the classify tick, which owns the db
 * handle; see the module docstring for why this is a callback rather than a
 * direct import.
 */
type ExhaustionPersister = (record: ExhaustionRecord) => void;

class ModelExhaustionRegistry {
  private readonly entries: Map<string, ExhaustionEntry>;
  private persister: ExhaustionPersister | null;

  constructor() {
    this.entries = new Map();
    this.persister = null;
  }

  /** Install (or with `null`, remove) the durable-write sink. */
  setPersister(fn: ExhaustionPersister | null): void {
    this.persister = fn;
  }

  /**
   * Mark confirmed daily exhaustion through the next Pacific quota reset.
   */
  markExhausted(model: string, now: number = Date.now()): void {
    const day = googleQuotaDayKey(now);
    const prior = this.entries.get(model);
    const entry: ExhaustionEntry = { day, resetAt: nextGoogleQuotaResetIso(now) };
    this.entries.set(model, entry);

    // Persist only the FIRST 429 of the day for this model. The row is keyed
    // (model, day) and its contents are a pure function of that key, so every
    // later 429 in the same run would be an identical write — pointless
    // traffic against a free-tier DB on the exact code path where we've just
    // established the API is refusing us.
    if (prior?.day === day && prior.resetAt === entry.resetAt) return;
    if (this.persister === null) return;
    try {
      this.persister({ model, day, resetAt: entry.resetAt });
    } catch {
      // Persistence is best-effort. A failed durable write must never break
      // the in-memory guard, which is still fully correct for THIS process.
    }
  }

  /** Restore unexpired marks without replaying their persistence writes. */
  hydrate(
    records: Array<{ model: string; resetAt: string }>,
    now: number = Date.now(),
  ): number {
    const day = googleQuotaDayKey(now);
    let loaded = 0;
    for (const r of records) {
      if (!r.model || this.isExhausted(r.model, now)) continue;
      const expiresAt = Date.parse(r.resetAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
      this.entries.set(r.model, { day, resetAt: new Date(expiresAt).toISOString() });
      loaded += 1;
    }
    return loaded;
  }

  /** The actual reset instant, not UTC date equality, controls eligibility. */
  isExhausted(model: string, now: number = Date.now()): boolean {
    const entry = this.entries.get(model);
    if (entry === undefined) return false;
    if (Date.parse(entry.resetAt) <= now) {
      this.entries.delete(model);
      return false;
    }
    return true;
  }

  /**
   * True when EVERY model in `models` is currently exhausted. An empty
   * list is treated as "not all exhausted" so a misconfigured caller never
   * short-circuits.
   */
  allExhausted(models: string[], now: number = Date.now()): boolean {
    const distinct = models.filter((m) => m && m.length > 0);
    if (distinct.length === 0) return false;
    return distinct.every((m) => this.isExhausted(m, now));
  }

  /**
   * The earliest reset timestamp among the given models that are currently
   * exhausted, for logging. Returns the next Pacific midnight as a fallback.
   */
  resetAtFor(models: string[], now: number = Date.now()): string {
    let earliest: string | null = null;
    for (const m of models) {
      const entry = this.entries.get(m);
      if (entry && this.isExhausted(m, now)) {
        if (earliest === null || entry.resetAt < earliest) earliest = entry.resetAt;
      }
    }
    return earliest ?? nextGoogleQuotaResetIso(now);
  }

  /**
   * Active daily-exhausted models mapped to their ISO reset timestamp. No I/O,
   * but not a pure read: like `isExhausted`, it deletes entries whose reset
   * has passed.
   */
  snapshot(now: number = Date.now()): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [model, entry] of this.entries) {
      if (Date.parse(entry.resetAt) <= now) this.entries.delete(model);
      else out[model] = entry.resetAt;
    }
    return out;
  }

  size(): number {
    return this.entries.size;
  }

  /** Test-only helper for resetting state between cases. */
  clear(): void {
    this.entries.clear();
  }
}

/** Module-level singleton shared by every classify call in this process. */
export const modelExhaustionRegistry = new ModelExhaustionRegistry();

/** Factory exported for tests that need an isolated registry. */
export function createModelExhaustionRegistry(): ModelExhaustionRegistry {
  return new ModelExhaustionRegistry();
}
