import { externalLiveEnabled } from '@tsukimi/db';
import type { NativeClassifierRuntime } from './runtime-store';
import { db, type WorkerDb } from '../db';
import { log } from '../log';
import {
  classifyBlockCache,
  classifyAttemptCache,
} from '../classify-block-cache';
import { modelExhaustionRegistry } from '../model-exhaustion';
import { classifyStreamWithLLM, isModelPaused } from '../llm-classify-stream';
import {
  isHostOwnHandle,
  shouldDropCollaboratorName,
} from '../collaborator-filters';
import {
  extractExternalStreamers,
  type HostContext,
} from '../extract-external-streamers';
import {
  sweepCollabOverlapEvents,
} from '../group-events';
import {
  MAX_EXTERNALS_PER_STREAM,
  fetchAndUpsertExternalStream,
  takeExternalSlots,
} from '../external-stream-fetch';
import { linkReverseMentions } from '../link-reverse-mentions';
import { refreshExternalStreamsForLiveHosts } from '../refresh-external-streams';
import { pickAttemptModel, pickCandidates } from './candidates';
import { createClassifierAdmission, type AdmitClassifierRequest, type RequestAdmission } from './request-budget';
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL,
  classifierKeys,
  hasKeyFor,
  primaryKeyName,
  type ClassifierKeys,
} from './models';
import {
  ensureGuardTables,
  flushGuardWrites,
  hydrateGuards,
  installExhaustionPersister,
  persistClassifyBlock,
  trackGuardWrite,
} from './guards';
import { fetchThumbnail, loadRoster, loadHostHandles, discoverExternalCollaborator } from './external';
import { writeStreamClassification } from './write';

const DEFAULT_BATCH = 20;
// External discovery and event grouping retain their three-minute cadence.
// Mention matching has its own bounded lane and text admission budget.
// State is process-local; a restart allows an immediate maintenance pass.
const SWEEP_INTERVAL_MS = parseInt(process.env.STREAM_SWEEP_INTERVAL_MS ?? '180000', 10);
let lastSweepStartedAt = 0;
const nativeSweepStartedAt = new WeakMap<NativeClassifierRuntime, number>();
type ClassifierDb = WorkerDb | NativeClassifierRuntime;
const isNativeRuntime = (value: ClassifierDb): value is NativeClassifierRuntime =>
  'classifierStorage' in value && value.classifierStorage === 'd1';
function requireNativeLiveMode(): void {
  if (!externalLiveEnabled()) throw new Error('Native classifier requires permanent live destinations');
}

/** Pure throttle predicate, exported for tests. */
export function sweepDue(nowMs: number, lastSweepMs: number, intervalMs: number): boolean {
  return nowMs - lastSweepMs >= intervalMs;
}
// Model defaults and their API keys live in ./models (Claude Haiku 5.5
// primary, Gemini Flash-Lite fallback since 2026-11-21).
export { DEFAULT_MODEL };

export interface ClassifyTickArgs {
  /** Explicit opt-in; the deployed/default worker continues to use PostgreSQL. */
  storage?: NativeClassifierRuntime;
  signal?: AbortSignal;
  batch?: number;
  model?: string;
  /** The daemon owns maintenance independently of slow model requests. */
  maintenanceExternallyOwned?: boolean;
}

export interface ClassifyTickResult {
  picked: number;
  classified: number;
  skipped: number;
  /**
   * Of `skipped`: streams left when the tick deferred the rest of its batch
   * for an expected daily cap: our request ledger's daily budget, or every
   * model exhausted for the Pacific day. Not a failure; no cooldown is armed.
   */
  deferred: number;
  /**
   * Of `skipped`: streams left when the tick deferred the rest of its batch for
   * any other reason: a model paused by an account, billing, auth or key
   * failure (ACCOUNT_PAUSE_MS, the Nov 18 402 case) or a provider retry-after,
   * or a request ledger that could not be read. A failure; no cooldown is armed.
   */
  deferredByFailure: number;
  /** Of `skipped`: streams a safety filter refused (durably blocked, not retried). */
  blocked: number;
  collaboratorsLinked: number;
  collaboratorsPending: number;
  externalStreamersDiscovered: number;
  externalCollaboratorsLinked: number;
  eventsCreated: number;
  eventsJoined: number;
  /**
   * Streams grouped by the post-classify collab-overlap sweep — pair-wise
   * orphan detection that the per-stream `tryAttachStreamToExistingEvent`
   * can't see (when neither side has an event yet, e.g. a new duo). Counts
   * each newly-attached `stream_event_stream` row, so a single new event
   * with 2 streams shows as 2.
   */
  sweepGrouped: number;
  /**
   * Implicit `stream_collaborator` rows inserted by the reverse-mention
   * pass — concurrent streams that name THIS host in their own
   * title/description. Lets empty-description hosts (boilerplate-only
   * channels) ride collab event grouping + chip strip via partner mentions.
   */
  reverseMentionsLinked: number;
  /**
   * Reverse-mention rows DELETED this tick because the current
   * `link-reverse-mentions.ts` heuristic (post-roster-footer gate) no
   * longer writes them. Self-heal of phantoms from prior ticks.
   */
  reverseMentionsUnlinked: number;
  /**
   * Orphan streams the reverse-mention pass attached to an existing event
   * because the mentioner is already in that event. Lower-threshold path
   * vs. `sweepGrouped` (which needs ≥2 shared collab channels).
   */
  reverseMentionEventsAttached: number;
  /**
   * External talents the live-host refresh sweep re-resolved this tick
   * (`refresh-external-streams.ts`): approved externals chipped on a LIVE
   * host whose temp watch page is missing, `ended`, or `scheduled`-past-
   * start. Closes the one-shot gap — the classify-time spawn ran once, and
   * a partner who starts late otherwise never gets a page.
   */
  externalStreamsRefreshAttempted: number;
  /** Of those, how many produced a created/updated `external_stream` row. */
  externalStreamsRefreshed: number;
}

const EMPTY_RESULT: ClassifyTickResult = {
  picked: 0,
  classified: 0,
  skipped: 0,
  deferred: 0,
  deferredByFailure: 0,
  blocked: 0,
  collaboratorsLinked: 0,
  collaboratorsPending: 0,
  externalStreamersDiscovered: 0,
  externalCollaboratorsLinked: 0,
  eventsCreated: 0,
  eventsJoined: 0,
  sweepGrouped: 0,
  reverseMentionsLinked: 0,
  reverseMentionsUnlinked: 0,
  reverseMentionEventsAttached: 0,
  externalStreamsRefreshAttempted: 0,
  externalStreamsRefreshed: 0,
};

export async function classifyStreamsTick(
  args: ClassifyTickArgs = {},
): Promise<ClassifyTickResult> {
  if (process.env.STREAM_CLASSIFY_ENABLED !== 'true' || args.signal?.aborted) {
    return EMPTY_RESULT;
  }
  const keys = classifierKeys();
  const model = args.model ?? DEFAULT_MODEL;
  if (!hasKeyFor(model, keys)) {
    log.warn('classify: no API key for the primary model, skipping', { model, key: primaryKeyName(model) });
    return EMPTY_RESULT;
  }

  if (!args.storage) return runClassifyTick(db(), keys, args);
  requireNativeLiveMode();
  try {
    return await runClassifyTick(args.storage, keys, args);
  } finally {
    // Native queue writes are finite database commands, not provider discovery.
    // Settle them on normal, canceled and exceptional exits before shutdown.
    await flushGuardWrites();
    await args.storage.drainDemandWrites();
  }
}

async function runClassifyTick(
  dbi: ClassifierDb,
  keys: ClassifierKeys,
  args: ClassifyTickArgs,
): Promise<ClassifyTickResult> {
  const batch = args.batch ?? DEFAULT_BATCH;
  const model = args.model ?? DEFAULT_MODEL;
  const admitModel = createClassifierAdmission(dbi, model, DEFAULT_FALLBACK_MODEL);
  // Each model's latest admission refusal in this tick, so a batch deferral
  // can tell our ledger's daily cap (expected) from an unreadable ledger.
  const refusals = new Map<string, Extract<RequestAdmission, { admitted: false }>['reason']>();
  const admitRequest: AdmitClassifierRequest = async (m) => {
    const admission = await admitModel(m);
    if (admission.admitted) refusals.delete(m);
    else refusals.set(m, admission.reason);
    return admission;
  };
  const configuredModels = [...new Set([model, DEFAULT_FALLBACK_MODEL].filter(Boolean))];
  // Expected only while every configured model is held by a daily cap and none
  // is paused: an account or billing pause must read as a failure on /monitor.
  const dailyCapsOnly = () => configuredModels.every((m) => !isModelPaused(m)
    && (modelExhaustionRegistry.isExhausted(m) || refusals.get(m) === 'daily_budget'));

  // Cross-process guards (migration 0033). Both are no-ops when the tables
  // haven't been applied yet — see the section comment on `ensureGuardTables`.
  installExhaustionPersister(dbi);
  const guards = await ensureGuardTables(dbi);
  await hydrateGuards(dbi, guards);

  // `hydrateGuards` above has already seeded the registry from
  // `llm_model_exhaustion`, so this reads today's real state across processes
  // and not just this one's.
  const attemptModel = pickAttemptModel(model, DEFAULT_FALLBACK_MODEL, (m) =>
    modelExhaustionRegistry.isExhausted(m),
  );
  const selectionNow = Date.now();
  const rawCandidates = await pickCandidates(dbi, batch, attemptModel, guards.block, [
    ...classifyBlockCache.blockedIds(),
    ...classifyAttemptCache.coolingDownIds(selectionNow),
  ]);
  // Drop any stream the Gemini safety filter already rejected. The durable
  // half of this guard is in the query above (`stream_classify_block`); this
  // in-memory pass is the fast path for blocks recorded during THIS run, and
  // the only guard at all when the 0033 tables aren't applied yet.
  //
  // Also drop streams that transiently failed recently and are still inside
  // their cooldown window (HTTP error, daily-quota 429, parse, schema). LIFO
  // `pickCandidates` ordering means a handful of newest-but-failing rows
  // would otherwise be re-picked every tick, burning quota and starving the
  // long tail. The cooldown is time-bounded and process-local, so a
  // recovered stream re-enters the pool on its own and a deploy clears all
  // cooldowns. (Ordering of pickCandidates is intentionally left unchanged.)
  let preFilterBlocked = 0;
  let preFilterCooldown = 0;
  const candidates = rawCandidates.filter((c: { id: string }) => {
    if (classifyBlockCache.isBlocked(c.id)) {
      preFilterBlocked += 1;
      return false;
    }
    if (classifyAttemptCache.isCoolingDown(c.id)) {
      preFilterCooldown += 1;
      return false;
    }
    return true;
  });
  if (preFilterBlocked > 0 || preFilterCooldown > 0) {
    log.info('classify: pre-filter skipped', {
      blocked: preFilterBlocked,
      coolingDown: preFilterCooldown,
      blockCacheSize: classifyBlockCache.size(),
      attemptCacheSize: classifyAttemptCache.size(),
    });
  }

  const result: ClassifyTickResult = { ...EMPTY_RESULT, picked: candidates.length };
  // Standalone CLI calls still repair links; the daemon dispatches this lane
  // independently so a pending model batch cannot hold it up.
  if (!args.maintenanceExternallyOwned) {
    try {
      const reverse = await linkReverseMentions(dbi);
      result.reverseMentionsLinked = reverse.linked;
      result.reverseMentionsUnlinked = reverse.unlinked;
      result.reverseMentionEventsAttached = reverse.eventsAttached;
    } catch (err) {
      log.warn('classify: mention repair failed', { error: String(err) });
    }
  }

  // Skip the LLM loop on empty-candidate ticks but still run the
  // external refresh + collab-overlap sweeps below — those need to fire
  // on every tick so a quiet classifier queue (no NEW streams) doesn't
  // freeze the chip strip on already-classified empty-description hosts
  // whose teammates just came online with mentions.
  if (candidates.length === 0) {
    if (!args.maintenanceExternallyOwned) await runPostLoopSweeps(dbi, result, args.signal);
    return result;
  }

  const { roster, rosterHandles, externals } = await loadRoster(dbi);

  for (const c of candidates) {
    if (args.signal?.aborted) break;

    // The stream's own text, used by two passes below: the external-URL
    // regex extractor, and the auto-approve textual-support gate on
    // LLM-extracted collaborator names.
    const haystack = `${c.title}\n${c.description ?? ''}`;

    // External URL discovery is independent of the LLM call — it's pure
    // regex over title+description. Run it FIRST, in its own transaction,
    // so a transient LLM failure (503, parse error) doesn't lose the
    // externals on this tick. Ground-truth verification surfaced this:
    // 5/6 streams classified end-to-end on the first try, but 1 failed
    // its LLM call and lost its `aizawaema_sub` extraction until retry.
    //
    // Idempotent — partial-unique indexes on (lower(platform_handle)) /
    // (lower(platform_channel_id)) dedupe across re-runs, and the
    // stream_collaborator row uses ON CONFLICT DO NOTHING on
    // (stream_id, raw_name).
    const approvedExternalIds: string[] = [];
    try {
      // Pass the host slug + display-name aliases so an `@AizawaEma_sub`
      // mention in the host's own description gets filtered before it can
      // create a bogus external_streamer row. The display name itself often
      // includes the romanised stem (`藍沢エマ / Aizawa Ema` → `aizawaema`).
      const hostContext: HostContext = {
        slug: c.hostSlug,
        extraTokens: c.hostName ? [c.hostName] : null,
      };
      const externals = extractExternalStreamers(haystack, rosterHandles, hostContext);
      if (externals.length > 0) {
        // Each external is upserted in its OWN transaction so that one row
        // failing — e.g. a cross-lane external_streamer_raw_name_unique
        // collision when an admin edited a streamer's handle but left raw_name
        // intact — rolls back only that row, not every other collaborator
        // discovered on this stream. The whole pass remains non-fatal (the LLM
        // pass below still runs regardless).
        for (const ext of externals) {
          try {
            const discovery=await discoverExternalCollaborator(dbi,ext,c.id);
            if(discovery.firstSeenStreamId===c.id)result.externalStreamersDiscovered+=1;
            if(discovery.linked)result.externalCollaboratorsLinked+=1;
            if(discovery.approved)approvedExternalIds.push(discovery.id);
          } catch (err) {
            // One external collided/failed; skip it and keep the rest.
            log.warn('classify: external upsert skipped', {
              streamId: c.id,
              rawName: ext.rawName,
              error: String(err),
            });
          }
        }
      }
    } catch (err) {
      log.warn('classify: external streamer pass failed', { streamId: c.id, error: String(err) });
      // Non-fatal — the LLM pass below still runs.
    }

    // Fire-and-forget temp watch page creation. Runs OUTSIDE the
    // transaction so a slow YouTube call doesn't hold the row lock, and
    // OUTSIDE the loop so individual failures don't abort the tick.
    // Errors are logged inside the helper — we don't await rejections.
    //
    // Per-stream budget, shared with the LLM-linked pass after the
    // classification transaction: a group event names a dozen-plus
    // participants, and each materialisation is a platform snapshot call
    // (~3 YouTube units) plus an external_stream row.
    const externalSlots = new Set<string>();
    const urlPassSlots = takeExternalSlots(approvedExternalIds, externalSlots);
    if (urlPassSlots.dropped > 0) {
      log.info('classify: external materialisation capped', {
        streamId: c.id,
        pass: 'url',
        dropped: urlPassSlots.dropped,
        max: MAX_EXTERNALS_PER_STREAM,
      });
    }
    for (const exId of urlPassSlots.ids) {
      void fetchAndUpsertExternalStream(exId, c.id, { signal: args.signal, liveQueue: args.storage }).catch((err) =>
        log.warn('classify: temp watch page spawn failed', { externalStreamerId: exId, error: String(err) }),
      );
    }

    const thumbnail = await fetchThumbnail(c.thumbnailUrl);

    // Host's platform handles (X / Twitter / YouTube / Twitch @-handles)
    // surface in two places: (1) folded into the LLM prompt so the model
    // can recognize self-references in the description and exclude them
    // from the collaborator list, and (2) used as a belt-and-suspenders
    // filter inside the collaborator loop below. Pre-fetched once here
    // (outside the LLM tx) so both paths use the same data and we don't
    // double-query.
    const hostHandles = await loadHostHandles(dbi,c.channelId);

    const llmOutcome = await classifyStreamWithLLM(
      {
        title: c.title,
        description: c.description,
        gameNameRaw: c.gameNameRaw,
        scheduledStartAt: c.scheduledStartAt,
        hostChannelId: c.channelId,
        hostDisplayName: c.hostName,
        hostPlatformHandles: Array.from(hostHandles),
        roster,
        externals,
        thumbnail: thumbnail ?? undefined,
      },
      {
        ...keys,
        model,
        fallbackModel: DEFAULT_FALLBACK_MODEL || undefined,
        signal: args.signal,
        admitRequest,
      },
    );

    if (llmOutcome.result === null) {
      if (llmOutcome.retryAt) {
        const expected = dailyCapsOnly();
        log.info('classify: request deferred, pausing batch', {
          retryAt: llmOutcome.retryAt,
          cause: expected ? 'daily-cap' : 'failure',
        });
        const remaining = candidates.length - candidates.indexOf(c);
        result.skipped += remaining;
        if (expected) result.deferred += remaining;
        else result.deferredByFailure += remaining;
        break;
      }
      // All configured models are daily-exhausted: no HTTP request was
      // made for this stream. Stop the whole batch here — every remaining
      // candidate would hit the same global wall. Crucially, do NOT arm
      // the per-stream cooldown: the cause is global (model bucket empty),
      // not stream-specific, so these streams should retry promptly once a
      // model's quota resets at the next Pacific midnight rather than being
      // double-suppressed for 30 minutes.
      if (llmOutcome.allExhausted) {
        log.warn('classify: all models daily-exhausted, skipping', {
          resetAt: modelExhaustionRegistry.resetAtFor([model, DEFAULT_FALLBACK_MODEL]),
          remainingInBatch: candidates.length - candidates.indexOf(c),
        });
        const remaining = candidates.length - candidates.indexOf(c);
        result.skipped += remaining;
        result.deferred += remaining;
        break;
      }
      // Cache safety-filter blocks so we stop re-attempting the same
      // prompt every tick. `pickCandidates` selects any stream without
      // a `stream_classification` row, so without this the worker
      // burned Gemini quota looping forever on PROHIBITED_CONTENT rows
      // (see prod log pattern:
      //   classify: LLM returned no content — body.promptFeedback.blockReason = PROHIBITED_CONTENT
      // ). Other failure modes (HTTP, parse, schema, fetch threw)
      // remain retryable on the next tick.
      if (llmOutcome.blocked) {
        result.blocked += 1;
        classifyBlockCache.markBlocked(c.id, 'PROHIBITED_CONTENT');
        // Durable half of the same guard: without a row here, the next cron
        // process (a fresh one every 30 min) re-picks this stream, re-sends
        // the identical prompt, and gets the identical block — 48 wasted
        // requests/day against a 500 RPD ceiling. Flushed before the tick
        // returns; see `flushGuardWrites`.
        //
        // Attribute the row to `blockedModel` — the model that actually
        // refused — never to `model` unconditionally. A block is NOT
        // guaranteed to come from the primary: whenever the primary returns a
        // non-blocked null (exhausted bucket, 5xx after retries, fetch threw,
        // unparseable body) classifyStreamWithLLM falls through to the
        // fallback, and it is the fallback's safety filter that refuses. The
        // row is keyed (stream_id, model) precisely so a model swap re-opens
        // the block — a prompt one safety classifier refuses is routinely
        // accepted by the next — so filing gemma's refusal under gemini's name
        // would hide a perfectly classifiable stream from gemini for the whole
        // 30-day lease. The `?? model` is a belt-and-braces default that only
        // fires if a future return path sets `blocked` without the model.
        trackGuardWrite(
          persistClassifyBlock(dbi, c.id, llmOutcome.blockedModel ?? model, 'PROHIBITED_CONTENT'),
        );
      } else {
        // Transient failure (HTTP error, daily-quota 429, parse, schema,
        // fetch threw). Arm a cooldown so this stream is deprioritised for a
        // window instead of being re-picked every tick by the LIFO
        // candidate query. The cooldown is time-bounded and process-local —
        // the stream re-enters the pool once it elapses, and any deploy
        // clears it — so a stream that 429s today still classifies tomorrow.
        const entry = classifyAttemptCache.markAttempted(c.id);
        log.debug('classify: armed cooldown after transient failure', {
          streamId: c.id,
          attempts: entry.attempts,
        });
      }
      result.skipped += 1;
      continue;
    }
    const classification = llmOutcome.result;

    // Collected inside the LLM transaction below, fired AFTER it commits.
    // See the longer comment on the push site (in the collaborator loop).
    const llmLinkedExternalIds: string[] = [];

    try {
      const saved = await writeStreamClassification(dbi, {
        candidate:c, classification, usedModel:llmOutcome.usedModel, hostHandles,
      });
      result.collaboratorsLinked += saved.collaboratorsLinked;
      result.collaboratorsPending += saved.collaboratorsPending;
      result.externalCollaboratorsLinked += saved.externalCollaboratorsLinked;
      result.eventsCreated += saved.eventsCreated;
      result.eventsJoined += saved.eventsJoined;
      llmLinkedExternalIds.push(...saved.externalIds);
      result.classified += 1;

      // Fire-and-forget temp-watch-page spawn for talents the LLM linked
      // to an existing approved external_streamer. Runs AFTER the
      // transaction so we don't kick off a YouTube call for a write the
      // transaction is about to roll back. Errors are logged inside the
      // helper; we don't await rejections.
      //
      // Same per-stream slot set the URL pass seeded above: dedupes a talent
      // mentioned BOTH as a URL and as a bare name in one description
      // (fetchAndUpsertExternalStream is idempotent anyway, but skipping the
      // redundant call is cheaper) and keeps the two passes inside one
      // MAX_EXTERNALS_PER_STREAM budget.
      const llmPassSlots = takeExternalSlots(llmLinkedExternalIds, externalSlots);
      if (llmPassSlots.dropped > 0) {
        log.info('classify: external materialisation capped', {
          streamId: c.id,
          pass: 'llm',
          dropped: llmPassSlots.dropped,
          max: MAX_EXTERNALS_PER_STREAM,
        });
      }
      for (const exId of llmPassSlots.ids) {
        void fetchAndUpsertExternalStream(exId, c.id, { signal: args.signal, liveQueue: args.storage }).catch((err) =>
          log.warn('classify: temp watch page spawn failed (llm-linked)', {
            externalStreamerId: exId,
            error: String(err),
          }),
        );
      }
    } catch (err) {
      log.error('classify: write failed', err, { streamId: c.id });
      result.skipped += 1;
    }
  }

  if (!args.maintenanceExternallyOwned) await runPostLoopSweeps(dbi, result, args.signal);

  // Land the fire-and-forget guard writes before returning — the CLI's parent
  // `timeout --signal=INT` can kill the process the moment the run loop ends.
  await flushGuardWrites();

  log.info('classify: tick done', { ...result });
  return result;
}

/** External discovery and event grouping also run on empty classifier ticks.
 * The daemon owns a separate single-flight lane; standalone calls use this
 * shared throttle after classification. Provider cooldowns remain unchanged.
 */
async function runPostLoopSweeps(
  dbi: ClassifierDb,
  result: ClassifyTickResult,
  signal?: AbortSignal,
): Promise<void> {
  const now = Date.now();
  const native = isNativeRuntime(dbi);
  if (native) requireNativeLiveMode();
  const previous = native ? nativeSweepStartedAt.get(dbi) ?? 0 : lastSweepStartedAt;
  if (!sweepDue(now, previous, SWEEP_INTERVAL_MS)) {
    return;
  }
  if (native) nativeSweepStartedAt.set(dbi, now);
  else lastSweepStartedAt = now;
  // External temp-page refresh — for every approved external talent chipped
  // on a currently-LIVE host, re-resolve their current broadcast when the
  // temp watch page is missing, `ended`, or `scheduled`-past-start. The
  // classify-time spawn is one-shot (a stream is classified exactly once),
  // so without this a partner who goes live after the host was classified
  // keeps an off-site chip (or yesterday's VOD) for the whole collab. The
  // helper enforces its own 20-min per-talent cooldown and per-pass cap;
  // YouTube calls stay behind the quota gate inside the fetch.
  try {
    // Permanent destinations use the independent external-live drain. The
    // legacy refresh helper is already a no-op in this mode; a native runtime
    // must never enter its PostgreSQL-only legacy branch.
    if (!native) {
      const refresh = await refreshExternalStreamsForLiveHosts(dbi, { signal });
      result.externalStreamsRefreshAttempted = refresh.attempted;
      result.externalStreamsRefreshed = refresh.refreshed;
    }
  } catch (err) {
    log.warn('classify: external refresh sweep failed', { error: String(err) });
  }

  // Collab-overlap sweep — pair-wise orphan detection across all
  // ungrouped live/scheduled streams. Catches the case the per-stream
  // `tryAttachStreamToExistingEvent` above structurally can't see: two
  // new POVs of the same collab, each chip-naming the other, with no
  // event existing yet on either side. Without this the duo stays
  // ungrouped indefinitely (originally CLI-only via `detect-events`),
  // which surfaced when Juno × Narin's same-time LoL POVs both rendered
  // with channel-page chips instead of internal /watch/... + SOON.
  //
  // Cheap on the daemon's poll cadence — full sweep against ~50
  // ungrouped streams takes <1s end-to-end. Wrapped in try/catch so a
  // transient failure (DB hiccup) doesn't fail the tick that already
  // succeeded for classifications + per-stream grouping; next tick
  // retries.
  try {
    result.sweepGrouped = await sweepCollabOverlapEvents(dbi);
  } catch (err) {
    log.warn('classify: collab-overlap sweep failed', { error: String(err) });
  }
}

/** Independent maintenance; keeps the existing provider/grouping cadence. */
export async function refreshCollaboratorMaintenance(
  signal?: AbortSignal,
  storage?: NativeClassifierRuntime,
): Promise<void> {
  if (process.env.STREAM_CLASSIFY_ENABLED !== 'true' || signal?.aborted) return;
  if (storage) requireNativeLiveMode();
  await runPostLoopSweeps(storage ?? db(), { ...EMPTY_RESULT }, signal);
}
