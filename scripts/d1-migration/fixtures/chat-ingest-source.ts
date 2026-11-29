/**
 * Per-stream live chat ingest loop.
 *
 * One instance per active stream. Owns:
 *   1. A masterchat client iterating the `get_live_chat` continuation stream.
 *   2. A StreamAggregator tracking firehose-level counters.
 *   3. A buffer of NewChatEvent rows flushed every FLUSH_INTERVAL_MS or when
 *      the buffer hits EVENT_BATCH_CAP.
 *
 * Lifecycle: returns when the stream ends, the masterchat call surfaces a
 * terminal error, or the AbortSignal aborts. The chat_ingest_state row is
 * always finalized (status='completed' | 'error' | 'skipped') before return.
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
import { createChatFlusher } from './flush';
import { chatFlushStatement } from './persistence';
import { filterAction } from './filter';
import type { RosterCache } from './roster-cache';

const FLUSH_INTERVAL_MS = 8_000;
const EVENT_BATCH_CAP = 100;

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

  await markStateActive(streamId, mode);

  const aggregator = new StreamAggregator();
  let lastEventTs: Date | null = null;
  let mc: Masterchat | null = null;
  const flusher = createChatFlusher(
    () => ({ aggregate: aggregator.snapshot(), lastEventTs }),
    async (rows, state) => { await db().execute(chatFlushStatement(db(), streamId, rows, state)); },
    EVENT_BATCH_CAP,
  );
  const flushOnce = () => flusher.flush();
  const flushTimer = setInterval(() => {
    void flushOnce().catch((err) => log.error('chat.ingest: periodic flush failed', err, { streamId }));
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
      try {
        // Construct directly (no .init()) so masterchat doesn't scrape
        // /watch — see IngestStreamOpts.youtubeChannelId for the why.
        // mc.isLive is undefined when we skip populateMetadata; the iterate
        // loop will just yield zero actions and end quickly if the stream
        // turns out to not be live, which is fine.
        mc = new Masterchat(videoId, youtubeChannelId, { mode });

        for await (const response of mc.iterate({ continuation: replayResumeToken })) {
          if (signal.aborted) break;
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
        if (isTerminalIngestError(err)) {
          fatal = err;
          break;
        }
        // Don't lose the events already buffered behind the crash.
        await flushOnce().catch(() => undefined);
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

    await flushOnce();
    await markStateCompleted(streamId);
  } catch (err) {
    clearInterval(flushTimer);
    // Join any pending flush before transitioning state.
    try {
      await flushOnce();
    } catch (flushError) {
      // Do not label a terminal provider error "skipped" when persistence failed.
      await markStateError(streamId, 'Final chat flush failed; buffered events unconfirmed');
      log.error('chat.ingest: final flush failed', flushError, { streamId, pending: flusher.size });
      return;
    }

    if (
      err instanceof MembersOnlyError ||
      err instanceof DisabledChatError ||
      err instanceof NoStreamRecordingError
    ) {
      await markStateSkipped(streamId, err.message);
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
      await markStateSkipped(streamId, err.message);
      log.warn('chat.ingest: unavailable/permission-denied', { streamId, reason: err.message });
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      await markStateError(streamId, msg);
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
export async function persistEvents(rows: NewChatEvent[]): Promise<number> {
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
