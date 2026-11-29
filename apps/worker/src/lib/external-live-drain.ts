import type {NativeExternalLiveRuntime} from './d1-external-live-runtime';
import { refreshExternalHistory } from './external-history-refresh';
import {
  externalLiveEnabled,
  claimExternalLive,
  finishExternalLive,
  openScheduledCupWindows,
  releaseExternalLive,
  reserveExternalTwitch,
  withQueryDeadline,
  QueryDeadlineError,
  type DB,
  type ExternalLiveClaim,
} from '@tsukimi/db';
import {
  twitchAdapter,
  TwitchCooldownError,
  youtubeAdapter,
  type PlatformStream,
} from '@tsukimi/platform';
import { db } from './db';
import { reserveYoutubeLiveRefresh, type YoutubeLiveRefreshAnswer } from './youtube-live-refresh-budget';
import { channelMetaRefreshMs } from './channel-meta-cadence';
import { isUnansweredDatabaseFailure } from './poll-early-retry';
import { log } from './log';

type ExternalLiveDatabase = DB | NativeExternalLiveRuntime;
interface DrainOptions { database?: ExternalLiveDatabase; signal?: AbortSignal }
const DEFER_MS = 5 * 60_000;
const PASS_MS = 100_000;
/** No YouTube check starts with less than this much of the pass left: a
 * request may take 20 s and its finish a few seconds more. */
const PASS_HEADROOM_MS = 25_000;
/** YouTube checks in flight at once. Eight serial checks of up to 20 s could
 * outlast the pass; two at a time keep a full claim of eight inside it. */
const YOUTUBE_CONCURRENCY = 2;
/** Admission is a database call: bounded, so a stuck reservation cannot hold
 * the pass, and cancelled with the pass. */
const ADMISSION_MS = 5_000;
/** One check's provider requests share this budget (its own timer, so the
 * checkpoints can read it and tests can drive it). */
const REQUEST_MS = 20_000;
/** Each pass defers itself alone after a failure (Oct 2): a slow or failing
 * Twitch/history pass never delays or defers the YouTube claims that find CR
 * Cup POVs, and the other way round. */
const deferral = { youtube: 0, twitch: 0 };
/** Whether a scheduled CR Cup window covers now, as of the last opener call
 * that answered (an opener failure keeps the previous answer): inside a
 * window every YouTube pass writes its record, even an empty one. */
let windowOpen = false;
/** The row's failure backoff, which a finish that got no answer could not write. */
const LOST_FINISH_WAIT_MS = 20 * 60_000;
/** By account: the finishes lost in a row after a request was sent, and when
 * the account may be paid for again. In memory, because the database is what is
 * failing; a `completed` check clears it, and a restart forgets it. */
const lostFinishes = new Map<string, { misses: number; until: number }>();
export function resetExternalLiveDrain() { deferral.youtube = 0; deferral.twitch = 0; windowOpen = false; lostFinishes.clear(); }
/** The driver's own message (drizzle wraps it as `cause` behind "Failed query: …"). */
const reason = (err: unknown): string => {
  const cause = typeof err === 'object' && err !== null && 'cause' in err ? (err as { cause?: unknown }).cause : undefined;
  const e = cause instanceof Error ? cause : err;
  return e instanceof Error ? e.message : String(e);
};
/** A failed check is no evidence either way (Oct 22: one failure 32 s after
 * Kamito's broadcast was verified hid his LIVE chip for 20 minutes). A
 * broadcast last verified live keeps its state, and the readers' 25-minute
 * evidence limit still retires it if the checks keep failing; anything else is
 * recorded unavailable. Both take the row's 20-minute failure backoff. */
const failed = (claim: ExternalLiveClaim) =>
  claim.broadcast_status === 'live' ? { deferred: true as const } : { unavailable: true as const };
/** A failed check's log fields: the error's code when it is a plain
 * identifier, and its message up to the first colon, at most 120 characters.
 * Twitch errors carry the raw provider response after that colon, and a
 * request URL would carry its query; neither reaches the log. */
const failure = (err: unknown) => {
  const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
  const error = reason(err).split(':')[0]!.slice(0, 120);
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? { code, error } : { error };
};
/** The database could not answer: the quota admission ahead of a YouTube
 * request, so that request was not sent, or a write after the provider was
 * asked. Either way it is no evidence about the account (Oct 23: a 1 s D1
 * deadline right after Shibuya Hal went live cost that chip 20 minutes of
 * failure backoff), so the claim is held. Once a request was sent, nothing
 * saved could mean paying again each lease, which `lostFinish` bounds.
 * Only a call that never reached the database counts: one it answered and
 * rejected keeps the failure backoff, or it would be re-checked every lease. */
const unanswered = isUnansweredDatabaseFailure;
/** A request sent with nothing saved. The first changes nothing: one blip
 * must not cost a chip 20 minutes, and the next lease retries. From the second
 * in a row the account waits out the row's failure backoff, which keeps one
 * account from spending a paid check every 3-minute lease (~480 a day). When
 * the wait ends, one paid attempt runs; another miss starts the wait again.
 * D1 only: nothing counts on PostgreSQL, so an account there never waits. */
function lostFinish(account: string) {
  const misses = (lostFinishes.get(account)?.misses ?? 0) + 1;
  lostFinishes.set(account, { misses, until: misses > 1 ? Date.now() + LOST_FINISH_WAIT_MS : 0 });
}

/** One guarded pass: the existing 30 s worker wake-up, a 100 s abort, and a
 * five-minute deferral of this lane only when it fails. A pass the database
 * could not answer is held instead, and the next wake-up runs it (Oct 23:
 * about forty deferrals in six hours on each lane, nearly all a claim or
 * history refresh missing its 1 s D1 commit window, each stopping every check
 * on the lane for five minutes). A claim that may have committed keeps its
 * 3-minute lease. No additional service or AI calls. */
async function pass(lane: 'youtube' | 'twitch', options: DrainOptions, work: (database: ExternalLiveDatabase, signal: AbortSignal, endsAt: number) => Promise<void>) {
  if (!externalLiveEnabled() || options.signal?.aborted || Date.now() < deferral[lane]) return;
  const database = options.database ?? db();
  const endsAt = Date.now() + PASS_MS;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(PASS_MS)])
    : AbortSignal.timeout(PASS_MS);
  try {
    await work(database, signal, endsAt);
  } catch (err) {
    if (unanswered(err)) {
      log.warn(`external live ${lane} pass held`, { error: reason(err) });
      return;
    }
    deferral[lane] = Date.now() + DEFER_MS;
    log.warn(`external live ${lane} refresh deferred for five minutes`, { error: reason(err) });
  }
}

/** A reservation, bounded and cancelled with the pass. The admission helper
 * is handed the deadline's own signal, so a cancelled reservation is never
 * cached as a denial for the next claim or pass; `cancelled` when the pass
 * was aborted or the admission hit its deadline before answering — the
 * reservation may still have committed, which is the caller's to wait out.
 * `unavailable` (the storage could not answer) is waited out the same way. */
async function admitOrCancel(database: ExternalLiveDatabase, units: 1 | 4, viewer: boolean, signal: AbortSignal): Promise<YoutubeLiveRefreshAnswer | 'cancelled'> {
  let owned: AbortSignal | undefined;
  try {
    return await withQueryDeadline(ADMISSION_MS, (inner) => {
      owned = inner;
      return reserveYoutubeLiveRefresh(database, units, viewer, inner);
    }, { signal });
  } catch (err) {
    if (signal.aborted || owned?.aborted || err instanceof QueryDeadlineError) return 'cancelled';
    throw err;
  }
}

/** `completed`: a finish was written. `cancelled`: the pass stopped (abort or
 * headroom) at a checkpoint before any reservation was attempted, so the
 * claim is handed back untouched. `held`: nothing was written, because the
 * pass stopped after a reservation was attempted or paid, the database did not
 * answer, or the account is waiting out its lost finishes (no reservation at
 * all). The claim keeps its 3-minute lease (the cadence), so its next attempt
 * is at least that far from this one and the per-account bound still holds —
 * no release, no finish, no failure. */
type CheckOutcome = 'completed' | 'cancelled' | 'held';

/** One claim's check: admission, the provider request(s), the finish. No
 * partial result is ever written: the checkpoint between a known-video
 * validation and its discovery, and the one after the handle resolver (which
 * itself cannot be interrupted; none of the scheduled accounts needs it),
 * hold the claim instead. A failure after a request was dispatched, the
 * abort of that request included, is logged and recorded as `failed` (the
 * row's failure backoff); the budget-exhausted answer keeps that backoff too.
 * The database not answering is no failure: the claim is held instead, and
 * counts towards `lostFinish` if a request had been sent. */
async function checkYoutubeClaim(database: ExternalLiveDatabase, claim: ExternalLiveClaim, signal: AbortSignal, canStart: () => boolean): Promise<CheckOutcome> {
  const waitMs = (lostFinishes.get(claim.account_key)?.until ?? 0) - Date.now();
  if (waitMs > 0) {
    log.warn('external live youtube check held', { waitMs });
    return 'held';
  }
  let paid = false;
  const stopped = (): CheckOutcome => (paid ? 'held' : 'cancelled');
  /** A request left for the provider, so this check may have been paid for. */
  let sent = false;
  const onDispatch = () => { sent = true; };
  const heldUnanswered = (err: unknown): CheckOutcome => {
    log.warn('external live youtube check held', failure(err));
    if (sent && 'externalLiveStorage' in database) lostFinish(claim.account_key);
    return 'held';
  };
  const requestTimeout = new AbortController();
  const timer = setTimeout(() => requestTimeout.abort(new DOMException('YouTube request timed out', 'TimeoutError')), REQUEST_MS);
  timer.unref?.();
  const requestSignal = AbortSignal.any([signal, requestTimeout.signal]);
  // A request that could only fail (the pass stopped, or this check's own
  // request budget already spent) is not dispatched: the claim is handed back
  // or held instead of recorded as unavailable.
  const live = () => canStart() && !requestSignal.aborted;
  /** The known-video lookup answered without a live broadcast: evidence that
   * a later failure must not override by keeping the old live state. */
  let notLive = false;
  try {
    let known: PlatformStream[] = [];
    if (
      claim.video_id &&
      claim.broadcast_status !== 'ended' &&
      claim.account_key.startsWith('UC')
    ) {
      if (!live()) return stopped();
      paid = true;
      const admitted = await admitOrCancel(database, 1, claim.viewer_only, signal);
      if (admitted === 'cancelled' || admitted === 'unavailable') return stopped();
      if (admitted === 'denied') throw new Error('YouTube refresh budget exhausted');
      if (!live()) return stopped();
      known = await youtubeAdapter.fetchStreamsByVideoIds(
        [claim.video_id!],
        {
          signal: requestSignal,
          expectedChannelId: claim.account_key,requirePublicEmbedding:true,
          onDispatch,
        },
      );
      if (known.some((s) => s.status === 'live' && !s.isMembersOnly)) {
        await finishExternalLive(database, claim, {
          streams: known,
          observedAt: new Date(),
        });
        return 'completed';
      }
      notLive = true;
    }
    // Discovery and known-video validation share the SAME 5,000-unit ledger.
    // A stopped/missing current video can discover its replacement now.
    if (!live()) return stopped();
    paid = true;
    const admitted = await admitOrCancel(database, 4, claim.viewer_only, signal);
    if (admitted === 'cancelled' || admitted === 'unavailable') return stopped();
    if (admitted === 'denied') {
      if (known.some((s) => s.status === 'ended'))
        await finishExternalLive(database, claim, {
          streams: known,
          observedAt: new Date(),
        });
      else throw new Error('YouTube discovery budget exhausted');
      return 'completed';
    }
    if (!live()) return stopped();
    const channelId = claim.account_key.startsWith('UC')
      ? claim.account_key
      : (await youtubeAdapter.resolveChannel(claim.account_key, { onDispatch }))
          .platformChannelId;
    if (!live()) return stopped();
    // Discovery needs only the streams: a UC id skips channels.list unless
    // CHANNEL_META_REFRESH_MS=0. The 4-unit reservation above is unchanged.
    const discover = { signal: requestSignal, requirePublicEmbedding: true, onDispatch };
    const result = channelMetaRefreshMs() > 0
      ? await youtubeAdapter.fetchUploadStreams(channelId, { lastPolledAt: null }, discover)
      : await youtubeAdapter.fetchChannelSnapshot(channelId, { lastPolledAt: null }, discover);
    await finishExternalLive(database, claim, {
      streams: [
        ...result.streams,
        ...known.filter((s) => s.status === 'ended'),
      ],
      observedAt: new Date(),
    });
    return 'completed';
  } catch (err) {
    // Every path here has reserved (paid), so the claim keeps its lease.
    if (unanswered(err)) return heldUnanswered(err);
    const result = notLive ? { unavailable: true as const } : failed(claim);
    log.warn('external live youtube check failed', { liveKept: 'deferred' in result, ...failure(err) });
    try {
      await finishExternalLive(database, claim, result);
    } catch (finishErr) {
      // Recording the failure got no answer either: held, and the lane is
      // not deferred for it.
      if (!unanswered(finishErr)) throw finishErr;
      return heldUnanswered(finishErr);
    }
    return 'completed';
  } finally {
    clearTimeout(timer);
  }
}

/** Cleanup is never a provider failure: a release that fails (a lock
 * timeout, the database away) is logged and the leases simply expire. */
async function releaseUnstarted(database: ExternalLiveDatabase, claims: ExternalLiveClaim[]): Promise<number> {
  if (!claims.length) return 0;
  try {
    return await releaseExternalLive(database, claims);
  } catch (err) {
    log.warn('external live youtube release failed', { claims: claims.length, error: reason(err) });
    return 0;
  }
}

/** The due YouTube claims, two checks at a time. Before each check, and
 * inside it before each reservation and dispatch: is the pass still alive,
 * and is there time to finish? A claim the pass cannot start is handed back
 * untouched (no reservation, no failure, same deadline) and is due again for
 * the next pass. A check that fails outright (it could not even record its
 * failure) stops the runners from taking more claims; every runner is joined,
 * the unstarted claims are handed back, and only then does the error reach
 * the lane's deferral. One record per pass that claimed anything, and every
 * pass inside a scheduled window (an empty pass there is the Oct 2 finding):
 * numbers only. */
async function youtubeClaims(database: ExternalLiveDatabase, signal: AbortSignal, endsAt: number, opened: number | undefined) {
  const startedAt = endsAt - PASS_MS;
  const youtube = await claimExternalLive(database, 'youtube');
  const queue = [...youtube];
  /** Never started, or stopped before any reservation: handed back untouched. */
  const unstarted: ExternalLiveClaim[] = [];
  let stop = false;
  let failure: { error: unknown } | undefined;
  let started = 0, completed = 0, held = 0;
  const canStart = () => !stop && !signal.aborted && Date.now() <= endsAt - PASS_HEADROOM_MS;
  const run = async () => {
    for (let claim = queue.shift(); claim; claim = queue.shift()) {
      if (!canStart()) { unstarted.push(claim); continue; }
      started++;
      try {
        const outcome = await checkYoutubeClaim(database, claim, signal, canStart);
        if (outcome === 'completed') { completed++; lostFinishes.delete(claim.account_key); }
        else if (outcome === 'held') held++;
        else unstarted.push(claim);
      } catch (err) {
        stop = true;
        failure ??= { error: err };
      }
    }
  };
  await Promise.allSettled(Array.from({ length: YOUTUBE_CONCURRENCY }, run));
  const released = await releaseUnstarted(database, unstarted);
  if (youtube.length || windowOpen) {
    const viewer = youtube.filter((c) => c.viewer_only).length;
    log.info('external YouTube refresh', {
      ...(opened === undefined ? {} : { opened }),
      claims: youtube.length, event: youtube.length - viewer, viewer,
      started, completed, released, held, elapsedMs: Date.now() - startedAt,
      outcome: failure ? 'failed' : unstarted.length || held ? 'cancelled' : 'completed',
    });
  }
  if (failure) throw failure.error;
}

/** The YouTube pass: opens the cup window scheduled for now (0118; on
 * PostgreSQL and on the native D1 runtime, whose own command answers the
 * same), then works the due YouTube claims. The opened count is numeric
 * telemetry only.
 *
 * The opener runs only with EXTERNAL_LIVE_CUP_WINDOWS=on. CR Cup Apex #11 is
 * retired and its windows are past, so by default the pass skips a database
 * round trip it would otherwise make every 30 s (~2,880 a day) for nothing;
 * a future cup turns it back on with its schedule rows. */
export function drainExternalLiveYoutube(options: DrainOptions = {}) {
  return pass('youtube', options, async (database, signal, endsAt) => {
    let opened: number | undefined;
    if (process.env.EXTERNAL_LIVE_CUP_WINDOWS !== 'on') {
      windowOpen = false;
      await youtubeClaims(database, signal, endsAt, opened);
      return;
    }
    // A failed opener (its own 500 ms lock / 3 s statement deadline, or
    // the pass aborting under it) must not cost this pass its claims or
    // defer the loop: the next pass retries it.
    try {
      const result = await openScheduledCupWindows(database, { signal });
      if (result) {
        opened = result.granted;
        windowOpen = result.open;
        if (result.granted) log.info('external live cup windows opened', { opened: result.granted });
      }
    } catch (err) {
      log.warn('external live cup windows not opened this pass', { error: reason(err) });
    }
    if (signal.aborted) return;
    await youtubeClaims(database, signal, endsAt, opened);
  });
}

/** The Twitch pass: the Twitch lanes, then the bounded history refresh. */
export function drainExternalLiveTwitch(options: DrainOptions = {}) {
  return pass('twitch', options, async (database, signal) => {
    await drainExternalTwitch(database, signal);
    await refreshExternalHistory(database, signal);
  });
}

/** Both passes in one turn, in the order the single loop used to run them
 * (Twitch lanes, YouTube claims, history): the D1 migration rehearsals and
 * the flow suite drive the refresh this way. */
export async function drainExternalLive(options: DrainOptions = {}) {
  await pass('twitch', options, (database, signal) => drainExternalTwitch(database, signal));
  await drainExternalLiveYoutube(options);
  await pass('twitch', options, (database, signal) => refreshExternalHistory(database, signal));
}

type TwitchLane = 'live' | 'archive' | 'viewer';
function laneStats() { return { operations:0,accounts:0,reserved:0,oauth:0,helix:0,denied:0 }; }
class TwitchDispatchDeferred extends Error {}

/** All telemetry is numeric and per-drain; no account IDs, tokens or payloads. */
async function drainExternalTwitch(database: DB | NativeExternalLiveRuntime, signal: AbortSignal) {
  const claims = await claimExternalLive(database,'twitch');
  if (!claims.length) return;
  const stats = {
    claims:claims.length,
    lanes:{live:laneStats(),archive:laneStats(),viewer:laneStats()},
    denied:{total:0,viewer:0,archive:0,disabled:0,invalid:0},
    providerFailures:0,
  };
  async function admit(lane: TwitchLane, accounts: number, viewer: boolean, archive: boolean) {
    const reason=await reserveExternalTwitch(database,{viewer,archive});
    if (reason!=='admitted') {
      stats.denied[reason]++;
      stats.lanes[lane].denied++;
      return false;
    }
    stats.lanes[lane].operations++;
    stats.lanes[lane].accounts+=accounts;
    stats.lanes[lane].reserved+=4;
    return true;
  }
  async function fetch<T>(lane: TwitchLane, requestSignal: AbortSignal, call: (observe: (kind:'oauth'|'helix')=>void)=>Promise<T>) {
    let dispatched=0;
    if (requestSignal.aborted) throw new TwitchDispatchDeferred();
    try { return await call(kind=>{dispatched++;stats.lanes[lane][kind]++;}); }
    catch (err) {
      // Cancellation or a cached reset can stop the adapter before first HTTP.
      // The reservation remains spent, but no provider observation was made.
      if (dispatched===0 && (requestSignal.aborted || err instanceof TwitchCooldownError))
        throw new TwitchDispatchDeferred();
      stats.providerFailures++;
      throw err;
    }
  }
  try {
    // Active/event checks first. Archive-only streams batches cannot borrow
    // live capacity, and viewers never share a privileged batch.
    for (const {lane,viewer,archive} of [
      {lane:'live',viewer:false,archive:false},
      {lane:'archive',viewer:false,archive:true},
      {lane:'viewer',viewer:true,archive:false},
      {lane:'viewer',viewer:true,archive:true},
    ] as const) {
      // Viewer-origin archive companions require both subsets. Keep them out
      // of both ordinary viewer batches and host-authorized archive batches.
      const batch=claims.filter(c=>c.viewer_only===viewer && c.archive_only===archive);
      if (!batch.length) continue;
      try {
        if (signal.aborted || !await admit(lane,batch.length,viewer,archive) || signal.aborted) {
          for (const claim of batch) await finishExternalLive(database,claim,{deferred:true});
          continue;
        }
        const result=await fetch(lane,signal,observe=>twitchAdapter.fetchLiveByAccounts(
          batch.map(c=>({key:c.account_key,handle:c.handle})),signal,observe,
        ));
        const observedAt=new Date();
        const archiveSignal=AbortSignal.any([signal,AbortSignal.timeout(40_000)]);
        for (const claim of batch) {
          const streams: PlatformStream[]=result.filter(s=>/^\d+$/.test(claim.account_key)
            ? s.accountId===claim.account_key
            : s.handle.toLowerCase()===(claim.handle??claim.account_key).toLowerCase()).map(s=>s.stream);
          if (!archiveSignal.aborted && /^\d+$/.test(claim.account_key) &&
            (claim.has_pending_archives || (claim.current_stream_id && claim.archive_pending &&
              (!streams.length || streams[0]!.broadcastId!==claim.broadcast_id)))) {
            try {
              // Even a live-host archive lookup spends the archive allowance.
              // Viewer archives debit BOTH subsets in the same admission.
              if (await admit('archive',1,claim.viewer_only,true) && !archiveSignal.aborted) {
                streams.push(...await fetch('archive',archiveSignal,observe=>twitchAdapter.fetchArchivesByAccount(
                  claim.account_key,archiveSignal,observe,
                )));
              }
            } catch { /* Keep independent, verified status when archive recovery fails. */ }
          }
          await finishExternalLive(database,claim,Date.now()-observedAt.getTime()<60_000
            ? {streams,observedAt} : failed(claim));
        }
      } catch (err) {
        // The database could not answer (its reservation, a write): no
        // evidence about these accounts, and no finish; the leases run out.
        if (unanswered(err)) {
          log.warn('external live twitch check held',{lane,accounts:batch.length,...failure(err)});
          continue;
        }
        const dispatched=!(err instanceof TwitchDispatchDeferred);
        if (dispatched) log.warn('external live twitch check failed',{lane,accounts:batch.length,
          liveKept:batch.filter(c=>c.broadcast_status==='live').length,...failure(err)});
        try {
          for (const claim of batch) await finishExternalLive(database,claim,dispatched ? failed(claim) : {deferred:true});
        } catch (finishErr) {
          // Recording it got no answer either: the claims not yet recorded
          // keep their leases, and the lane is not deferred for it.
          if (!unanswered(finishErr)) throw finishErr;
          log.warn('external live twitch check held',{lane,accounts:batch.length,...failure(finishErr)});
        }
      }
    }
  } finally {
    // At most one compact entry per nonempty 30s drain; no per-account logs.
    log.info('external Twitch refresh',stats);
  }
}
