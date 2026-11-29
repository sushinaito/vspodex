/**
 * Per-stream live chat ingest loop.
 *
 * One instance per active stream. Owns:
 *   1. A masterchat client iterating the `get_live_chat` continuation stream.
 *   2. A StreamAggregator tracking firehose-level counters.
 *   3. A buffer of NewChatEvent rows. The FLUSH_INTERVAL_MS timer writes it
 *      under the flush policy below; EVENT_BATCH_CAP rows force a flush.
 *
 * Lifecycle: returns when the stream ends, the masterchat call surfaces a
 * terminal error, a native flush's commit outcome is unknown, or the
 * AbortSignal aborts. The chat_ingest_state row is always finalized
 * (status='completed' | 'error' | 'skipped') before return. An unknown native
 * flush outcome finalizes it in error together with a durable quarantine, which
 * keeps every automatic native selection from restarting (and resetting) the
 * stream until an operator releases it; see ChatStore.quarantine.
 *
 * Resilience caveat: a worker restart mid-stream loses the in-memory
 * aggregator state. On next reconcile we UPSERT a fresh state row and
 * counters reset — aggregates reflect the most-recent live ingest session,
 * not cumulative across restarts. Documented intentionally; replay backfill
 * covers the historical record on demand.
 */
import {
  Masterchat,
  AccessDeniedError,
  DisabledChatError,
  MembersOnlyError,
  NoPermissionError,
  NoStreamRecordingError,
  UnavailableError,
} from 'masterchat';
import type { Action } from 'masterchat';
import {
  chatEvent,
  chatIngestState,
  eq,
  type ChatIngestMode,
  type NewChatEvent,
} from '@tsukimi/db';
import { db } from '../db';
import { log, sleep } from '../log';
import { StreamAggregator } from './aggregator';
import { createChatFlusher, type ChatFlushPolicy } from './flush';
import { chatFlushStatement } from './persistence';
import { filterAction } from './filter';
import type { RosterCache } from './roster-cache';
import { assertChatStore, ChatStorageOutcomeUnknownError, type ChatStore } from './store';

const FLUSH_INTERVAL_MS = 8_000;
const EVENT_BATCH_CAP = 100;

/**
 * Worker request cadence (R1). The 8 s timer still runs, but writes only when
 * something viewers can see is waiting: paid rows and pinned messages at the
 * next tick, other stored rows within 30 s, the "chat seen" flags on change,
 * and counter-only changes every 5 minutes, all timed on a monotonic clock.
 * Size, crash-cleanup, join and final flushes stay forced. Setting all three
 * delays to 0 restores one write per tick; a hard exit can lose up to the
 * event delay (plus one tick) of non-paid rows instead of one tick.
 */
const URGENT_EVENT_TYPES = new Set(['superchat', 'super_sticker', 'pinned']);
function flushDelayMs(raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? Math.min(600_000, Math.max(0, Math.floor(value))) : fallback;
}
export function chatFlushPolicy(env: NodeJS.ProcessEnv = process.env): ChatFlushPolicy {
  return {
    urgent: row => URGENT_EVENT_TYPES.has(row.eventType),
    urgentMaxDelayMs: flushDelayMs(env.CHAT_URGENT_FLUSH_MAX_DELAY_MS, 0),
    eventMaxDelayMs: flushDelayMs(env.CHAT_EVENT_FLUSH_MAX_DELAY_MS, 30_000),
    heartbeatMs: flushDelayMs(env.CHAT_AGGREGATE_HEARTBEAT_MS, 300_000),
    // The watch page reads these counters only as "greater than zero".
    visible: ({ aggregate: a }) => a.totalMessagesSeen > 0 || a.uniqueChattersSeen > 0 || a.peakMessagesPerMinute > 0,
  };
}

/**
 * How many times we rebuild the masterchat client after a NON-terminal
 * iterate failure before giving up on the stream.
 *
 * masterchat throws out of `iterate()` when it meets a chat action shape it
 * can't parse — in production that's `Unrecognized content type found in
 * parseAddBannerToLiveChatCommand` (a new YouTube banner type), plus
 * `Invalid duration:` and `Cannot read properties of undefined (reading
 * 'length')`. An async generator that has thrown cannot be resumed, so the
 * only way to keep watching a still-live stream is to build a fresh client
 * and re-enter the loop.
 *
 * Before this, one such action ended the session permanently: the pool kept
 * the dead task in its map (so reconcile never resubscribed) and the stream
 * ran to completion with no ingest. Over the 7 days to 2026-07-30 that cost
 * ~19h of blind live chat across 11 streams, with individual gaps of 71–248
 * minutes — every one of them running to the end of the stream.
 */
const MAX_ITERATE_ATTEMPTS = 5;
/**
 * Backoff before rebuilding the client: 2s, 4s, 8s, 16s (±25% jitter).
 * Read per-call rather than at module load so tests can shrink it without
 * depending on import order.
 */
function iterateRetryBaseMs(): number {
  const parsed = parseInt(process.env.CHAT_ITERATE_RETRY_BASE_MS ?? '2000', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2_000;
}

/**
 * Errors that mean "this stream is not ingestable, ever" — retrying with a
 * fresh client cannot help, so they end the session immediately. Everything
 * else (parse crashes, transient network faults) is treated as recoverable.
 */
export function isTerminalIngestError(err: unknown): boolean {
  return (
    err instanceof MembersOnlyError ||
    err instanceof DisabledChatError ||
    err instanceof NoStreamRecordingError ||
    err instanceof UnavailableError ||
    err instanceof AccessDeniedError ||
    err instanceof NoPermissionError
  );
}

export interface IngestStreamOpts {
  store?: ChatStore;
  streamId: string;
  videoId: string;
  /**
   * YouTube channel id (UCxxxx) for the host. Required: we pass it to
   * `new Masterchat(videoId, channelId, {...})` directly so masterchat
   * skips its `fetchMetadataFromWatch` scrape of the /watch HTML page.
   * That endpoint gets YouTube's "Sign in to confirm you're not a bot"
   * challenge on most datacenter IPs (Render, etc.); the InnerTube
   * `/live_chat` endpoint we actually need uses different headers and
   * is far less aggressively gated.
   */
  youtubeChannelId: string;
  actualStartAt: Date | null;
  /** 'live' for in-flight streams, 'replay' for archived backfill. */
  mode: ChatIngestMode;
  rosterCache: RosterCache;
  signal: AbortSignal;
}

export async function ingestStream(opts: IngestStreamOpts): Promise<void> {
  const { streamId, videoId, youtubeChannelId, actualStartAt, mode, rosterCache, signal } = opts;

  const store = opts.store;
  assertChatStore(store);
  if (store && (typeof rosterCache.usesStore !== 'function' || !rosterCache.usesStore(store))) {
    throw new Error('Native chat ingestion requires a roster cache using the same store');
  }
  if (store) await store.active(streamId, mode);
  else await markStateActive(streamId, mode);

  const aggregator = new StreamAggregator();
  let lastEventTs: Date | null = null;
  let mc: Masterchat | null = null;
  // First native flush whose commit outcome is unknown. It ends the session
  // for reconciliation: no later size, periodic or final flush is sent and the
  // client is not rebuilt, so the unconfirmed batch is never resubmitted and
  // no later chat is flushed behind it. (A rebuilt client re-delivers only a bounded
  // overlap — a replay resumes after its last handled page and the aggregator
  // ignores repeats in its recent-action window — so this guards the unknown
  // commit, not the aggregate.)
  // Assigned inside the flush callback, so keep the declared union for narrowing.
  let unknownOutcome = null as ChatStorageOutcomeUnknownError | null;
  // Started when the outcome is first unknown, joined before returning; it
  // resolves to the record failure, if any (the store still holds the stream).
  let quarantined: Promise<unknown> | null = null;
  const flusher = createChatFlusher(
    () => ({ aggregate: aggregator.snapshot(), lastEventTs }),
    async (rows, state) => {
      if (!store) {
        await db().execute(chatFlushStatement(db(), streamId, rows, state));
        return;
      }
      if (unknownOutcome) throw unknownOutcome;
      try {
        await store.flush(streamId, rows, state);
      } catch (err) {
        if (err instanceof ChatStorageOutcomeUnknownError) {
          unknownOutcome = err;
          quarantined = store.quarantine(streamId, err.message).then(() => null, (failure: unknown) => failure ?? err);
        }
        throw err;
      }
    },
    EVENT_BATCH_CAP,
    chatFlushPolicy(),
  );
  const flushOnce = () => flusher.flush();
  const flushTimer = setInterval(() => {
    void flusher.tick().catch((err) => log.error('chat.ingest: periodic flush failed', err, { streamId }));
  }, FLUSH_INTERVAL_MS);
  const abortListener = () => { mc?.stop(); };
  signal.addEventListener('abort', abortListener, { once: true });

  try {
    // Rebuild-and-resume loop. A clean exit from `iterate()` means the chat
    // ended, so we break. A non-terminal throw means masterchat choked on one
    // action — flush what we have, build a fresh client, and pick the stream
    // back up (we lose the actions during the gap, not the rest of the
    // stream). `attempt` only advances on failure, so a long healthy stream
    // never exhausts its retry budget.
    //
    // A replay resumes from the continuation after the last fully handled
    // page; restarting it re-read the whole archive into the same aggregator.
    // A live rebuild still starts from a fresh reload token, as masterchat's
    // own recovery does, and its first response is a backlog of recent chat.
    // Either way the new client re-delivers a bounded overlap, which the
    // aggregator's recent-action window absorbs (and the (stream_id,
    // action_id) constraint absorbs for chat_event rows).
    let attempt = 0;
    let fatal: unknown = null;
    let replayResumeToken: string | undefined;
    for (;;) {
      // A flush during the retry backoff may have left an unknown outcome.
      if (unknownOutcome) {
        fatal = unknownOutcome;
        break;
      }
      try {
        // Construct directly (no .init()) so masterchat doesn't scrape
        // /watch — see IngestStreamOpts.youtubeChannelId for the why.
        // mc.isLive is undefined when we skip populateMetadata; the iterate
        // loop will just yield zero actions and end quickly if the stream
        // turns out to not be live, which is fine.
        mc = new Masterchat(videoId, youtubeChannelId, { mode });

        for await (const response of mc.iterate({ continuation: replayResumeToken })) {
          if (signal.aborted) break;
          // A periodic flush may have left an unknown outcome behind.
          if (unknownOutcome) throw unknownOutcome;
          if (response.parseErrors) {
            log.warn('chat.ingest: malformed actions isolated', { streamId, count: response.parseErrors });
          }
          const actions: Action[] = response.actions ?? [];
          for (const action of actions) {
            aggregator.observe(action);
            if ('timestamp' in action && action.timestamp instanceof Date) {
              lastEventTs = action.timestamp;
            }
            const ev = filterAction(action, {
              streamId,
              actualStartAt,
              lookupRosterChannel: (id) => rosterCache.lookup(id),
            });
            if (ev) {
              flusher.add(ev);
              if (flusher.size >= EVENT_BATCH_CAP) {
                await flushOnce();
              }
            }
          }
          if (mode === 'replay' && response.continuation) {
            replayResumeToken = response.continuation.token;
          }
        }
        // Iterator completed without throwing — chat is over.
        break;
      } catch (err) {
        // Our own teardown raced the iterator; not a failure.
        if (signal.aborted) break;
        // Never resubmit an unknown native commit or read past it.
        if (unknownOutcome || isTerminalIngestError(err)) {
          fatal = unknownOutcome ?? err;
          break;
        }
        // Don't lose the events already buffered behind the crash.
        await flushOnce().catch(() => undefined);
        // That cleanup flush may itself be the first unknown outcome: never
        // sleep and rebuild over it.
        if (unknownOutcome) {
          fatal = unknownOutcome;
          break;
        }
        try {
          mc?.stop();
        } catch {
          // ignore — we're replacing the client anyway
        }
        attempt += 1;
        if (attempt >= MAX_ITERATE_ATTEMPTS) {
          fatal = err;
          break;
        }
        const base = iterateRetryBaseMs() * Math.pow(2, attempt - 1);
        const jittered = base * (0.75 + Math.random() * 0.5);
        log.warn('chat.ingest: iterate crashed, rebuilding client', {
          streamId,
          videoId,
          attempt,
          maxAttempts: MAX_ITERATE_ATTEMPTS,
          retryInMs: Math.round(jittered),
          error: err instanceof Error ? err.message : String(err),
        });
        await sleep(jittered, signal);
        if (signal.aborted) break;
      }
    }
    clearInterval(flushTimer);
    if (fatal !== null) throw fatal;
    if (unknownOutcome) throw unknownOutcome;

    await flushOnce();
    if (store) await store.finish(streamId, 'completed');
    else await markStateCompleted(streamId);
  } catch (err) {
    clearInterval(flushTimer);
    // Join any pending flush before transitioning state. Never after an
    // unknown outcome; and the join itself may produce the first one.
    let joinFailure: { error: unknown } | null = null;
    if (!unknownOutcome) {
      try {
        await flushOnce();
      } catch (flushError) {
        joinFailure = { error: flushError };
      }
    }
    if (unknownOutcome) {
      // Stop for reconciliation, like any other fatal error, but without the
      // join flush: the unconfirmed batch is never resubmitted. The quarantine
      // record also finishes the state row in error, in the same batch.
      const failure = await quarantined;
      if (failure) {
        log.error('chat.ingest: quarantine not recorded durably; stream held in memory and retried each reconcile', failure, { streamId });
      }
      log.error('chat.ingest: unknown commit outcome; stream quarantined until an operator releases it', unknownOutcome, {
        streamId, pending: flusher.size, durable: !failure,
        inspect: 'tsukimi-worker chat-quarantine --stream-id ' + streamId,
      });
      return;
    }
    if (joinFailure) {
      // Do not label a terminal provider error "skipped" when persistence failed.
      if (store) await store.finish(streamId, 'error', 'Final chat flush failed; buffered events unconfirmed');
      else await markStateError(streamId, 'Final chat flush failed; buffered events unconfirmed');
      log.error('chat.ingest: final flush failed', joinFailure.error, { streamId, pending: flusher.size });
      return;
    }

    if (
      err instanceof MembersOnlyError ||
      err instanceof DisabledChatError ||
      err instanceof NoStreamRecordingError
    ) {
      if (store) await store.finish(streamId, 'skipped', err.message);
      else await markStateSkipped(streamId, err.message);
      log.info('chat.ingest: skipped', { streamId, reason: err.message });
    } else if (
      err instanceof UnavailableError ||
      err instanceof AccessDeniedError ||
      err instanceof NoPermissionError
    ) {
      // NoPermissionError = YouTube 403 (video privated / server-side denial).
      // Terminal and un-ingestable, like Unavailable/AccessDenied — mark it
      // 'skipped' rather than 'error', so a permanent 403 isn't logged at error
      // level and conflated with a real ingest failure.
      if (store) await store.finish(streamId, 'skipped', err.message);
      else await markStateSkipped(streamId, err.message);
      log.warn('chat.ingest: unavailable/permission-denied', { streamId, reason: err.message });
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      if (store) await store.finish(streamId, 'error', msg);
      else await markStateError(streamId, msg);
      log.error('chat.ingest: error', err, { streamId });
    }
  } finally {
    clearInterval(flushTimer);
    signal.removeEventListener('abort', abortListener);
    try {
      mc?.stop();
    } catch {
      // ignore
    }
  }
}

/** Exported for the freechat sweep, which shares the same dedup contract. */
export async function persistEvents(rows: NewChatEvent[], store?: ChatStore): Promise<number> {
  assertChatStore(store);
  if (store) return store.persistEvents(rows);
  if (rows.length === 0) return 0;
  // ON CONFLICT (stream_id, action_id) DO NOTHING — idempotent re-ingest.
  const result = await db()
    .insert(chatEvent)
    .values(rows)
    .onConflictDoNothing({ target: [chatEvent.streamId, chatEvent.actionId] })
    .returning({ id: chatEvent.id });
  return result.length;
}

async function markStateActive(streamId: string, mode: ChatIngestMode): Promise<void> {
  await db()
    .insert(chatIngestState)
    .values({
      streamId,
      mode,
      status: 'active',
      // Reset counters at session start. Aggregates are per-session, not
      // cumulative across worker restarts — see file-level caveat.
      totalMessagesSeen: 0,
      uniqueChattersSeen: 0,
      peakMessagesPerMinute: 0,
      scTotalsByCurrency: {},
      eventsPersisted: 0,
      startedAt: new Date(),
      endedAt: null,
      errorMessage: null,
    })
    .onConflictDoUpdate({
      target: chatIngestState.streamId,
      set: {
        mode,
        status: 'active',
        totalMessagesSeen: 0,
        uniqueChattersSeen: 0,
        peakMessagesPerMinute: 0,
        scTotalsByCurrency: {},
        eventsPersisted: 0,
        startedAt: new Date(),
        endedAt: null,
        errorMessage: null,
        updatedAt: new Date(),
      },
    });
}

async function markStateCompleted(streamId: string): Promise<void> {
  await db()
    .update(chatIngestState)
    .set({ status: 'completed', endedAt: new Date(), updatedAt: new Date() })
    .where(eq(chatIngestState.streamId, streamId));
}

async function markStateSkipped(streamId: string, reason: string): Promise<void> {
  await db()
    .update(chatIngestState)
    .set({
      status: 'skipped',
      endedAt: new Date(),
      errorMessage: reason,
      updatedAt: new Date(),
    })
    .where(eq(chatIngestState.streamId, streamId));
}

async function markStateError(streamId: string, msg: string): Promise<void> {
  await db()
    .update(chatIngestState)
    .set({
      status: 'error',
      endedAt: new Date(),
      errorMessage: msg.slice(0, 500),
      updatedAt: new Date(),
    })
    .where(eq(chatIngestState.streamId, streamId));
}
