/**
 * Chat-ingest reconcile loop. Started alongside runPoll inside runServe.
 *
 * Pattern:
 *   - One shared RosterCache, refreshed lazily on lookup miss or on a
 *     5min wall-clock interval (whichever fires first).
 *   - One shared ChatIngestPool, reconciled every RECONCILE_INTERVAL_MS
 *     against the current set of live / near-window YouTube streams.
 *   - One freechat sweep (freechat-sweep.ts), run inline every
 *     FREECHAT_SWEEP_INTERVAL_MS: a single get_live_chat fetch per dormant
 *     フリチャ room. A room the sweep sees fresh activity in is promoted
 *     into the pool for PROMOTE_DURATION_MS; expiry is handled here by
 *     pruning before each reconcile, so the pool tears the ingest down on
 *     the tick after the promotion lapses. Running the sweep inline (not on
 *     its own timer) means it can never overlap itself or a reconcile; the
 *     cost is one reconcile tick arriving late every sweep interval.
 *   - On AbortSignal, drains active ingests cleanly (waits for them to
 *     flush + mark state='completed' before returning).
 *
 * Gated by env: set ENABLE_CHAT_INGEST=true to turn on. Default OFF so
 * deploys don't accidentally start ingesting before we've verified.
 */
import { log, sleep } from '../log';
import { assertChatStore, type ChatStore } from './store';
import { ChatIngestPool } from './pool';
import { RosterCache } from './roster-cache';
import { createFreechatSweep, FREECHAT_SWEEP_INTERVAL_MS } from './freechat-sweep';

const RECONCILE_INTERVAL_MS = parseInt(
  process.env.CHAT_RECONCILE_INTERVAL_MS ?? '30000',
  10,
);

/** How long a sweep-promoted room stays in the continuous pool. */
const PROMOTE_DURATION_MS = parseInt(
  process.env.CHAT_FREECHAT_PROMOTE_MS ?? String(60 * 60_000),
  10,
);

export type ChatReconcileState = 'disabled' | 'starting' | 'running' | 'degraded' | 'stopped';

export async function runChatReconcileLoop({
  signal,
  onStateChange,
  store,
}: {
  store?: ChatStore;
  signal: AbortSignal;
  onStateChange?: (state: ChatReconcileState) => void;
}): Promise<void> {
  if (process.env.ENABLE_CHAT_INGEST !== 'true') {
    onStateChange?.('disabled');
    log.info('chat.reconcile: disabled (set ENABLE_CHAT_INGEST=true to enable)');
    return;
  }

  assertChatStore(store);
  onStateChange?.('starting');
  log.info('chat.reconcile: starting', {
    intervalMs: RECONCILE_INTERVAL_MS,
    freechatSweepIntervalMs: FREECHAT_SWEEP_INTERVAL_MS,
  });

  const roster = new RosterCache(undefined, store);
  // A transient startup failure must not disable chat for the process lifetime.
  // One attempt at a time, with 30s → 60s → … → 5min backoff. No ingestion or
  // freechat sweep begins until the roster is usable; abort interrupts sleep.
  let retryMs = 30_000;
  while (!signal.aborted) {
    try {
      await roster.refresh();
      break;
    } catch (err) {
      onStateChange?.('degraded');
      log.error('chat.reconcile: initial roster refresh failed; backing off', err, { retryMs });
      await sleep(retryMs, signal);
      retryMs = Math.min(retryMs * 2, 5 * 60_000);
    }
  }
  if (signal.aborted) {
    onStateChange?.('stopped');
    return;
  }
  onStateChange?.('running');

  // streamId → epoch-ms when its promotion expires.
  const promoted = new Map<string, number>();
  const prunePromoted = () => {
    const now = Date.now();
    for (const [id, until] of promoted) {
      if (until <= now) promoted.delete(id);
    }
  };

  const pool = new ChatIngestPool(roster, signal, () => [...promoted.keys()], store);
  const sweep = createFreechatSweep({
    ...(store ? { store } : {}),
    rosterCache: roster,
    onActivity: (streamId) =>
      promoted.set(streamId, Date.now() + PROMOTE_DURATION_MS),
    // A promoted room is being continuously ingested — sweeping it too would
    // double-fetch pages the pool is already streaming.
    getExcludedIds: () => new Set(promoted.keys()),
    // The pool's live task set: never probed, and the only rooms whose
    // status='active' row is genuinely active. Everything else the sweep
    // sees as 'active' is a drain-killed session it heals to 'completed'.
    getActiveIngestIds: () => pool.activeIds(),
  });

  // First sweep runs on the first tick: the gating teardown above (dormant
  // rooms leaving the pool) and the sweep taking over should land together,
  // and each ~4×/day daemon restart re-covers any window a dying container
  // missed. Dedup makes the overlap free.
  let lastSweepAt = 0;

  while (!signal.aborted) {
    prunePromoted();
    try {
      await pool.reconcile();
      onStateChange?.('running');
    } catch (err) {
      onStateChange?.('degraded');
      log.error('chat.reconcile: tick failed', err);
    }
    if (!signal.aborted && Date.now() - lastSweepAt >= FREECHAT_SWEEP_INTERVAL_MS) {
      // Stamp before running so a slow or failing sweep waits out a full
      // interval instead of retrying every tick.
      lastSweepAt = Date.now();
      try {
        const res = await sweep.sweepOnce(signal);
        log.info('chat.freechat: sweep done', { ...res });
      } catch (err) {
        log.error('chat.freechat: sweep failed', err);
      }
    }
    await sleep(RECONCILE_INTERVAL_MS, signal);
  }

  onStateChange?.('stopped');
  log.info('chat.reconcile: shutting down', { active: pool.size() });
  await pool.shutdown();
  log.info('chat.reconcile: drained');
}
