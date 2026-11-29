/**
 * In-memory LRU cache of streams that Gemini's safety filter has refused
 * to classify (promptFeedback.blockReason set). The cache lets the
 * classify tick skip these rows instead of re-sending the same blocked
 * prompt every tick — without it, `pickCandidates` keeps selecting any
 * stream missing a `stream_classification` row, so blocked streams loop
 * forever (~once per minute) burning Gemini quota.
 *
 * FAST PATH ONLY — the durable copy lives in `stream_classify_block`
 * (migration 0033). This cache used to be the WHOLE guard, justified by
 * "a worker restart is rare". That was wrong about where the classifier
 * actually runs: Render's in-process tick is a no-op (Singapore egress
 * gets 400 FAILED_PRECONDITION from Google), and the real classifier is
 * .github/workflows/classify-streams.yml — a cron that fires every 30
 * minutes, booting a BRAND-NEW Node process. Process-local therefore meant
 * "reset 48×/day", and one blocked stream at the head of the LIFO
 * candidate window burned 48 requests/day, ~10% of the primary model's
 * 500 RPD ceiling. The persistent row is what `pickCandidates` filters
 * on; this Map just avoids re-checking rows within a single run and keeps
 * the guard working when the table is absent (the migration is applied by
 * hand here — see `ensureGuardTables` in lib/classify/guards.ts).
 *
 * A single day of blocked rows won't approach the default 500-entry cap
 * (prod sees single-digit blocked streams per day), so LRU eviction is
 * more of a memory-leak guard than a hot-eviction path.
 *
 * Singleton on purpose: the worker `serve` mode runs as a single process
 * (Render `srv-xxxxxxxxxxxxxxxxxxxx`, numInstances=1) and a module-level
 * Map matches that shape with the least ceremony. The Map's
 * insertion-order iteration gives the LRU ordering for free — delete +
 * re-insert on access refreshes the position.
 */

interface BlockedEntry {
  blockedAt: number;
  reason: string;
}

const DEFAULT_MAX_ENTRIES = 500;

/**
 * Lease length for a PERSISTED block (`stream_classify_block.expires_at`).
 *
 * A block must expire or it becomes a tombstone: safety classifiers drift,
 * and a stream refused today can be accepted after a model-side policy
 * change. 30 days is long enough that the row never pays for itself twice
 * in a month of 48-runs-a-day crons, short enough that a misfire self-heals
 * without anyone touching the DB. Model swaps re-open blocks immediately
 * regardless — the row is keyed (stream_id, model).
 */
export const DEFAULT_BLOCK_TTL_DAYS = 30;

/**
 * Resolve the persisted-block lease length, honouring
 * `CLASSIFY_BLOCK_TTL_DAYS`. Any non-positive / unparseable value falls
 * back to the default rather than writing a lease that has already expired
 * (a `0` would silently disable the whole guard). Pure + parameterised for
 * tests.
 */
export function blockTtlDays(raw = process.env.CLASSIFY_BLOCK_TTL_DAYS): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BLOCK_TTL_DAYS;
}

class ClassifyBlockCache {
  private readonly entries: Map<string, BlockedEntry>;
  private readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_MAX_ENTRIES) {
    this.entries = new Map();
    this.maxEntries = maxEntries;
  }

  markBlocked(streamId: string, reason: string): void {
    // Refresh the LRU position by deleting before insertion. Map iteration
    // order is insertion order, so a re-inserted key becomes the
    // most-recently-used.
    if (this.entries.has(streamId)) {
      this.entries.delete(streamId);
    }
    this.entries.set(streamId, { blockedAt: Date.now(), reason });

    // Evict the oldest entry if we just blew past capacity. Map.keys()
    // yields keys in insertion order, so the first key is the LRU.
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  isBlocked(streamId: string): boolean {
    const entry = this.entries.get(streamId);
    if (entry === undefined) return false;
    // Touch on access — keeps frequently-checked entries from being
    // evicted under churn. The classify tick re-checks blocked streams
    // every minute, so this matters once the cache is anywhere near full.
    this.entries.delete(streamId);
    this.entries.set(streamId, entry);
    return true;
  }

  size(): number {
    return this.entries.size;
  }

  /** Bounded snapshot for exclusion before the candidate query's LIMIT. */
  blockedIds(): string[] {
    return [...this.entries.keys()];
  }

  /** Test-only helper for resetting state between cases. */
  clear(): void {
    this.entries.clear();
  }
}

/** Module-level singleton shared by every classify tick in this process. */
export const classifyBlockCache = new ClassifyBlockCache();

/** Factory exported for tests that need an isolated, smaller cache. */
export function createClassifyBlockCache(maxEntries?: number): ClassifyBlockCache {
  return new ClassifyBlockCache(maxEntries);
}

/**
 * In-memory cooldown cache for streams that returned NO classification but
 * were NOT a hard safety-filter block (HTTP error, daily-quota 429, parse,
 * schema, fetch threw — all *transiently* failing). Distinct from
 * `classifyBlockCache`, which is permanent-for-the-process: a cooled-down
 * stream is only DEPRIORITISED, never hidden.
 *
 * Why this exists: `pickCandidates` selects any stream lacking a
 * `stream_classification` row, LIFO by createdAt. With ~19k unclassified
 * streams plus whatever transiently failed this tick, the same handful of
 * newest-but-failing rows get re-picked every minute — wasting quota and
 * starving the long tail. A cooldown skips a failing stream for a window,
 * then lets it back into the pool so a stream that 429'd today still
 * classifies fine tomorrow.
 *
 * CONSERVATIVE BY DESIGN:
 *   - A single failure only buys a `cooldownMs` skip, not a blacklist.
 *   - `isCoolingDown` is purely time-based — once the window elapses the
 *     stream is eligible again on the very next tick.
 *   - Process-local with no persistence: a worker restart / new deploy
 *     clears every cooldown, so a deploy always re-attempts everything.
 *
 * Deliberately NOT persisted alongside `stream_classify_block` (migration
 * 0033). The cooldown window (30 min) already matches the GH Actions cron
 * cadence, so a fresh process re-attempting a transiently-failed stream is
 * exactly the retry this cache is designed to allow — persisting it would
 * turn "retry next tick" into "skip the next run entirely" and slow the
 * queue down for no quota saving. A *hard* block is different: it is
 * reproducible by construction, which is why only that one gets a row.
 *
 * The attempt count is tracked for observability and to (optionally) widen
 * the cooldown for chronically-failing rows, but even a high count never
 * makes the skip permanent.
 */
interface AttemptEntry {
  /** Wall-clock ms of the most recent failed attempt. */
  lastAttemptAt: number;
  /** Wall-clock ms before which the stream stays skipped. */
  cooldownUntil: number;
  /** How many times this stream has failed this process lifetime. */
  attempts: number;
}

/**
 * Default cooldown after a transient classify failure. Long enough to let a
 * per-day quota reset or a transient outage pass on the order of a poll
 * cycle, short enough that a recovered stream isn't stuck for hours.
 * Override with `CLASSIFY_ATTEMPT_COOLDOWN_MS`.
 */
const DEFAULT_ATTEMPT_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_ATTEMPT_MAX_ENTRIES = 2000;

class ClassifyAttemptCache {
  private readonly entries: Map<string, AttemptEntry>;
  private readonly maxEntries: number;
  private readonly cooldownMs: number;

  constructor(opts?: { maxEntries?: number; cooldownMs?: number }) {
    this.entries = new Map();
    this.maxEntries = opts?.maxEntries ?? DEFAULT_ATTEMPT_MAX_ENTRIES;
    this.cooldownMs = opts?.cooldownMs ?? DEFAULT_ATTEMPT_COOLDOWN_MS;
  }

  /**
   * Record a failed attempt and (re)arm the cooldown. Returns the resulting
   * entry so callers can log the attempt count.
   */
  markAttempted(streamId: string, now: number = Date.now()): AttemptEntry {
    const prior = this.entries.get(streamId);
    const attempts = (prior?.attempts ?? 0) + 1;
    // Refresh LRU position: delete before re-insert so the key moves to the
    // most-recently-used end of the Map's insertion-order iteration.
    if (prior) this.entries.delete(streamId);
    const entry: AttemptEntry = {
      lastAttemptAt: now,
      cooldownUntil: now + this.cooldownMs,
      attempts,
    };
    this.entries.set(streamId, entry);

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry;
  }

  /**
   * True only while the stream is inside its cooldown window. Expired
   * entries are dropped so the stream is immediately eligible again and the
   * Map self-prunes without waiting for LRU eviction.
   */
  isCoolingDown(streamId: string, now: number = Date.now()): boolean {
    const entry = this.entries.get(streamId);
    if (entry === undefined) return false;
    if (now >= entry.cooldownUntil) {
      // Window elapsed — forget the entry entirely so the next failure
      // starts a fresh attempt count rather than escalating forever.
      this.entries.delete(streamId);
      return false;
    }
    return true;
  }

  /** Prune expired entries and exclude active cooldowns before SQL LIMIT. */
  coolingDownIds(now: number = Date.now()): string[] {
    return [...this.entries.keys()].filter((id) => this.isCoolingDown(id, now));
  }

  size(): number {
    return this.entries.size;
  }

  /** Test-only helper for resetting state between cases. */
  clear(): void {
    this.entries.clear();
  }
}

/** Module-level singleton shared by every classify tick in this process. */
export const classifyAttemptCache = new ClassifyAttemptCache({
  cooldownMs: (() => {
    const raw = process.env.CLASSIFY_ATTEMPT_COOLDOWN_MS;
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  })(),
});

/** Factory exported for tests that need an isolated cache. */
export function createClassifyAttemptCache(opts?: {
  maxEntries?: number;
  cooldownMs?: number;
}): ClassifyAttemptCache {
  return new ClassifyAttemptCache(opts);
}
