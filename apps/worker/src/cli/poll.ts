/**
 * Polling loop. Each tick:
 *   1. Drain pending websub_event rows (push notifications from YouTube hub).
 *   2. Select up to POLL_BATCH_SIZE channels ordered by last_polled_at NULLS FIRST.
 *   3. Claim channel ownership (lease mode) or hold the compatibility advisory lock.
 *   4. Fetch the provider snapshot outside the transaction when leases are enabled.
 *   5. Validate ownership, apply snapshot changes, and update last_polled_at.
 * On native D1, steps 1-2 and the quota read are one prelude batch (R4).
 *
 * Idle-friendly: streams that go ENDED stretch the channel's poll interval up
 * to 30 minutes. Live streams compress the channel's interval to 60 seconds.
 */
import { assertNativePollRuntime, type NativePollRuntime } from '../lib/poll-runtime';
import { installWorkerYouTubeQuotaRuntime } from '../lib/youtube-quota-runtime';
import { db, type WorkerTx } from '../lib/db';
import type { PollStore, PollRow, PollAttempt, PollSnapshot, PollTick } from '../lib/poll-store';
import { admitLegacyPoll, claimPoll, applyOwnedPoll, POLL_TRANSACTION_MS } from '../lib/poll-lease';
import { pollCapacityMonitor } from '../lib/poll-capacity';
import { channelMetaRefreshMs } from '../lib/channel-meta-cadence';
import { log, sleep } from '../lib/log';
import { getQuotaSnapshot } from '../lib/quota';
import { createPollQuotaPacer } from '../lib/poll-quota';
import { createPollEarlyRetry, isDatabaseSideFailure } from '../lib/poll-early-retry';
import { selectPollCandidates } from '../lib/poll-selection';
import { pickPollCandidates } from '@tsukimi/db/d1';
import { withD1Label } from '../lib/d1-transport-meter';
import { decideStreamsPush, pushRevalidate } from '../lib/revalidate';
import { runYouTubeStatusLoop } from '../lib/youtube-status';
import {
  externalLiveEnabled,
  channelPlatformLink,
  clipChannel,
  websubEvent,
  applyChannelSnapshot,
  pickPollIntervalSeconds,
  eq,
  and,
  or,
  sql,
  isNull,
  isNotNull,
  lt,
  inArray,
  withQueryAbort,
} from '@tsukimi/db';
import { youtubeAdapter, twitchAdapter, youtubeUploadsPlaylistId, PlatformError } from '@tsukimi/platform';
import { classifyStreamsTick, refreshCollaboratorMaintenance } from '../lib/classify/tick';
import { classifierDispatch, createClassifierDispatch, type ClassifierDispatch } from '../lib/classify/dispatch';
import { linkReverseMentions } from '../lib/link-reverse-mentions';
import { createIndependentDispatch, createMaintenanceDispatch } from '../lib/independent-dispatch';
import { reconcileStaleScheduled } from '../lib/reconcile-stale-scheduled';
import type { PollLoopObserver } from '../lib/poll-monitor';
import { pollDataMonitor, type PollDataOutcome } from '../lib/poll-data-monitor';
import {
  partitionWebsubEventsByOwner,
  planStreamWebsubDrain,
  websubChannelKey,
} from '../lib/websub-routing';

const BATCH = parseInt(process.env.POLL_BATCH_SIZE ?? '20', 10);
const TICK_MS = parseInt(process.env.POLL_TICK_MS ?? '5000', 10);
// A lease can outlive a channel being removed from either owner table. Give a
// callback that races an owner update room to settle, then retire truly
// ownerless inbox rows instead of leaving them unprocessed forever.
const WEBSUB_ORPHAN_GRACE_MS = 30 * 60_000;
// How many newly-ingested streams to enrich per poll tick. Small by design —
// the classifier is best-effort, the poll loop's primary job is ingest.
// `tsukimi-worker classify-streams` drains the rest of the backlog.
const CLASSIFY_PER_TICK = parseInt(process.env.STREAM_CLASSIFY_PER_TICK ?? '5', 10);
// How often to sweep for streams stuck at `scheduled` past their start time —
// members-only broadcasts the uploads playlist hides from us, plus deleted and
// privated ones. See lib/reconcile-stale-scheduled.ts. Nothing here is
// time-critical (the rows are hours stale by definition) and the sweep costs a
// YouTube unit whenever it finds work, so it runs on its own slow cadence
// rather than once per 5s poll tick.
const STALE_SCHEDULED_SWEEP_MS = parseInt(
  process.env.STALE_SCHEDULED_SWEEP_MS ?? String(15 * 60_000),
  10,
);
// Coalescing floor for stats-only `streams` pushes (viewer-count deltas and
// other card-invisible churn). Visible changes — go-lives, endings, new rows,
// title/schedule/category edits — bypass this entirely, so the floor bounds
// how stale the viewer NUMBERS on cached cards can get, not how late a
// go-live appears. Every push re-bakes every tagged ISR variant on Vercel
// (~an ISR write each); pushing on every covering tick measured ~23k
// writes/day against the 200k/month quota. 5 min ≈ a couple hundred
// stats-driven re-bake rounds a day, plus however many real events occur.
// Daemon restarts (~4×/day) reset the clock; one early push each is noise.
const STREAMS_STATS_PUSH_FLOOR_MS = parseInt(
  process.env.STREAMS_STATS_PUSH_FLOOR_MS ?? String(5 * 60_000),
  10,
);
function createPollState(dispatch = createClassifierDispatch()) {
  return {
    lastStreamsPushAt: 0,
    quotaPacer: createPollQuotaPacer(),
    classifierDispatch: dispatch,
    dispatchMentions: createIndependentDispatch(30_000),
    dispatchMaintenance: createMaintenanceDispatch(),
    staleSweepInFlight: false,
    nextStaleSweepAt: 0,
    pending: new Set<Promise<unknown>>(),
  };
}
type PollState = ReturnType<typeof createPollState>;
const legacyState = createPollState(classifierDispatch);

function trackBackground(state: PollState, work: Promise<unknown> | undefined): void {
  if (!work) return;
  state.pending.add(work);
  void work.then(() => state.pending.delete(work), () => state.pending.delete(work));
}

// Single exit for the `streams` invalidation so every caller stamps the
// coalescing clock — a visible-change push refreshes viewer counts too, so
// the floor measures "time since ANY push", not "since a stats push".
function pushStreamsRevalidate(state: PollState = legacyState): void {
  state.lastStreamsPushAt = Date.now();
  void pushRevalidate(['streams', 'list-all-channels']);
}

const ADAPTER_FETCH_TIMEOUT_MS = 25_000;
// Cap concurrent per-channel polls. The DB pool is max:5 (see packages/db);
// Two full-poll slots leave a reserved independent slot for known-video status. Tx-scoped advisory locks make
// parallel polls of the same channel safe — the second worker just skips it.
const POLL_CONCURRENCY = 2;
// Include both bounded SQL phases as well as each provider deadline.
export const WORST_CASE_TICK_MS = Math.ceil(BATCH / POLL_CONCURRENCY) * (ADAPTER_FETCH_TIMEOUT_MS + 2 * POLL_TRANSACTION_MS);
export const pollConfiguration=()=>({batch:BATCH,tickMs:TICK_MS,concurrency:POLL_CONCURRENCY,
  leasesEnabled:process.env.POLL_LEASES_ENABLED==='1',nominalPollsPerMinute:BATCH*60_000/TICK_MS});

const adapters = { youtube: youtubeAdapter, twitch: twitchAdapter };

/**
 * Worker request cadence (R2): YouTube channel metadata (channels.list: name,
 * avatar, banner, description) at most every CHANNEL_META_REFRESH_MS per link,
 * default 6 h; 0 fetches it on every poll. In between, a poll reads only the
 * uploads playlist and videos.list. A link is marked only after an apply that
 * carried metadata is confirmed successful, so the first poll after a restart,
 * or after a failed or unknown apply, fetches it again. Per process.
 */
const channelMetaAppliedAt = new Map<string, number>();
function channelMetaFresh(row: PollRow, now = Date.now()): boolean {
  const at = channelMetaAppliedAt.get(row.link_id);
  return at !== undefined && now - at >= 0 && now - at < channelMetaRefreshMs();
}
function noteChannelMeta(row: PollRow, attempt: PollAttempt | undefined, outcome: PollDataOutcome): void {
  if (row.platform === 'youtube' && outcome === 'success' && attempt && 'snap' in attempt && attempt.snap.channel) {
    channelMetaAppliedAt.set(row.link_id, Date.now());
  }
}
/** Test seam: forget every link's metadata clock. */
export function resetChannelMetaCadence(): void { channelMetaAppliedAt.clear(); }

// Classifier ticks call out to the LLM, which can take up to 60s per model
// (primary + fallback). With CLASSIFY_PER_TICK=5 that's a ~10min worst case —
// unacceptable on the poll loop's critical path. We fire-and-forget instead,
// guarded by a single-flight mutex so multiple poll ticks don't pile up.
// websub draining and channel polling stay on schedule even when the
// classifier is mid-batch.
// Classifier dispatch owns single-flight and bounded empty-result backoff.

// Same treatment for the stale-scheduled sweep: one YouTube round-trip that
// must not sit on the tick's critical path, single-flighted so a slow sweep
// can't stack. `nextStaleSweepAt = 0` makes the first tick after boot sweep
// immediately, so a redeploy doesn't wait out the interval.

type RunPollOptions = {
  signal: AbortSignal;
  observer?: PollLoopObserver;
  runtime?: NativePollRuntime;
  /** Native D1: serve's per-daemon dispatch lane, so `/monitor` observes these ticks. PostgreSQL always uses the module singleton. */
  classifierDispatch?: ClassifierDispatch;
};
/** The loop's D1 requests count as 'poll'; its status loop and background lanes relabel themselves. */
export function runPoll(options: RunPollOptions) {
  return withD1Label('poll', () => runPollOwned(options));
}
async function runPollOwned({ signal: parentSignal, observer, runtime, classifierDispatch: dispatch }: RunPollOptions) {
  if (parentSignal.aborted) return;
  if (runtime) {
    assertNativePollRuntime(runtime);
    if (process.env.STREAM_CLASSIFY_ENABLED === 'true' && !externalLiveEnabled()) {
      throw new Error('Native polling requires permanent live destinations for classifier maintenance');
    }
    installWorkerYouTubeQuotaRuntime(runtime.quota);
  }
  // One owner covers foreground and background work, including exceptional
  // loop exits where the process-wide shutdown signal has not fired.
  const stop = new AbortController();
  const signal = AbortSignal.any([parentSignal, stop.signal]);
  // PostgreSQL keeps the module state; its dispatch is already the singleton
  // serve reports. Native D1 gets its own state around serve's dispatch.
  const state = runtime ? createPollState(dispatch) : legacyState;
  // Members-only lane: its first run waits out the boot delay from here, so a
  // restart loop never reaches it (D1 only; PostgreSQL has no lane).
  runtime?.availability?.armEventRuns();
  runtime?.archiveAvailability?.armEventRuns();
  log.info('poll: starting', { ...pollConfiguration(),
    ...(runtime ? { database: 'd1', leasesEnabled: true } : {}) });
  let statusFailed = false;
  let statusError: unknown;
  const statusLoop = withD1Label('status', () => runYouTubeStatusLoop(signal, runtime?.status)).catch(error => {
    statusFailed = true;
    statusError = error;
    stop.abort();
  });

  try {
    while (!signal.aborted) {
      const tickStart = Date.now();
      let succeeded = false;
      let failureCause: 'database' | 'local' | undefined;
      observer?.tickStarted();
      try {
        observer?.phaseChanged('drain-websub');
        // Native: one prelude batch drains WebSub and reads the quota and the
        // candidate pool (R4). PostgreSQL keeps its separate steps.
        let tick: PollTick | undefined;
        if (runtime) tick = await openNativeTick(signal, runtime.poll);
        else await drainWebsubEvents(signal);
        observer?.phaseChanged('poll-batch');
        await pollNextBatchWithState(signal, runtime?.poll, state, tick);
        observer?.phaseChanged('classify-dispatch');
        kickOffCollaborators(signal, runtime, state);
        kickOffClassifyIfIdle(signal, runtime, state);
        kickOffStaleScheduledSweepIfDue(signal, runtime, state);
        kickOffAvailabilityIfDue(signal, runtime, state);
        kickOffArchiveAvailabilityIfDue(signal, runtime, state);
        succeeded = true;
      } catch (err) {
        // Native only: PostgreSQL's watchdog probe can still tell the two apart.
        failureCause = runtime && isDatabaseSideFailure(err) ? 'database' : 'local';
        log.error('poll: tick failed', err);
      } finally {
        observer?.tickFinished(succeeded, failureCause);
      }
      const elapsed = Date.now() - tickStart;
      const wait = Math.max(0, TICK_MS - elapsed);
      observer?.phaseChanged('sleep');
      await sleep(wait, signal);
    }
  } finally {
    stop.abort();
    await statusLoop;
    await Promise.allSettled([...state.pending]);
    if (runtime) {
      await runtime.classifier.drainDemandWrites();
      await runtime.quota.drain();
    }
  }
  if (statusFailed) throw statusError;
  log.info('poll: stopped');
}

function kickOffCollaborators(
  signal: AbortSignal,
  runtime: NativePollRuntime | undefined,
  state: PollState,
): void {
  if (process.env.STREAM_CLASSIFY_ENABLED !== 'true' || signal.aborted) return;
  trackBackground(state, state.dispatchMentions(
    () => signal.aborted ? Promise.resolve() : withD1Label('mentions', () => linkReverseMentions(runtime?.classifier ?? db())),
    err => log.error('poll: mention linking failed', err),
  ));
  trackBackground(state, state.dispatchMaintenance(
    () => withD1Label('maintenance', () => refreshCollaboratorMaintenance(signal, runtime?.classifier)),
    err => log.error('poll: collaborator maintenance failed', err),
  ));
}

// Kick off a classifier tick in the background. Returns immediately; errors
// are logged, not propagated. Skipped when a previous tick is still draining
// or when STREAM_CLASSIFY_ENABLED is off (the inner function early-exits).
function kickOffClassifyIfIdle(
  signal: AbortSignal,
  runtime: NativePollRuntime | undefined,
  state: PollState,
): void {
  if (signal.aborted || process.env.STREAM_CLASSIFY_ENABLED !== 'true') return;
  trackBackground(state, state.classifierDispatch.dispatch(
    () => withD1Label('classifier', () => classifyStreamsTick({ signal, batch: CLASSIFY_PER_TICK,
      maintenanceExternallyOwned: true, storage: runtime?.classifier })),
    (err) => log.error('poll: classify tick failed', err),
  ));
}

// Kick off a stale-scheduled sweep if its interval has elapsed. Returns
// immediately; errors are logged, not propagated — a failed sweep is one
// missed repair cycle, not a reason to fail the tick. Rows that change are
// visible in stream feeds, so push a revalidation when anything moved.
function kickOffStaleScheduledSweepIfDue(
  signal: AbortSignal,
  runtime: NativePollRuntime | undefined,
  state: PollState,
): void {
  if (signal.aborted || state.staleSweepInFlight) return;
  const now = Date.now();
  if (now < state.nextStaleSweepAt) return;
  state.nextStaleSweepAt = now + STALE_SCHEDULED_SWEEP_MS;
  state.staleSweepInFlight = true;
  trackBackground(state, withD1Label('repair', () => reconcileStaleScheduled({ signal, store: runtime?.repair }))
    .then((res) => {
      // Automatic hides count too: they remove cards from public surfaces, so
      // omitting them here would leave stale cached feeds until an unrelated
      // revalidation happened to fire.
      if (res.resolved + res.hidden + res.twitchSegmentsHidden + res.youtubeNoshowsHidden > 0) {
        pushStreamsRevalidate(state);
      }
    })
    .catch((err) => log.error('poll: stale-scheduled sweep failed', err))
    .finally(() => {
      state.staleSweepInFlight = false;
    }));
}

// The members-only availability lane (lib/youtube-availability.ts) owns its boot
// delay, 30-minute cadence, single flight and 120 s deadline; the tick only asks.
// takeChanged covers the daily job's rows too, so one revalidation path serves
// both. Nothing here may fail the tick: the lane resolves rather than rejects, and
// anything unexpected is logged to the console only.
function kickOffAvailabilityIfDue(
  signal: AbortSignal,
  runtime: NativePollRuntime | undefined,
  state: PollState,
): void {
  const lane = runtime?.availability;
  if (!lane) return; // PostgreSQL never schedules it
  try {
    if (lane.takeChanged() > 0) pushStreamsRevalidate(state);
    if (signal.aborted || !lane.isEventRunDue()) return;
    trackBackground(state, withD1Label('availability', async () => lane.runEventIfDue(signal))
      .catch((err) => log.error('poll: availability run failed', err)));
  } catch (err) {
    log.error('poll: availability kick-off failed', err);
  }
}

// The archive-availability lane ("Unavailable" tags, lib/youtube-archive-availability.ts)
// is driven the same way: it owns its boot delay, hourly cadence, single flight and
// deadline, and takeChanged covers its daily job's rows too.
function kickOffArchiveAvailabilityIfDue(
  signal: AbortSignal,
  runtime: NativePollRuntime | undefined,
  state: PollState,
): void {
  const lane = runtime?.archiveAvailability;
  if (!lane) return; // PostgreSQL never schedules it
  try {
    if (lane.takeChanged() > 0) pushStreamsRevalidate(state);
    if (signal.aborted || !lane.isEventRunDue()) return;
    trackBackground(state, withD1Label('archive-availability', async () => lane.runEventIfDue(signal))
      .catch((err) => log.error('poll: archive availability run failed', err)));
  } catch (err) {
    log.error('poll: archive availability kick-off failed', err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch selection
// ─────────────────────────────────────────────────────────────────────────────

export async function pollNextBatch(signal?: AbortSignal, store?: PollStore) {
  return pollNextBatchWithState(signal, store, legacyState);
}

/** The native tick prelude: one request, which also primes the shared quota cache. */
async function openNativeTick(signal: AbortSignal, store: PollStore): Promise<PollTick | undefined> {
  if (signal.aborted) return undefined;
  const tick = await store.openTick({ batch: BATCH }, signal);
  if (tick.drained.nudged || tick.drained.settled) log.info('websub: draining', tick.drained);
  return tick;
}

async function pollNextBatchWithState(
  signal: AbortSignal | undefined,
  store: PollStore | undefined,
  state: PollState,
  tick?: PollTick,
) {
  if (signal?.aborted) return;

  // Spread full YouTube snapshots across the remaining background budget.
  // All channels keep their place in the oldest-due queue; selecting only
  // already-live channels would deadlock discovery. Twitch is independent.
  // After a native prelude the snapshot is a cache hit on the batch's sample.
  const quota = await (store ? store.quotaSnapshot() : getQuotaSnapshot());
  const youtubeLimit = state.quotaPacer.take(quota, { batch: BATCH, tickMs: TICK_MS });
  const rows = tick
    ? pickPollCandidates(tick.pool, { batch: BATCH, youtubeLimit })
    : store
    ? await store.select({ batch: BATCH, youtubeLimit }, signal)
    : await selectPollCandidates(db(), { batch: BATCH, youtubeLimit });
  pollCapacityMonitor.record(rows,BATCH);

  if (rows.length === 0) {
    log.debug('poll: no channels due');
    return;
  }
  log.info('poll: selected', { count: rows.length, throttle: quota.mode, youtubeLimit });

  // Bounded-concurrency executor. p-limit would be overkill for this — a
  // shared queue + N workers each draining it is a couple of lines and has
  // identical semantics for our use case (no priority, no cancellation).
  const queue = [...rows];
  const workerCount = Math.min(POLL_CONCURRENCY, queue.length);
  let coveredCount = 0;
  let visibleCount = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length > 0) {
      const row = queue.shift();
      if (!row) return;
      const verdict = await state.classifierDispatch.observeCommittedPoll(pollOneChannel(row, signal, store));
      pollDataMonitor.record(row.platform, row.link_id, verdict.outcome);
      if (verdict.covered) coveredCount += 1;
      if (verdict.visible) visibleCount += 1;
    }
  });
  await Promise.all(workers);

  // Fire-and-forget cache invalidation. `streams` covers feed/watch/channel
  // stream rows; `list-all-channels` covers the channel directory's live
  // rollups. Visible changes push immediately; ticks that only covered live
  // rows (viewer-count churn) coalesce to the floor — see decideStreamsPush.
  if (
    decideStreamsPush({
      visible: visibleCount > 0,
      covered: coveredCount > 0,
      lastPushAt: state.lastStreamsPushAt,
      now: Date.now(),
      floorMs: STREAMS_STATS_PUSH_FLOOR_MS,
    })
  ) {
    pushStreamsRevalidate(state);
  }
}

/**
 * What one channel's poll means for cache invalidation. `covered` is the old
 * "anything inserted/matched/transitioned" signal (true on essentially every
 * tick that touches a live channel); `visible` means a viewer-facing change
 * landed and the push must not be coalesced.
 */
interface PollVerdict {
  covered: boolean;
  visible: boolean;
  outcome: PollDataOutcome;
}

const NO_CHANGE: PollVerdict = {
  covered: false,
  visible: false,
  outcome: 'locked',
};

export async function pollOneChannel(row: PollRow, signal?: AbortSignal, store?: PollStore): Promise<PollVerdict> {
  if (signal?.aborted) return NO_CHANGE;
  // The same shutdown owner reaches queued/active SQL in both rollout modes.
  const run = () => pollOneChannelOwned(row, signal, store);
  return signal ? withQueryAbort(signal, run) : run();
}
async function pollOneChannelOwned(row: PollRow, signal?: AbortSignal, store?: PollStore): Promise<PollVerdict> {
  try {
    if (store) {
      const owner = await store.claim(row, signal);
      if (!owner || signal?.aborted) return NO_CHANGE;
      const attempt = await fetchPollSnapshot(row, signal);
      if (signal?.aborted) return NO_CHANGE;
      const applied = await store.apply(row, owner, attempt, signal);
      if (!applied) return NO_CHANGE;
      if (applied.outcome !== 'success') return { ...NO_CHANGE, outcome: applied.outcome };
      noteChannelMeta(row, attempt, applied.outcome);
      const result = applied.snapshot;
      log.info('poll: ok', { platform: row.platform, id: row.platform_channel_id,
        streams: 'snap' in attempt ? attempt.snap.streams.length : 0,
        live: result.liveCount, scheduled: result.scheduledCount, transitions: result.transitions,
        next_in_s: pickPollIntervalSeconds(result) });
      return { covered: result.inserted + result.updated + result.transitions > 0,
        visible: result.visibleChanges > 0, outcome: 'success' };
    }
    const dbi = db();
    if (process.env.POLL_LEASES_ENABLED === '1') {
      const owner = await claimPoll(dbi, row);
      if (!owner || signal?.aborted) return NO_CHANGE;
      // Claim committed: no database transaction/connection is held for HTTP.
      const attempt = await fetchPollSnapshot(row, signal);
      if (signal?.aborted) return NO_CHANGE; // abandoned claims expire; no stale write
      const verdict = (await applyOwnedPoll(dbi, row, owner, tx => applyPollSnapshot(tx, row, attempt))) ?? NO_CHANGE;
      noteChannelMeta(row, attempt, verdict.outcome);
      return verdict;
    }
    // Compatibility phase: deploy this to every poller before enabling leases.
    // It retains the old transaction lock and refuses a live lease from a peer.
    const { attempt, verdict } = await dbi.transaction(async (tx): Promise<PolledAttempt> =>
      (await admitLegacyPoll(tx, row)) ? pollOneChannelAttempt(tx, row, signal) : { verdict: NO_CHANGE });
    // Only after the transaction committed.
    noteChannelMeta(row, attempt, verdict.outcome);
    return verdict;
  } catch (err) {
    if (signal?.aborted) return NO_CHANGE;
    // SQL failures and unknown native acknowledgements are not successful polls.
    // A lost native response may follow COMMIT; never retry or replace its receipt here.
    log.error('poll: channel transaction failed', err, { platform: row.platform, id: row.platform_channel_id });
    return { ...NO_CHANGE, outcome: 'write_failed' };
  }
}

const earlyRetry = createPollEarlyRetry();
async function fetchPollSnapshot(row: PollRow, signal?: AbortSignal): Promise<PollAttempt> {
  try {
    const timeout = AbortSignal.timeout(ADAPTER_FETCH_TIMEOUT_MS);
    const cursor = { lastPolledAt: row.last_polled_at };
    const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    // Metadata already applied inside the window: skip channels.list. Only a UC
    // id can derive its uploads playlist; any other id keeps the full snapshot.
    const snap: PollSnapshot = row.platform === 'youtube' && youtubeUploadsPlaylistId(row.platform_channel_id) && channelMetaFresh(row)
      ? await youtubeAdapter.fetchUploadStreams(row.platform_channel_id, cursor, options)
      : await adapters[row.platform].fetchChannelSnapshot(row.platform_channel_id, cursor, options);
    earlyRetry.settle(row.link_id);
    return { snap };
  } catch (err) {
    if (err instanceof PlatformError && err.code === 'quota_exceeded') {
      earlyRetry.settle(row.link_id);
      log.warn('poll: quota exceeded, backing off this tick', { platform: row.platform });
      return { outcome: 'quota_deferred' };
    }
    const retryEarly = earlyRetry.grant(row.link_id, err);
    log.error('poll: adapter error', err, { platform: row.platform, id: row.platform_channel_id,
      ...(retryEarly ? { retry: 'next_tick' } : {}) });
    return { outcome: 'adapter_failed', retryEarly };
  }
}
export async function pollOneChannelInner(dbi: WorkerTx, row: PollRow, signal?: AbortSignal): Promise<PollVerdict> {
  return (await pollOneChannelAttempt(dbi, row, signal)).verdict;
}
type PolledAttempt = { attempt?: PollAttempt; verdict: PollVerdict };
async function pollOneChannelAttempt(dbi: WorkerTx, row: PollRow, signal?: AbortSignal): Promise<PolledAttempt> {
  const attempt = await fetchPollSnapshot(row, signal);
  if (signal?.aborted) return { attempt, verdict: NO_CHANGE };
  return { attempt, verdict: await applyPollSnapshot(dbi, row, attempt) };
}
function isTransientPollWriteError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current);) {
    seen.add(current);
    const item = current as { code?: string; cause?: unknown };
    if (['55P03', '40P01', '40001', '57014'].includes(item.code ?? '')) return true;
    current = item.cause;
  }
  return false;
}
async function applyPollSnapshot(dbi: WorkerTx, row: PollRow, attempt: PollAttempt): Promise<PollVerdict> {
    if (!('snap' in attempt)) {
      // An early retry keeps the link due: its untouched last_polled_at puts it
      // at the head of the oldest-due queue on the next tick. See poll-early-retry.
      if (!attempt.retryEarly) {
        await dbi.update(channelPlatformLink).set({ lastPolledAt: new Date() }).where(eq(channelPlatformLink.id, row.link_id));
      }
      return { ...NO_CHANGE, outcome: attempt.outcome };
    }
    const { snap } = attempt;
    let result: Awaited<ReturnType<typeof applyChannelSnapshot>>;
    try {
      // Nested transaction = SAVEPOINT: a data-poisoned snapshot that makes
      // applyChannelSnapshot throw rolls back its partial writes without
      // aborting the outer poll transaction, so the last_polled_at bump below
      // still runs. Without that bump the channel — ordered NULLS FIRST /
      // oldest-first in pickCandidates — would be re-picked at the front of
      // every tick, pinning its link permanently overdue and the sitewide
      // stale banner on. Log loudly and treat it as a no-change failure.
      result = await dbi.transaction((stx) =>
        applyChannelSnapshot(stx, {
          channelId: row.channel_id,
          platform: row.platform,
          channelMeta: snap.channel,
          streams: snap.streams,
        }),
      );
    } catch (err) {
      // Lock/deadlock/serialization/cancellation failures are transient. Leave
      // the due timestamp untouched and roll back the outer ownership phase.
      if (isTransientPollWriteError(err)) throw err;
      log.error('poll: applyChannelSnapshot failed', err, {
        platform: row.platform,
        id: row.platform_channel_id,
      });
      await dbi
        .update(channelPlatformLink)
        .set({ lastPolledAt: new Date() })
        .where(eq(channelPlatformLink.id, row.link_id));
      return { ...NO_CHANGE, outcome: 'write_failed' };
    }

    const newInterval = pickPollIntervalSeconds(result);
    await dbi
      .update(channelPlatformLink)
      .set({
        lastPolledAt: new Date(),
        lastSuccessfulPollAt: new Date(),
        pollIntervalSeconds: newInterval,
      })
      .where(eq(channelPlatformLink.id, row.link_id));

    log.info('poll: ok', {
      platform: row.platform,
      id: row.platform_channel_id,
      streams: snap.streams.length,
      live: result.liveCount,
      scheduled: result.scheduledCount,
      transitions: result.transitions,
      next_in_s: newInterval,
    });
    return {
      covered: result.inserted + result.updated + result.transitions > 0,
      visible: result.visibleChanges > 0,
      outcome: 'success',
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSub event drain
// ─────────────────────────────────────────────────────────────────────────────

export async function drainWebsubEvents(signal?: AbortSignal, store?: PollStore) {
  if (signal?.aborted) return;
  if (store) {
    const result = await store.drain(signal);
    if (result.nudged || result.settled) log.info('websub: draining', result);
    return;
  }
  const dbi = db();
  const orphanCutoff = new Date(Date.now() - WEBSUB_ORPHAN_GRACE_MS);
  const events = await dbi
    .select({
      id: websubEvent.id,
      platform: websubEvent.platform,
      platformChannelId: websubEvent.platformChannelId,
      streamOwnerId: channelPlatformLink.id,
      clipOwnerId: clipChannel.id,
    })
    .from(websubEvent)
    .leftJoin(
      channelPlatformLink,
      and(
        eq(channelPlatformLink.platform, websubEvent.platform),
        eq(channelPlatformLink.platformChannelId, websubEvent.platformChannelId),
      ),
    )
    .leftJoin(
      clipChannel,
      and(
        eq(clipChannel.platform, websubEvent.platform),
        eq(clipChannel.platformChannelId, websubEvent.platformChannelId),
        eq(clipChannel.reviewStatus, 'approved'),
      ),
    )
    .where(
      and(
        isNull(websubEvent.processedAt),
        or(
          // Stream-owned rows belong in this drain. Clip-only rows must stay
          // out: the clip drain retries them until the pushed video reaches
          // RSS, and settling them here was the production race.
          isNotNull(channelPlatformLink.id),
          // Preserve the old orphan cleanup without letting fresh clip-only
          // rows fill this query's limit and starve stream pushes.
          and(
            lt(websubEvent.receivedAt, orphanCutoff),
            isNull(channelPlatformLink.id),
            isNull(clipChannel.id),
          ),
        ),
      ),
    )
    .orderBy(websubEvent.receivedAt)
    .limit(50);
  if (events.length === 0) return;

  const streamChannels = new Set(
    events
      .filter((event) => event.streamOwnerId !== null)
      .map((event) => websubChannelKey(event.platform, event.platformChannelId)),
  );
  const clipChannels = new Set(
    events
      .filter((event) => event.clipOwnerId !== null)
      .map((event) => websubChannelKey(event.platform, event.platformChannelId)),
  );
  const plan = planStreamWebsubDrain(
    partitionWebsubEventsByOwner(events, streamChannels, clipChannels),
  );

  log.info('websub: draining', {
    count: events.length,
    nudged: plan.nudge.length,
    settled: plan.settle.length,
  });

  for (const e of plan.nudge) {
    // Trigger an immediate poll of the channel by clearing last_polled_at.
    await dbi
      .update(channelPlatformLink)
      .set({ lastPolledAt: null })
      .where(
        and(
          eq(channelPlatformLink.platform, e.platform),
          eq(channelPlatformLink.platformChannelId, e.platformChannelId),
        ),
      );
  }

  if (plan.settle.length > 0) {
    await dbi
      .update(websubEvent)
      .set({ processedAt: new Date() })
      .where(
        inArray(
          websubEvent.id,
          plan.settle.map((event) => event.id),
        ),
      );
  }
}
