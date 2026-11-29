import type { NewChatEvent } from '@tsukimi/db';
import type { AggregateSnapshot } from './aggregator';

export interface ChatSnapshot {
  aggregate: AggregateSnapshot;
  lastEventTs: Date | null;
}

/**
 * When the periodic timer writes (worker request cadence R1). Only `tick()`
 * consults it; `flush()` stays forced for the size, crash-cleanup, join and
 * final flushes. All three delays at 0 make `tick()` the forced flush.
 */
export interface ChatFlushPolicy {
  urgent(row: NewChatEvent): boolean;
  urgentMaxDelayMs: number;
  eventMaxDelayMs: number;
  /** Compared with its value at the last write; a change is written on the next tick. */
  visible(state: ChatSnapshot): unknown;
  heartbeatMs: number;
}

/** Milliseconds on a clock no host wall-clock step can move. */
const monotonicNow = () => performance.now();

/**
 * One writer, one retained queue. Failure never consumes an unconfirmed batch.
 * Arrival and last-write ages are read from `now`, a monotonic clock (a test
 * may inject its own), so a wall-clock step neither postpones nor hurries a write.
 */
export function createChatFlusher(
  snapshot: () => ChatSnapshot,
  persist: (rows: NewChatEvent[], state: ChatSnapshot) => Promise<void>,
  batchSize = 100,
  policy?: ChatFlushPolicy,
  now: () => number = monotonicNow,
) {
  const pending: NewChatEvent[] = [];
  const arrivals: number[] = [];
  let inFlight: Promise<void> | null = null;
  let savedSignature = '';
  const cadence = policy && (policy.urgentMaxDelayMs > 0 || policy.eventMaxDelayMs > 0 || policy.heartbeatMs > 0)
    ? policy : undefined;
  const visibleKey = (state: ChatSnapshot) => JSON.stringify(cadence!.visible(state));
  // The session starts from the reset state row written just before.
  let writtenVisible = cadence ? visibleKey(snapshot()) : '';
  let writtenAt = now();

  async function drain() {
    // Bound this invocation to its initial prefix. Later arrivals belong to
    // the next timer/size/final caller, rather than extending a slow write
    // into a continuous sequence of tiny SQL batches.
    let remaining = pending.length;
    do {
      const rows = pending.slice(0, Math.min(batchSize, remaining));
      const state = snapshot();
      const signature = JSON.stringify(state);
      if (rows.length === 0 && signature === savedSignature) return;
      await persist(rows, state);
      pending.splice(0, rows.length);
      arrivals.splice(0, rows.length);
      remaining -= rows.length;
      savedSignature = signature;
      if (cadence) {
        writtenVisible = visibleKey(state);
        writtenAt = now();
      }
    } while (remaining > 0);
  }

  function due(policy: ChatFlushPolicy, nowMs: number): boolean {
    // Monotonic times. Should the clock still report an earlier time, the
    // negative age counts as due: a clock fault can only bring a write forward.
    const elapsed = (since: number, delayMs: number) => nowMs < since || nowMs - since >= delayMs;
    const urgent = pending.findIndex(row => policy.urgent(row));
    if (urgent >= 0 && elapsed(arrivals[urgent]!, policy.urgentMaxDelayMs)) return true;
    if (pending.length > 0 && elapsed(arrivals[0]!, policy.eventMaxDelayMs)) return true;
    const state = snapshot();
    if (visibleKey(state) !== writtenVisible) return true;
    return elapsed(writtenAt, policy.heartbeatMs) && JSON.stringify(state) !== savedSignature;
  }

  async function flush(): Promise<void> {
    // A final caller must also persist aggregate-only changes made while an
    // earlier write was pending. Recheck after joining, without parallel writes.
    if (inFlight) await inFlight;
    if (!inFlight) inFlight = drain().finally(() => { inFlight = null; });
    await inFlight;
  }

  return {
    add: (row: NewChatEvent) => { pending.push(row); arrivals.push(now()); },
    get size() { return pending.length; },
    flush,
    /** The periodic timer: writes only when the policy says so; never queues behind a write. */
    async tick(): Promise<void> {
      if (!cadence) return flush();
      if (inFlight || !due(cadence, now())) return;
      inFlight = drain().finally(() => { inFlight = null; });
      await inFlight;
    },
  };
}
