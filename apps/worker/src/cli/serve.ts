/**
 * Long-running daemon for Render free-tier deployment.
 *
 * The "background worker" service type is paid-only on Render, so we package
 * the polling loop as a "web service" — a process that exposes HTTP — even
 * though no real client calls our endpoints. The minimum HTTP surface (a
 * /health probe and a default 200 response) satisfies Render's health check
 * and gives an external GitHub Actions cron something to ping every 5 min
 * to defeat the 15-min spin-down. (Pattern stolen from vspo-proxy.)
 *
 * Layout vs runPoll:
 *   - runPoll spins until SIGINT/SIGTERM. We reuse it untouched.
 *   - The HTTP server starts FIRST so Render's deploy health check passes
 *     immediately after `node dist/index.js serve` boots — the poll loop
 *     starts ~10s later to avoid a CPU spike during cold start.
 *   - On SIGTERM (Render container stop, deploy rotation), the AbortSignal
 *     ends the poll loop AND triggers server.close() so we shut down clean.
 */
import http from 'node:http';
import { createCorrectionHandler } from '../review/http';
import { createCursorReviewerHandler } from '../review/cursor-http';
import { createScheduledReviewerHandler } from '../review/scheduled-http';
import { createPostgresReviewerRuntime } from '../review/postgres-runtime';
import { createNativeMcpIntegration } from '../review/mcp-runtime-config';
import { loadNativeMcpRuntimeSource } from '../review/mcp-runtime-source';
import { assertNativeWorkerRuntime, type NativeWorkerRuntime } from '../lib/d1-worker-runtime';
import { installWorkerYouTubeQuotaRuntime } from '../lib/youtube-quota-runtime';
import { runPoll, WORST_CASE_TICK_MS, pollConfiguration } from './poll';
import { pollCapacityMonitor } from '../lib/poll-capacity';
import { youtubeStatusHealth } from '../lib/youtube-status';
import { runtimeIdentity } from '../lib/runtime-identity';
import {resolveClaudeReviewSourceRoot} from '../review/claude-review-source-root';
import {observeClaudeReviewerChanges} from '../review/claude-review-changes';
import {createClaudeTransport,probeClaudeTools} from '../review/instant-reviewer';
import type {createClaudeReviewRuntime} from '../review/claude-review-runtime';
import {claudeReviewMode,type createClaudeReplayStartup} from '../review/claude-review-replay-startup';
import type {createClaudeCurrentStartup} from '../review/claude-review-current-startup';
import { workerDatabaseStatus } from '../lib/db';
import { log } from '../lib/log';
import { runChatReconcileLoop, type ChatReconcileState } from '../lib/chat/runner';
import { runSweepClips } from './sweep-clips';
import { runPollClips } from './poll-clips';
import { runRefreshChannelPlaylists } from './refresh-channel-playlists';
import { runRefreshCategoryArt } from './refresh-category-art';
import { runSyncMusicPlaylist } from './sync-music-playlist';
import { runDailyPruneViewerSnapshots } from './prune-viewer-snapshots';
import { runCleanupPhantomCollabsWith } from './cleanup-phantom-collabs';
import { runWebsubRenew, websubRenewalStatus } from './websub-renew';
import { drainClipPushes } from '../lib/clip/push-drain';
import { drainNotifications } from '../lib/discord-notify';
import { drainCursorReviews, cursorBatchDispatchEnabled, CURSOR_REVIEW_INTERVAL_MS } from '../lib/cursor-review-drain';
import { drainExternalLiveTwitch, drainExternalLiveYoutube } from '../lib/external-live-drain';
import { startPollHeartbeat } from '../lib/poll-heartbeat';
import { createPollMonitor, createPollWatchdog, WATCHDOG_MAX_DEFERRAL_MS } from '../lib/poll-monitor';
import { databaseReachable } from '../lib/database-reachable';
import { pollDataMonitor } from '../lib/poll-data-monitor';
import { classifierDispatch, createClassifierDispatch } from '../lib/classify/dispatch';
import { activeModelPauses } from '../lib/llm-classify-stream';
import { modelExhaustionRegistry } from '../lib/model-exhaustion';
import { DEFAULT_MODEL, classifierKeys, hasKeyFor } from '../lib/classify/models';
import { tickDailyJob, type DailyJobSpec } from '../lib/durable-schedule';
import { runAuthIdentityReconcile } from '../lib/auth-identity/reconcile';
import { runPeriodic } from '../lib/run-periodic';
import { d1TransportMeter, withD1Label } from '../lib/d1-transport-meter';

// Stagger so the HTTP listener answers Render's deploy health check before
// the first poll tick contends for CPU/DB.
const STARTUP_DELAY_MS = 10_000;

// The watchdog must never fire mid-tick, so its default floor is derived from
// the worst-case batch: WORST_CASE_TICK_MS is ceil(BATCH / concurrency) * the
// 25s adapter timeout plus the two bounded SQL phases, so batch changes raise this
// threshold instead of silently shrinking the safety margin. The +60s headroom
// covers per-tick overhead outside the adapter fetches (websub drain, DB
// upserts, revalidate) so a slow-but-live tick isn't read as a wedge. Floored
// at 4 min so small batches still tolerate a transient stall without letting a
// dead DB/client session persist for 10–60m.
const DEFAULT_STALE_AFTER_MS = Math.max(240_000, WORST_CASE_TICK_MS + 60_000);
const POLL_STALE_AFTER_MS = resolveStaleAfterMs();
const WATCHDOG_INTERVAL_MS = 15_000;
/**
 * Clip freshness sweep cadence. The owner's requirement is that a new clip
 * appears within 30 minutes; the sweep is free (RSS, no API units), so this
 * is the guarantee layer under WebSub push.
 */
const CLIP_SWEEP_INTERVAL_MS = parseInt(
  process.env.CLIP_SWEEP_INTERVAL_MS ?? String(30 * 60_000),
  10,
);
/**
 * How fast a WebSub push turns into a visible clip. The callback only
 * enqueues (apps/web cannot import the worker's ingest), so this drain is the
 * real latency. It re-reads the pushed channel's RSS feed, which costs no
 * quota, so a short interval is free.
 *
 * That read now bypasses the feed's 15-minute edge cache and a push is only
 * retired once its video actually shows up in it — see drainClipPushes. Before
 * that, the drain read a cached copy that predated the push, retired the event
 * anyway, and the clip fell through to the 30-minute sweep: p50 11.2 minutes
 * against a hub that had delivered in 7 seconds. The drain reads at most
 * CLIP_PUSH_DRAIN_MAX_CHANNELS feeds per tick, so this interval also sets the
 * push path's ceiling request rate.
 */
// Outbound Discord notifications. 30s keeps the added latency small next to
// the measured detection lag itself (YouTube p90 161s, Twitch p90 313s) —
// tightening it further would only poll an empty table more often.
const NOTIFY_DRAIN_INTERVAL_MS = parseInt(
  process.env.NOTIFY_DRAIN_INTERVAL_MS ?? '30000',
  10,
);

const CLIP_PUSH_DRAIN_INTERVAL_MS = parseInt(
  process.env.CLIP_PUSH_DRAIN_INTERVAL_MS ?? '30000',
  10,
);
/**
 * WebSub lease renewal cadence.
 *
 * This lived in a single daily GitHub cron at 04:17 UTC, which was a genuine
 * single point of failure: YouTube grants ~22.5-hour leases (not the five days
 * the renewer asks for), so the subscribe POSTs landed around 04:55 and every
 * lease in the fleet expired around 05:00 the next day — about **40 minutes**
 * of margin. One skipped run — Actions quota, a failed deploy, a callback
 * outage — expired all 241 clip channels plus the talent roster at once, and
 * clip ingest would silently fall back from ~7-second push to the 30-minute
 * sweep with nothing to alert on.
 *
 * Every 30 minutes against an 8-hour renew window turns that single chance
 * into roughly sixteen, and the daemon's ~4 restarts a day each add a boot-time
 * run on top. The job is nearly free when there is nothing to do — two indexed
 * SELECTs that return no rows — and it spends no YouTube quota at any time,
 * because the hub is not the API.
 */
const WEBSUB_RENEW_INTERVAL_MS = parseInt(
  process.env.WEBSUB_RENEW_INTERVAL_MS ?? String(30 * 60_000),
  10,
);

const STARTUP_GRACE_MS = STARTUP_DELAY_MS + 60_000;

/**
 * How often to test the daily jobs' slots. Cheap: one conditional UPSERT per
 * job that returns no row on all but one tick a day. Must be well under the
 * container's typical uptime (mean 5.7h) or a restart could skip a slot.
 */
const DAILY_JOB_CHECK_INTERVAL_MS = parseInt(
  process.env.DAILY_JOB_CHECK_INTERVAL_MS ?? String(15 * 60_000),
  10,
);

/** The producer cadences d1-soak reuses (it runs no HTTP server, so no startup delay). */
export const serveCadence = {
  clipSweepMs: CLIP_SWEEP_INTERVAL_MS, clipSweepFirstRunMs: 30_000, clipPushMs: CLIP_PUSH_DRAIN_INTERVAL_MS,
  notifyMs: NOTIFY_DRAIN_INTERVAL_MS,
};

/** The retired cleanup-phantom-collabs cron's options. */
const SCHEDULED_PHANTOM_CLEANUP = { reverseMentions: true, dryRun: false, limit: null } as const;

/**
 * Daily jobs, moved off GitHub Actions on 2026-08-01.
 *
 * They were the two largest consumers of the 2,000-min/mo free tier — ~990 and
 * ~930 billed min/mo against a total spend of ~2,650 — because Actions bills
 * whole minutes of runner wall-clock for work that is almost entirely waiting
 * on the YouTube API. The daemon is already up 24/7 for the poll loop, so the
 * same work costs nothing extra here: measured headroom at the time of the
 * move was 0.018/0.15 CPU and 102/512 MB peak.
 *
 * Both slots are inherited verbatim from the workflows they replace, and the
 * times are load-bearing. 08:30 UTC is midnight Pacific — the YouTube quota
 * day boundary (see youtubeQuotaDay()) — so the playlist walk claims a fresh
 * budget, and both sit outside JP/EN streaming primetime so they don't contend
 * with live-stream polling for the shared 60k/day ceiling. Do not "tidy" these
 * into a round hour.
 *
 * Both jobs already bail when getQuotaSnapshot() reports any non-normal mode,
 * which is what makes them safe to run in-process alongside the poller.
 *
 * Statement timeouts are unchanged by the move, despite lib/db.ts handing
 * daemons a 60s `connection.statement_timeout` and one-off CLIs a 0. Supavisor
 * drops startup GUCs, so both inherit the 2min Supabase backend default —
 * confirmed by the daemon's own boot line ("backend statement_timeout
 * verified", statement_timeout=2min, 2026-08-01). Don't "fix" the apparent
 * discrepancy by raising the daemon's value; that would weaken the poll loop's
 * wedge protection for no gain here.
 */
const DAILY_JOBS: DailyJobSpec[] = [
  // Midnight JST (Japan has no DST). The playlist walk is capped at 200
  // newest-first items: at most five YouTube units and one bulk insert/day.
  {
    name: 'sync-music-playlist',
    atUtc: { hour: 15, minute: 0 },
    run: runSyncMusicPlaylist,
  },
  {
    name: 'refresh-channel-playlists',
    atUtc: { hour: 8, minute: 30 },
    run: runRefreshChannelPlaylists,
  },
  {
    name: 'poll-clips',
    atUtc: { hour: 9, minute: 10 },
    run: runPollClips,
  },
  // The next two were GitHub Actions crons until 2026-10-03, moved because the
  // workflows' PostgreSQL URL goes stale at the D1 cutover and each run billed
  // a whole runner minute for ~10s of SQL. Slots are the crons' own; neither
  // job calls a provider API. Both are idempotent, so the extra run a release
  // day can bring (no worker_job_run row yet: the first boot after the slot
  // runs it even if GitHub already did) is harmless; seeding is unnecessary.
  //
  // Age-based expiry of viewer history, the workflow's settings exactly:
  // VIEWER_SNAPSHOT_RETENTION_DAYS or 180, rollups only when
  // VIEWER_SNAPSHOT_ROLLUP_ENABLED=1 (unset on Render, as it was on GitHub).
  // Bounded to 100 streams/50k rows/120s; on PostgreSQL each batch is its own
  // transaction with SET LOCAL statement_timeout=8s, far inside the deadline
  // above (docs/runbook-viewer-retention.md).
  {
    name: 'prune-viewer-snapshots',
    atUtc: { hour: 9, minute: 15 },
    run: runDailyPruneViewerSnapshots,
  },
  // Ended-stream reverse-mention reconcile, as the scheduled workflow ran it
  // (`--reverse-mentions`, deleting, no limit; not argv, which is `serve` here).
  // 2026-10-02: 288 candidates and 264 windowed source rows read in ~5s, and
  // deletes go in 500-id batches, so each statement stays well inside the
  // deadline above.
  {
    name: 'cleanup-phantom-collabs',
    atUtc: { hour: 9, minute: 40 },
    run: ({ signal }) => runCleanupPhantomCollabsWith({ signal, ...SCHEDULED_PHANTOM_CLEANUP }),
  },
  // Box art for the /category wall, from Twitch's catalog — no YouTube quota
  // involved, so the slot only needs to sit outside JP/EN primetime. New job
  // with no `worker_job_run` row: it claims on the first boot after deploy if
  // the slot has passed, which here is the point (it backfills the wall).
  {
    name: 'refresh-category-art',
    atUtc: { hour: 10, minute: 20 },
    run: runRefreshCategoryArt,
  },
  // Native D1 only (owner decision 2026-10-01, docs/runbook-account-deletion.md):
  // compare active D1 identities with Supabase Auth users and REPORT through
  // the log; it never deletes or writes. At most 10 Admin API pages, 5s each,
  // no retry. Under PostgreSQL it is not scheduled at all. The slot lives in
  // worker_job_run like every daily job (the daemon restarts ~4x/day, see
  // docs/agent-context/render_daemon_restarts_4x_daily.md). With no row yet,
  // the first native boot past 11:00 UTC runs it once, which is the intended
  // first check after cutover; seeding today's slot as 'ok' defers it a day.
  {
    name: 'auth-identity-reconcile',
    atUtc: { hour: 11, minute: 0 },
    run: runAuthIdentityReconcile,
  },
  // Members-only tags (design 2026-11-05 §4): page 1 of every link's UUMO
  // playlist, plus a complete walk of one seventh of the links with the guarded
  // clears. Native D1 only. 19:30 UTC is 04:30 JST: after both PST and PDT
  // midnight and outside JP prime time, when the poll pacer has room. At most
  // 150 background units under a 15-minute deadline, behind the lane's 0.75
  // background gate. Needs no seed row (the first boot past the slot claims it,
  // and the job is idempotent). A claim whose process died is not retaken
  // within its slot (retryAfterMs 24 h; the next slot runs normally), so each
  // slot spends at most one 150-unit run and one Pacific day holds at most two
  // claims: the lane's documented daily bound (review round 1, finding 8).
  {
    name: 'youtube-availability-daily',
    atUtc: { hour: 19, minute: 30 },
    retryAfterMs: 24 * 60 * 60_000,
    run: () => Promise.reject(new Error('youtube-availability-daily requires the native D1 backend')),
  },
  // Archive "Unavailable" tags (pr2-plan.md): every flagged row, archives ended
  // within 30 days and one sixteenth of all archives, through videos.list and
  // oEmbed. Native D1 only. 20:05 UTC is 05:05 JST: after the members job's
  // 15-minute slot, after both PST and PDT midnight and outside JP prime time.
  // One background unit per 50 deduplicated archives (about 53 on 2026-11-06)
  // under a 15-minute deadline, behind the lane's 0.75 background gate; the
  // lane's header states the ceiling. Not retaken within its slot, like the
  // members job, so a Pacific day holds at most two claims.
  {
    name: 'youtube-archive-availability-daily',
    atUtc: { hour: 20, minute: 5 },
    retryAfterMs: 24 * 60 * 60_000,
    run: () => Promise.reject(new Error('youtube-archive-availability-daily requires the native D1 backend')),
  },
];
/** Jobs the PostgreSQL backend never schedules. */
const NATIVE_ONLY_JOBS: ReadonlySet<string> = new Set(['auth-identity-reconcile', 'youtube-availability-daily', 'youtube-archive-availability-daily']);

/** The daily jobs this backend runs. PostgreSQL runs every job but the
 * native-only ones; the native runtime maps every job to its store. Exported for tests. */
export function dailyJobsFor(runtime?: NativeWorkerRuntime): DailyJobSpec[] {
  if (!runtime) return DAILY_JOBS.filter(job => !NATIVE_ONLY_JOBS.has(job.name));
  const native: Record<string, DailyJobSpec['run']> = {
    'sync-music-playlist': ({ signal }) => runSyncMusicPlaylist({ signal, store: runtime.musicPlaylist }),
    'refresh-channel-playlists': ({ signal }) => runRefreshChannelPlaylists({ signal, store: runtime.channelPlaylists }),
    'poll-clips': ({ signal }) => runPollClips({ signal, store: runtime.clips }),
    'prune-viewer-snapshots': ({ signal }) => runDailyPruneViewerSnapshots({ signal, store: runtime.operators }),
    'cleanup-phantom-collabs': ({ signal }) =>
      runCleanupPhantomCollabsWith({ signal, store: runtime.commands.phantomCleanup, ...SCHEDULED_PHANTOM_CLEANUP }),
    'refresh-category-art': ({ signal }) => runRefreshCategoryArt({ signal, store: runtime.categoryArt }),
    'auth-identity-reconcile': ({ signal }) => runAuthIdentityReconcile({ signal, reconciliation: runtime.authReconcile }),
    // The poll runtime's own lane: the instance runPoll arms, so event and daily runs share one chain and state.
    // Labelled like poll.ts's event runs, so /monitor's d1Transport 'availability' counts the whole lane.
    'youtube-availability-daily': ({ signal }) => withD1Label('availability', () => runtime.poll.availability.runDaily({ signal })),
    'youtube-archive-availability-daily': ({ signal }) => withD1Label('archive-availability', () => runtime.poll.archiveAvailability.runDaily({ signal })),
  };
  return DAILY_JOBS.map(job => ({ ...job, run: native[job.name]! }));
}

// POLL_WATCHDOG_TIMEOUT_MS is an explicit override. A malformed value must fall
// back to the derived default rather than yield NaN staleAfterMs, which would
// silently disable every `>` staleness comparison in the monitor. Called once
// at module load, so the warn fires at most once.
function resolveStaleAfterMs(): number {
  const raw = process.env.POLL_WATCHDOG_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_STALE_AFTER_MS;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.warn('serve: ignoring invalid POLL_WATCHDOG_TIMEOUT_MS', {
      value: raw,
      fallbackMs: DEFAULT_STALE_AFTER_MS,
    });
    return DEFAULT_STALE_AFTER_MS;
  }
  return parsed;
}

export async function runServe({
  signal,
  onFatal = () => process.exit(1),
  runtime,
}: {
  signal: AbortSignal;
  onFatal?: () => void;
  runtime?: NativeWorkerRuntime;
}) {
  if (runtime !== undefined) assertNativeWorkerRuntime(runtime);
  // Hand the corrections writer over (bounded; the runtime reports a release that failed): on shutdown, and when
  // startup fails or is stopped after it may have claimed it. The entrypoint initializes the runtime before this
  // runs, so a signal already aborted here still releases.
  const relinquish = async () => { await runtime?.relinquishCorrectionsWriter?.().catch(() => false); };
  if (signal.aborted) { await relinquish(); return; }
  if (runtime) {
    // The serving process claims the corrections writer (operator commands never do).
    try { await withD1Label('startup', () => runtime.initialize(signal, { correctionsWriter: true })); }
    catch (error) { await relinquish(); throw error; }
    if (signal.aborted) { await relinquish(); return; }
    installWorkerYouTubeQuotaRuntime(runtime.poll.quota);
  }
  const pending = new Set<Promise<unknown>>();
  const own = <T>(work: () => Promise<T>): Promise<T> => {
    const promise = Promise.resolve().then(work);
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const databaseStatus = runtime ? runtime.databaseStatus : workerDatabaseStatus;
  const dailyJobs = dailyJobsFor(runtime);
  if (dailyJobs.some(job => typeof job.run !== 'function')) throw new Error('Missing native daily-job composition');
  const port = parseInt(process.env.PORT ?? '3000', 10);
  let chatState: ChatReconcileState = process.env.ENABLE_CHAT_INGEST === 'true' ? 'starting' : 'disabled';
  // Native D1 only: chat quarantines, from memory (the open count rides the
  // continuous chat selection). PostgreSQL has no such field.
  const chatQuarantines = runtime ? () => runtime.chat.quarantineStatus() : undefined;
  // Set while the watchdog defers a restart because the database itself does
  // not answer a fresh connection, or ticks are failing on the D1 side (both
  // bounded by WATCHDOG_MAX_DEFERRAL_MS).
  let databaseStallDeferred = false;
  const monitor = createPollMonitor({
    startupGraceMs: STARTUP_GRACE_MS,
    staleAfterMs: POLL_STALE_AFTER_MS,
    // Restore the fast DB-failure signal the old live-SELECT /health had: a
    // short failure streak flips /health unhealthy without waiting out staleAfterMs.
    maxConsecutiveFailures: 3,
  });
  // Native D1 owns a per-daemon dispatch lane instead of sharing the legacy
  // PostgreSQL singleton (which stayed at started: 0 forever on D1).
  const classifier = runtime ? createClassifierDispatch() : classifierDispatch;

  const corrections = runtime
    ? createCorrectionHandler({ token: process.env.GROK_CORRECTIONS_TOKEN, dispatch: runtime.corrections })
    : createCorrectionHandler();
  // The native Claude reviewer has its own opt-in. Source/config failure must
  // not remove the incident's working interim correction lane or ingestion.
  let claudeReviewer:ReturnType<typeof createClaudeReviewRuntime>|undefined;
  let claudeReplay:ReturnType<typeof createClaudeReplayStartup>|undefined;
  let claudeCurrent:ReturnType<typeof createClaudeCurrentStartup>|undefined;
  let claudeStartupUnavailable=false,stopClaudeObserver:(()=>void)|undefined;
  const claudeMode=claudeReviewMode(process.env);
  if(runtime&&claudeMode==='current'){
    try{claudeCurrent=runtime.claudeCurrentAcceptance(process.env,runtimeIdentity(),resolveClaudeReviewSourceRoot(),auditChunk=>{log.info('serve: private Claude current acceptance audit',{auditChunk});});}
    catch{log.warn('serve: current Claude acceptance startup unavailable; ordinary review suppressed');}
  }else if(runtime&&claudeMode==='blocked'){
    log.warn('serve: conflicting Claude qualification modes; all Claude review suppressed');
  }else if(runtime&&claudeMode==='replay'){
    try{claudeReplay=runtime.claudeReplay(process.env,runtimeIdentity(),resolveClaudeReviewSourceRoot());}
    catch{log.warn('serve: historical Claude replay startup unavailable; ordinary review suppressed');}
  }else if(runtime&&claudeMode==='ordinary'){
    try{
      claudeReviewer=runtime.claudeReviewer(process.env,runtimeIdentity(),resolveClaudeReviewSourceRoot());
      stopClaudeObserver=observeClaudeReviewerChanges(runtime.poll,()=>{
        if(signal.aborted)return;
        void own(()=>withD1Label('review',()=>claudeReviewer!.wake())).catch(()=>log.warn('serve: Claude reviewer wake retained unknown work'));
      });
    }catch{
      claudeStartupUnavailable=true;
      log.warn('serve: Claude reviewer startup unavailable; interim corrections remain active');
    }
  }
  // Instant collaborator review (2026-10-10, replaces the stopped v0): opt-in,
  // only while v0, replay and acceptance are all off. A failed startup tool
  // probe turns it off instead of missing reviews; the cloud routine backstop
  // covers anything this process does not review.
  const instantRequested=process.env.CLAUDE_INSTANT_REVIEW==='on';
  let instantReviewer:ReturnType<NativeWorkerRuntime['instantReviewer']>|undefined;
  let stopInstantObserver:(()=>void)|undefined,instantUnavailable:string|undefined;
  let instantProbe:ReturnType<typeof probeClaudeTools>|undefined;
  if(runtime&&instantRequested&&claudeMode!=='off')instantUnavailable='claude_v0_mode_active';
  else if(runtime&&instantRequested){
    try{
      const apiKey=process.env.CLAUDE_API_KEY??'';
      const dailyUsd=Number(process.env.CLAUDE_INSTANT_DAILY_USD);
      const reviewer=runtime.instantReviewer({claude:createClaudeTransport({apiKey}),startedAtMs:Date.now(),log,
        limits:Number.isFinite(dailyUsd)&&dailyUsd>0&&dailyUsd<=50?{dailyUsdCap:dailyUsd}:{}});
      instantReviewer=reviewer;
      stopInstantObserver=observeClaudeReviewerChanges(runtime.poll,()=>{if(!signal.aborted&&!instantUnavailable)reviewer.wake();});
      instantProbe=probeClaudeTools({apiKey});
      void instantProbe.then(result=>{
        if(result.ok||signal.aborted)return;
        instantUnavailable=`tools_rejected_${result.status}`;
        stopInstantObserver?.();stopInstantObserver=undefined;void reviewer.close();
        log.warn('serve: instant Claude reviewer disabled: startup tool probe failed',{status:result.status,detail:result.detail});
      });
    }catch{instantUnavailable='startup_unavailable';log.warn('serve: instant Claude reviewer startup unavailable');}
  }
  // Hourly Opus audit (2026-10-28): beside the instant reviewer and on with it; CLAUDE_HOURLY_AUDIT=off stops it. At
  // most one tool-less Opus call per clock hour, only when a stream changed, within CLAUDE_HOURLY_AUDIT_DAILY_USD.
  // It starts only once the instant reviewer's startup tool probe passed, and closes with it otherwise.
  let hourlyAudit:ReturnType<NativeWorkerRuntime['hourlyAudit']>|undefined;
  if(runtime&&instantReviewer&&instantProbe&&process.env.CLAUDE_HOURLY_AUDIT!=='off'){
    try{
      const auditUsd=Number(process.env.CLAUDE_HOURLY_AUDIT_DAILY_USD);
      const audit=runtime.hourlyAudit({claude:createClaudeTransport({apiKey:process.env.CLAUDE_API_KEY??'',model:'claude-opus-5-5',effort:'medium',timeoutMs:180_000}),log,
        limits:Number.isFinite(auditUsd)&&auditUsd>0&&auditUsd<=20?{dailyUsdCap:auditUsd}:{}});
      hourlyAudit=audit;
      void instantProbe.then(result=>{if(result.ok&&!signal.aborted)audit.start();else void audit.close();},()=>void audit.close());
    }catch{log.warn('serve: hourly Opus audit startup unavailable');}
  }
  const nativeMcp = runtime ? {status:'off' as const} : createNativeMcpIntegration(process.env,()=>loadNativeMcpRuntimeSource(process.cwd(),runtimeIdentity()));
  const postgresReviewers = runtime ? undefined : createPostgresReviewerRuntime(process.env,undefined,nativeMcp.status==='on'?{mcp:nativeMcp.mcp}:{});
  // Publishing private endpoints for finite qualification must not activate
  // recurring delivery. These are local configuration facts, not evidence of
  // a connected cloud subscriber, successful delivery or completed review.
  const mcpCadenceFlag = runtime ? undefined : process.env.REVIEW_MCP_CADENCE;
  const mcpCadence = mcpCadenceFlag===undefined||mcpCadenceFlag===''||mcpCadenceFlag==='off'?'off'
    : mcpCadenceFlag==='on'?'on':'invalid';
  const mcpCadenceConfigured = mcpCadence==='on'&&nativeMcp.status==='on'&&!!postgresReviewers?.mcpEvents;
  const batchReviewer = runtime ? createCursorReviewerHandler({ token: process.env.CURSOR_REVIEW_TOKEN, store: runtime.batchReviewer }) : postgresReviewers?.batch;
  const scheduledReviewer = runtime ? createScheduledReviewerHandler({ token: process.env.SCHEDULED_REVIEW_TOKEN, store: runtime.scheduledReviewer }) : postgresReviewers?.scheduled;
  const server = http.createServer(async (req, res) => {
    // A malformed authority (`Host: [`) makes the URL constructor throw. This
    // handler is `async`, so that throw became an unhandled rejection: no
    // response was ever written and the socket stayed open, which an
    // unauthenticated client can repeat until the health server runs out of
    // connections. Parse defensively and close the request deterministically.
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
      res.end('bad request\n');
      return;
    }

    const reviewer = url.pathname === '/internal/cursor-review' ? batchReviewer
      : url.pathname === '/internal/scheduled-review' ? scheduledReviewer
      : ['/internal/mcp/batch','/.well-known/oauth-protected-resource/internal/mcp/batch'].includes(url.pathname)?postgresReviewers?.mcpBatch
      : ['/internal/mcp/scheduled','/.well-known/oauth-protected-resource/internal/mcp/scheduled'].includes(url.pathname)?postgresReviewers?.mcpScheduled:undefined;
    if (reviewer) {
      await own(() => withD1Label('review', () => reviewer.handle(req, res)));
      return;
    }
    if (url.pathname === '/mcp/corrections') {
      await own(() => withD1Label('review', () => corrections.handle(req, res)));
      return;
    }

    if (
      req.method === 'GET' &&
      (url.pathname === '/health' || url.pathname === '/ready' || url.pathname === '/monitor')
    ) {
      const snapshot = monitor.snapshot();
      const data = pollDataMonitor.snapshot();
      const youtubeStatus = youtubeStatusHealth();
      // /health remains the existing main-poll liveness check used by Render.
      // /ready also reports provider/data and chat readiness. An upstream outage
      // must not restart a healthy polling process. No DB read. Likewise a
      // database-wide stall the watchdog is deferring keeps /health up: a
      // Render restart would meet the same database. /ready stays false.
      // /monitor keeps the plain poll-loop status for any external monitor, so
      // a deferred stall still reads as an outage. Alerting itself is the Sentry
      // heartbeat also includes provider/data readiness so successful Twitch
      // work cannot hide a broken YouTube ingestion path.
      const ready =
        snapshot.ok && data.ready && !youtubeStatus.degraded && databaseStatus().schemaCompatible===true && (chatState === 'running' || chatState === 'disabled');
      const ok = url.pathname === '/ready' ? ready
        : url.pathname === '/monitor' ? snapshot.ok : snapshot.ok || databaseStallDeferred;
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...snapshot,
          ok,
          ready,
          release:runtimeIdentity(),
          database:databaseStatus(),
          // The PostgreSQL gateway has its own explicit opt-in; ordinary
          // PostgreSQL health payloads retain their existing shape while off.
          ...(runtime ? { reviewers: runtime.reviewerStatus() }
            : postgresReviewers!.status.writes==='off'?{}:{reviewers:postgresReviewers!.status}),
          ...(nativeMcp.status==='off'&&mcpCadence==='off'?{}:{nativeMcp:{configuration:nativeMcp.status,configured:!!postgresReviewers?.mcpEvents,cadence:mcpCadence,cadenceConfigured:mcpCadenceConfigured}}),
          watchdog:{deferredForDatabase:databaseStallDeferred},
          polling:{...pollConfiguration(),...pollCapacityMonitor.snapshot()},
          youtubeStatus,
          chat: { state: chatState, ...(chatQuarantines ? { quarantines: chatQuarantines() } : {}) },
          // Native D1 only: per-producer transport requests from memory (R6), no I/O.
          ...(runtime && url.pathname === '/monitor' ? { d1Transport: d1TransportMeter.snapshot() } : {}),
          // Corrections writer latch: refused writes, the fixed reason and since when.
          ...(runtime && url.pathname === '/monitor' && typeof runtime.correctionsWriterStatus === 'function' ? { correctionsWriter: runtime.correctionsWriterStatus() } : {}),
          ...(runtime && url.pathname === '/monitor' && claudeMode==='ordinary'
            ? {claudeReviewer:claudeStartupUnavailable?{enabled:true,inhibited:true,reason:'startup_unavailable'}:claudeReviewer?.status()} : {}),
          ...(runtime && url.pathname === '/monitor' && instantRequested
            ? {instantReviewer:instantUnavailable?{enabled:false,reason:instantUnavailable}:instantReviewer?.status()} : {}),
          ...(runtime && url.pathname === '/monitor' && hourlyAudit ? {hourlyAudit:hourlyAudit.status()} : {}),
          ...(runtime && url.pathname === '/monitor' && claudeMode==='replay'
            ? {claudeReplay:runtime.claudeReplayStatus()} : {}),
          ...(runtime && url.pathname === '/monitor' && claudeMode==='current'
            ? {claudeCurrentAcceptance:runtime.claudeCurrentAcceptanceStatus()} : {}),
          ...(runtime && url.pathname === '/monitor' && claudeMode==='blocked'
            ? {claudeCurrentAcceptance:{enabled:false,state:'conflicting_modes',pending:0}} : {}),
          websub: websubRenewalStatus(),
          classifier: {
            ...classifier.snapshot(),
            // False while classification is off or the primary model has no
            // key (the tick then skips silently as an empty queue).
            configured: process.env.STREAM_CLASSIFY_ENABLED === 'true' && hasKeyFor(DEFAULT_MODEL, classifierKeys()),
            pausedModels: activeModelPauses(),
            exhaustedModels: modelExhaustionRegistry.snapshot(),
          },
          data,
          // Keep the legacy fields for external probes that only display
          // age_s/threshold_s. They now describe completed poll ticks rather
          // than MAX(channel_platform_link.last_polled_at).
          latest:
            snapshot.lastSuccessfulTickAtMs == null
              ? null
              : new Date(snapshot.lastSuccessfulTickAtMs).toISOString(),
          age_s:
            snapshot.successfulTickAgeMs == null
              ? null
              : Math.floor(snapshot.successfulTickAgeMs / 1_000),
          threshold_s: Math.floor(snapshot.staleAfterMs / 1_000),
        }),
      );
      return;
    }

    // Default: keep-alive ping target. Cheap, no DB roundtrip — used by the
    // GitHub Actions keep-alive workflow every 5 min to defeat spin-down.
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ping')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('tsubaki worker active\n');
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found\n');
  });

  server.on('error', (err) => {
    log.error('serve: http server error', err);
  });

  try{await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      log.info('serve: http listening', { port });
      resolve();
    });
  });}catch(error){
    await relinquish();
    stopClaudeObserver?.();await claudeReviewer?.close();await claudeReplay?.close();await claudeCurrent?.close();await corrections.close();throw error;
  }

  // One nonblocking startup grace and one sealed intent read. This process
  // never constructs ordinary review after a terminal or unavailable replay.
  if(claudeReplay)void own(()=>withD1Label('review',()=>claudeReplay!.start())).catch(()=>log.warn('serve: historical Claude replay retained unknown work'));
  if(claudeCurrent)void own(()=>withD1Label('review',()=>claudeCurrent!.start())).catch(()=>log.warn('serve: current Claude acceptance retained unknown work'));

  const stopClaude=claudeReviewer&&!claudeStartupUnavailable?runPeriodic(()=>own(()=>withD1Label('review',()=>claudeReviewer!.tick())),{
    label:'Claude collaborator v0',intervalMs:30000,firstRunDelayMs:STARTUP_DELAY_MS,
    enabled:()=>!signal.aborted&&!claudeReviewer!.status().inhibited,signal,
  }):undefined;

  const stopWatchdog = createPollWatchdog({
    monitor,
    checkIntervalMs: WATCHDOG_INTERVAL_MS,
    databaseReachable: runtime ? runtime.databaseReachable : () => databaseReachable(),
    onDeferralChange: (deferring, snapshot) => {
      databaseStallDeferred = deferring;
      if (deferring && snapshot.reason === 'consecutive_failures' && snapshot.failureCause === 'database') {
        log.warn('serve: poll ticks are failing on the D1 side; deferring restart', {
          pollHealth: snapshot, maxDeferralMs: WATCHDOG_MAX_DEFERRAL_MS, cause: 'database_side_failures',
        });
      } else if (deferring) {
        log.warn('serve: poll loop unhealthy but the database does not answer a fresh connection; deferring restart', {
          pollHealth: snapshot, maxDeferralMs: WATCHDOG_MAX_DEFERRAL_MS,
        });
      } else {
        log.info('serve: watchdog deferral ended', { pollHealth: snapshot });
      }
    },
    onStalled: (snapshot) => {
      log.error('serve: poll watchdog detected a stalled loop; restarting', undefined, {
        pollHealth: snapshot,
      });
      onFatal();
    },
  });

  // A Sentry heartbeat while the loop and provider/data readiness are healthy.
  // These snapshots read in-memory state only. Inert without SENTRY_DSN, or when
  // SENTRY_CRON_MONITOR_JOB selects a daily job as the cron-monitor emitter.
  // Status uses `alertable`, not `degraded`: a video the provider definitively
  // omits keeps /ready false for the 15-20 minutes it takes to settle, which is
  // longer than the monitor's two-miss threshold and is not a stopped loop.
  const stopHeartbeat = startPollHeartbeat({
    snapshot: () => ({
      ...monitor.snapshot(),
      dataReady: pollDataMonitor.snapshot().ready,
      statusReady: !youtubeStatusHealth().alertable,
    }),
    signal,
  });

  // Schedule the poll loop after the deploy health check has had a chance
  // to land. We don't await it — runPoll spins until signal.aborted.
  const pollHandle = setTimeout(() => {
    if (signal.aborted) return;
    log.info('serve: starting poll loop');
    own(() => runPoll({ signal, observer: monitor, runtime: runtime?.poll, classifierDispatch: classifier })).catch((err) => {
      log.error('serve: poll loop crashed', err);
      onFatal();
    });
  }, STARTUP_DELAY_MS);

  // Chat-ingest reconcile loop. No-ops unless ENABLE_CHAT_INGEST=true.
  // Shares the same AbortSignal so SIGTERM tears everything down together.
  const chatHandle = setTimeout(() => {
    if (signal.aborted) return;
    log.info('serve: starting chat reconcile loop');
    own(() => withD1Label('chat', () => runChatReconcileLoop({ signal, store: runtime?.chat, onStateChange: (state) => { chatState = state; } }))).catch((err) => {
      chatState = 'degraded';
      log.error('serve: chat reconcile loop crashed', err);
    });
  }, STARTUP_DELAY_MS);

  // Clip freshness sweep. Lives in the daemon rather than a GitHub cron for
  // the reason poll.yml documents: the daemon is the always-on runner here,
  // and a second scheduler double-ingests. It reads RSS feeds, not the API,
  // so it costs no quota and cannot compete with live-stream polling.
  //
  // 30 minutes is the contract (see clip-rss.ts); YouTube edge-caches the
  // feed for 15, so sweeping faster returns staler data than it appears to.
  // First run shortly after boot so a redeploy doesn't leave up to 30 minutes
  // of clips unfetched.
  const stopClipSweep = runPeriodic(() => own(() => runSweepClips({ signal, store: runtime?.clips })), {
    label: 'clip sweep',
    intervalMs: CLIP_SWEEP_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS + 30_000,
    signal,
  });

  // WebSub lease renewal. Configuration, not a transient failure: without both
  // of these every run throws identically, so refuse once at boot rather than
  // logging the same error 48 times a day. render.yaml declares both on the
  // worker service.
  const websubConfigured = Boolean(process.env.PUBLIC_APP_URL && process.env.WEBSUB_SECRET);
  if (!websubConfigured) {
    log.warn('serve: websub renewal disabled', {
      reason: 'PUBLIC_APP_URL or WEBSUB_SECRET is not set',
      consequence: 'leases will expire and clip ingest falls back to the 30-minute sweep',
    });
  }

  // The daemon restarts ~4x/day; each restart is another chance to catch a
  // lease the previous container was down for, hence the boot-time first run.
  const stopWebsubRenew = runPeriodic(() => own(() => runWebsubRenew({ signal, store: runtime?.websub })), {
    label: 'websub renew',
    intervalMs: WEBSUB_RENEW_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS + 45_000,
    enabled: () => websubConfigured,
    signal,
  });

  // WebSub push drain — the near-live path. Cheap: one SELECT that usually
  // returns nothing, and an RSS read (0 quota) only when a push arrived. Runs
  // once near boot too, so pushes that landed during a restart window are
  // drained without waiting out the interval — but behind STARTUP_DELAY_MS
  // like every other boot-time job: drainClipPushes selects unprocessed rows
  // without claiming them, so a drain at t=0 races the outgoing container,
  // which is still ticking its own loop while this one passes its health
  // check. Both would fetch the same feeds and write the same upserts.
  const stopClipPush = runPeriodic(async () => {
    const res = await own(() => drainClipPushes({ signal, store: runtime?.clips }));
    if (res.events > 0) log.info('serve: drained clip pushes', res);
  }, {
    label: 'clip push drain',
    intervalMs: CLIP_PUSH_DRAIN_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS,
    signal,
  });

  // Native reviewer gate (REVIEW_NATIVE_WRITES). It also holds Cursor batch
  // dispatch until the reviewers are ready; that loop reads it per tick.
  if (runtime) {
    const reviewers = runtime.reviewerStatus();
    if (reviewers.writes === 'invalid') {
      log.warn('serve: REVIEW_NATIVE_WRITES is not on, report-only or off; native reviewer writes stay closed');
    }
    if (process.env.CURSOR_REVIEW_BATCH_ENABLED === 'true' && !reviewers.ready) {
      log.warn('serve: Cursor review batches held', { reason: 'native reviewers are not ready (REVIEW_NATIVE_WRITES)' });
    }
  }

  // Discord notification drain. Rows are enqueued by applyChannelSnapshot, so
  // this never reads stream state itself — the usual tick is one indexed
  // SELECT against a partial index that returns nothing. Boot-time run for the
  // same reason as the clip push drain, and behind the same startup delay for
  // a sharper version of the same reason: these rows become outbound Discord
  // webhooks, so a deploy-overlap double-drain is a duplicate ping in the
  // user's channel, not just wasted work. runPeriodic's try/catch is what
  // keeps a failure of the drain query itself from killing the daemon
  // (per-row errors are already swallowed inside drainNotifications).
  const stopCursorReviews = runPeriodic(async () => {
    const result = await own(() => drainCursorReviews({ signal, store: runtime?.cursor }));
    if (result.sent || result.expired) log.info('serve: Cursor review batches', result);
  }, {
    label: 'Cursor review batches',
    intervalMs: CURSOR_REVIEW_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS,
    enabled: () => cursorBatchDispatchEnabled(runtime?.reviewerStatus()),
    signal,
  });

  // Same daemon/cadence, independent completion: slow provider discovery must
  // never postpone delivery of Cursor's already-owned review batches. The
  // YouTube and Twitch passes are two loops of their own (Oct 2): a slow or
  // failing Twitch/history pass must never delay or defer the YouTube claims
  // that find CR Cup POVs, and each pass defers itself alone.
  const stopExternalLiveYoutube = runPeriodic(() => own(() => drainExternalLiveYoutube({ signal, database: runtime?.poll.classifier })), {
    label: 'external live youtube',
    intervalMs: CURSOR_REVIEW_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS,
    enabled: () => process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1',
    signal,
  });
  const stopExternalLiveTwitch = runPeriodic(() => own(() => drainExternalLiveTwitch({ signal, database: runtime?.poll.classifier })), {
    label: 'external live twitch',
    intervalMs: CURSOR_REVIEW_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS,
    enabled: () => process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1',
    signal,
  });

  const stopNotify = runPeriodic(async () => {
    const res = await own(() => drainNotifications({ signal, store: runtime?.notifications }));
    if (res.sent + res.skipped + res.failed > 0) {
      log.info('serve: drained notifications', { ...res });
    }
  }, {
    label: 'notification drain',
    intervalMs: NOTIFY_DRAIN_INTERVAL_MS,
    firstRunDelayMs: STARTUP_DELAY_MS,
    signal,
  });
  // Eligibility is process-local; the ticker enters PostgreSQL only once in
  // an eligible current slot and reserves durable control before Auth/read.
  // The independent cadence opt-in reuses this daemon's periodic helper.
  // Endpoints/subscriptions alone install no event timer or startup catchup.
  const stopMcpEvents = mcpCadenceConfigured ? runPeriodic(() => own(() => postgresReviewers.mcpEvents!.tick()), {
    label:'native reviewer events',intervalMs:30000,firstRunDelayMs:STARTUP_DELAY_MS,
    enabled:()=>!signal.aborted,signal,
  }) : undefined;

  // Daily jobs. Unlike the sweeps above these can't key off process uptime —
  // the container restarts ~4×/day — so the slot marker lives in Postgres and
  // this interval only asks "is the current slot unclaimed?". Sequential so two
  // quota-consuming jobs never overlap, and runPeriodic re-arms only after the
  // pass finishes, so a long one (a playlist walk can take ~35 min) delays the
  // next slot check rather than running alongside itself. tickDailyJob never
  // throws.
  let authSyncFailureReported=false;
  const stopDailyJobs = runPeriodic(async () => {
    if(!authSyncFailureReported) {
      try { await own(async () => { await runtime?.authSync?.tick(signal); }); }
      catch(error) { authSyncFailureReported=true;log.error('Auth identity delivery stopped; existing daily jobs continue',error); }
    }
    for (const job of dailyJobs) {
      if (signal.aborted) break;
      await own(() => tickDailyJob(job, signal, runtime?.daily));
    }
  }, {
    label: 'daily jobs',
    intervalMs: DAILY_JOB_CHECK_INTERVAL_MS,
    firstRunDelayMs: DAILY_JOB_CHECK_INTERVAL_MS,
    signal,
  });

  // Park here until shutdown.
  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

  log.info('serve: shutting down');
  // Hand the corrections writer over first (Oct 13): Render stops this process once its replacement is healthy,
  // and the reviewers' in-flight work awaited below can outlast the stop grace, which left the lease held until
  // it went stale (about 7 minutes of refused writes after every worker deploy). Bounded to a few seconds.
  await relinquish();
  clearTimeout(pollHandle);
  clearTimeout(chatHandle);
  stopClipSweep();
  stopWebsubRenew();
  stopClipPush();
  stopNotify();
  stopMcpEvents?.();
  stopClaude?.();stopClaudeObserver?.();stopInstantObserver?.();
  stopCursorReviews();
  stopExternalLiveYoutube();
  stopExternalLiveTwitch();
  stopDailyJobs();
  stopWatchdog();
  stopHeartbeat();
  // Cancels the hourly audit's timer now; a run in flight is awaited with the other reviewers below.
  const hourlyAuditClosed=hourlyAudit?.close();

  // Close admission before waiting for producers; each native handler drains
  // already admitted requests. HTTP sockets get the existing five-second bound.
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  const httpDeadline = new Promise<void>(resolve => {
    closeTimer = setTimeout(() => { server.closeAllConnections(); resolve(); }, 5000);
    closeTimer.unref?.();
  });
  // Stop the private client and await its original work before closing the
  // same correction lane used by the live interim HTTP client.
  await claudeReviewer?.close();
  await instantReviewer?.close();
  await hourlyAuditClosed;
  await claudeReplay?.close();
  await claudeCurrent?.close();
  await Promise.all([
    Promise.race([closed, httpDeadline]),
    corrections.close(), batchReviewer?.close(), scheduledReviewer?.close(),
  ]);
  clearTimeout(closeTimer);
  if (runtime) {
    await Promise.allSettled([...pending]);
    await runtime.poll.classifier.drainDemandWrites();
    await runtime.poll.quota.drain();
    await runtime.close();
  }
}
