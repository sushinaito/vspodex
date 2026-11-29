import {runAuthIdentityRecover} from './cli/auth-identity-recover';
import {parseAuthIdentityDeleteArgs,runAuthIdentityDelete} from './cli/auth-identity-delete';
import {parseChatQuarantineArgs,runChatQuarantine} from './cli/chat-quarantine';
import { parseYouTubeStatusModeArgs, runYouTubeStatusMode } from './cli/youtube-status-mode';
import { parseExternalLiveControlArgs, runExternalLiveControl } from './cli/external-live-control';
import { parseEndAndHideStreamArgs, runEndAndHideStream } from './cli/end-and-hide-stream';
import { parseCollaboratorDeleteArgs, runCollaboratorDelete } from './cli/collaborator-delete';
import { parseYouTubeAvailabilityArgs, runYouTubeAvailability } from './cli/youtube-availability';
import { assertNativeOperatorRepairStores } from './lib/commands/operator-repair-store';
/**
 * Tsubaki worker entrypoint. A single binary with subcommands so the same
 * Docker image (in M3) can run different roles via the `command` setting.
 *
 * Usage:
 *   tsukimi-worker serve                    # HTTP server + poll loop (Render daemon)
 *   tsukimi-worker poll                     # Continuous polling loop (always-on)
 *   tsukimi-worker websub-renew             # One-shot: re-subscribe stale WebSub leases
 *   tsukimi-worker seed-vspo                # One-shot: seed the VSpo channel roster
 *   tsukimi-worker backfill-archives        # One-shot: ingest historical YT livestreams
 *   tsukimi-worker seed-music               # One-shot: backfill music catalog from archives
 *   tsukimi-worker sync-music-playlist       # Daily: backfill approved music from curated playlist
 *   tsukimi-worker classify-streams         # Drain the LLM classification queue (gated on STREAM_CLASSIFY_ENABLED)
 *   tsukimi-worker detect-events            # Backfill collab events (hashtag/bracket; --overlap-only for the live sweep)
 *   tsukimi-worker backfill-chat            # Backfill chat events from archived streams via masterchat replay
 *   tsukimi-worker backfill-external-streams # One-shot: spawn temp watch pages for approved external_streamer rows (--id <uuid> repeatable, --refresh-ended)
 *   tsukimi-worker cleanup-phantom-collabs   # One-shot: purge pre-filter regex phantoms from stream_collaborator (--dry-run, --limit <N>; --reverse-mentions purges ended-stream reverse-mention phantoms via the live footer-gate)
 *   tsukimi-worker refresh-channel-playlists # Daily: snapshot streamer-curated YT playlists
 *   tsukimi-worker refresh-category-art     # Daily: Twitch box art for the /category wall
 *   tsukimi-worker prune-viewer-snapshots    # Daily: delete stream_viewer_snapshot rows >180d old
 *   tsukimi-worker discover-clip-channels    # Monthly: search.list sweep for licensed 切り抜き channels (--dry-run, --max-units N, --pages N, --query "…")
 *   tsukimi-worker sweep-clips               # Every 30m: RSS freshness sweep over approved clip channels (0 quota)
 *   tsukimi-worker poll-clips                # Daily: deep playlistItems sweep + licence recheck + orphan re-attribution
 *   tsukimi-worker backfill-clips            # One-shot: walk a newly-approved clip channel's full history (--limit N, --max-videos N, --channel UC…)
 *   tsukimi-worker backfill-clip-spans       # One-shot: mine source time windows from stored descriptions (0 quota) (--dry-run, --limit N)
 *   tsukimi-worker reconcile-scheduled       # One-shot: drain streams stuck at 'scheduled' (members-only / deleted) (--limit N, --max-batches N)
 *   tsukimi-worker youtube-availability      # Native D1 only: members-only tags from UUMO playlists (--mode run|daily|backfill-members, --channel <slug>…, --max-units N, --dry-run, --state <file>)
 *   tsukimi-worker drain-notifications       # One-shot: flush notification_outbox to the Discord webhook (--dry-run, --limit N)
 *   tsukimi-worker auth-identity-delete      # Operator, native D1 only: D1-first account deletion barrier (--auth-id, --profile-id <uuid|none>, --operation-id)
 *   tsukimi-worker chat-quarantine           # Operator, native D1 only: inspect (--stream-id <uuid>) or --release a chat stream quarantined after an unknown commit outcome
 *   tsukimi-worker d1-soak --minutes N       # Staging D1 only: replay soak of the daemon producers (≤360 min); refuses provider credentials, routes every fetch
 *   tsukimi-worker youtube-status-mode       # Operator: show, or plan/--apply one runbook-allowed status mode transition (--generation, --mode, --paused|--unpaused, --drained)
 *   tsukimi-worker external-live-control     # Operator: show, or plan/--apply --enable|--disable of external_live_control
 *   tsukimi-worker end-and-hide-stream       # Operator: end and hide (upstream_gone) a ghost live YouTube stream (--video-id, --end-at, --evidence)
 *   tsukimi-worker collaborator-delete       # Operator: delete one stream_collaborator row (--collaborator-id, --reason, --evidence; --apply --approved-by)
 */
import { createPostgresWorkerQuotaRuntime, installWorkerYouTubeQuotaRuntime, type WorkerYouTubeQuotaRuntime } from './lib/youtube-quota-runtime';
import { selectWorkerBackend } from './lib/worker-backend';
import type { NativeWorkerRuntime } from './lib/d1-worker-runtime';
import { closeDb } from './lib/db';
import { captureWorkerError, flushSentry, initSentry } from './lib/sentry';
import { runPoll } from './cli/poll';
import { runYouTubeStatusReconciliation } from './lib/youtube-status';
import { runServe } from './cli/serve';
import { nativeInitMode } from './cli/native-init';
import { runWebsubRenew } from './cli/websub-renew';
import { runSeedVspo } from './cli/seed-vspo';
import { runBackfillArchives } from './cli/backfill-archives';
import { runSeedMusic } from './cli/seed-music';
import { runSyncMusicPlaylist } from './cli/sync-music-playlist';
import { runClassifyStreams } from './cli/classify-streams';
import { runDetectEvents } from './cli/detect-events';
import { runBackfillChat } from './cli/backfill-chat';
import { runBackfillExternalStreams } from './cli/backfill-external-streams';
import { runCleanupPhantomCollabsCli } from './cli/cleanup-phantom-collabs';
import { runRefreshChannelPlaylists } from './cli/refresh-channel-playlists';
import { runRefreshCategoryArt } from './cli/refresh-category-art';
import { runPruneViewerSnapshots } from './cli/prune-viewer-snapshots';
import { runDiscoverClipChannels } from './cli/discover-clip-channels';
import { runPollClips } from './cli/poll-clips';
import { runSweepClips } from './cli/sweep-clips';
import { runBackfillClips } from './cli/backfill-clips';
import { runBackfillClipSpans } from './cli/backfill-clip-spans';
import { runReconcileScheduled } from './cli/reconcile-scheduled';
import { runDrainNotifications } from './cli/drain-notifications';
import { prepareD1Soak, runD1Soak } from './cli/d1-soak';
import { withD1Label } from './lib/d1-transport-meter';

const cmd = process.argv[2];

const commands = {
  'auth-identity-recover':runAuthIdentityRecover,
  'auth-identity-delete':runAuthIdentityDelete,
  'chat-quarantine':runChatQuarantine,
  serve: runServe,
  poll: runPoll,
  'websub-renew': runWebsubRenew,
  'seed-vspo': runSeedVspo,
  'backfill-archives': runBackfillArchives,
  'seed-music': runSeedMusic,
  'sync-music-playlist': runSyncMusicPlaylist,
  'classify-streams': runClassifyStreams,
  'detect-events': runDetectEvents,
  'backfill-chat': runBackfillChat,
  'backfill-external-streams': runBackfillExternalStreams,
  'cleanup-phantom-collabs': runCleanupPhantomCollabsCli,
  'refresh-channel-playlists': runRefreshChannelPlaylists,
  'refresh-category-art': runRefreshCategoryArt,
  'prune-viewer-snapshots': runPruneViewerSnapshots,
  'discover-clip-channels': runDiscoverClipChannels,
  'poll-clips': runPollClips,
  'sweep-clips': runSweepClips,
  'backfill-clips': runBackfillClips,
  'backfill-clip-spans': runBackfillClipSpans,
  'reconcile-scheduled': runReconcileScheduled,
  'youtube-status-reconcile': runYouTubeStatusReconciliation,
  'drain-notifications': runDrainNotifications,
  // Native only; refused below before any I/O on PostgreSQL.
  'd1-soak': async () => { throw new Error('d1-soak requires the native D1 backend'); },
  'youtube-status-mode': runYouTubeStatusMode,
  'external-live-control': runExternalLiveControl,
  'end-and-hide-stream': runEndAndHideStream,
  'collaborator-delete': runCollaboratorDelete,
  // Native only; refused below before any I/O on PostgreSQL.
  'youtube-availability': async () => { throw new Error('youtube-availability requires the native D1 backend'); },
} as const;

// Operator repairs: read-only unless --apply; arguments are refused before any I/O on either backend.
const OPERATOR_REPAIR_ARGS: Partial<Record<keyof typeof commands, (args: readonly string[]) => unknown>> = {
  'youtube-status-mode': parseYouTubeStatusModeArgs,
  'external-live-control': parseExternalLiveControlArgs,
  'end-and-hide-stream': parseEndAndHideStreamArgs,
  'collaborator-delete': parseCollaboratorDeleteArgs,
};

type Command = keyof typeof commands;

function isCommand(c: string | undefined): c is Command {
  return typeof c === 'string' && Object.hasOwn(commands, c);
}

if (!isCommand(cmd)) {
  console.error('Usage: tsukimi-worker <command>');
  console.error('Commands: ' + Object.keys(commands).join(', '));
  process.exit(2);
}

// d1-soak: refuse a non-staging or credentialed environment, then route every
// fetch, before Sentry, a backend or an adapter exists (it refuses SENTRY_DSN).
let soak: ReturnType<typeof prepareD1Soak> | undefined;
if (cmd === 'd1-soak') {
  try { soak = prepareD1Soak(process.env, process.argv.slice(3)); }
  catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exit(2); }
}

// Sentry, once the command is known so every event carries its role. Inert
// without SENTRY_DSN. Must come before the handlers below, which report
// through it.
initSentry(cmd);

// Graceful shutdown.
const ac = new AbortController();
process.on('SIGINT', () => {
  console.log('\nReceived SIGINT, shutting down...');
  ac.abort();
});
process.on('SIGTERM', () => {
  console.log('Received SIGTERM, shutting down...');
  ac.abort();
});

// Resilience for the long-running daemon roles. A stray async rejection —
// e.g. a transient Postgres statement timeout during the cold-start window,
// where the poll loop and chat reconcile loop both hit the DB at once and a
// sibling promise rejects unawaited — must NOT crash the process. Every poll
// and chat tick is idempotent and individually try/caught, so we log loudly
// and keep the loop alive. Without this, one unhandled boot-window rejection
// took the whole worker down and Render's free tier needed ~10 min to cold-
// start a replacement — surfacing as multi-minute gaps in every time series.
// One-shot commands (backfills, daily crons) deliberately keep the default
// fail-fast behaviour so a failed run still exits non-zero.
const LONG_RUNNING: ReadonlySet<Command> = new Set(['serve', 'poll']);
if (isCommand(cmd) && LONG_RUNNING.has(cmd)) {
  // These are the faults worth spending quota on: swallowing them is what
  // keeps the daemon alive, but it also made them invisible. Reporting happens
  // here rather than via Sentry's default integrations so the swallow and the
  // report stay one decision (see lib/sentry.ts).
  process.on('unhandledRejection', (reason) => {
    captureWorkerError('worker: unhandled promise rejection (keeping process alive)', reason, {
      command: cmd,
    });
  });
  process.on('uncaughtException', (err) => {
    captureWorkerError('worker: uncaught exception (keeping process alive)', err, {
      command: cmd,
    });
  });
}

let native: NativeWorkerRuntime | undefined;
let youtubeQuota: WorkerYouTubeQuotaRuntime | undefined;
let postgresSelected = false;
const onFatal = () => {
  process.exitCode = 1;
  ac.abort();
  setTimeout(() => process.exit(1), 15_000).unref();
};

try {
  native = selectWorkerBackend();
  if(cmd==='auth-identity-recover'&&!native?.authSync)throw Error('Auth recovery requires enabled native delivery');
  if(cmd==='auth-identity-delete'){
    // Refuse before any storage I/O: the PostgreSQL procedure stays the pre-cutover path.
    if(!native)throw Error('Auth identity deletion requires the native D1 backend; before cutover use the PostgreSQL procedure in docs/runbook-account-deletion.md');
    parseAuthIdentityDeleteArgs(process.argv.slice(3));
  }
  if(cmd==='chat-quarantine'){
    // Refuse before any storage I/O: only native ingestion records a quarantine.
    if(!native)throw Error('Chat quarantine requires the native D1 backend; PostgreSQL chat ingestion records no quarantine');
    parseChatQuarantineArgs(process.argv.slice(3));
  }
  if(cmd==='youtube-availability'){
    // Refuse before any storage or provider I/O: only native D1 has the lane, and arguments are checked first.
    if(!native)throw Error('youtube-availability requires the native D1 backend');
    parseYouTubeAvailabilityArgs(process.argv.slice(3));
  }
  OPERATOR_REPAIR_ARGS[cmd]?.(process.argv.slice(3));
  postgresSelected = !native;
  // An incomplete operator port must fail before startup I/O, never select a
  // legacy implementation against the authoritative PostgreSQL database.
  const nativeCommands: Partial<Record<Command, () => Promise<unknown>>> = native ? {
    'auth-identity-recover': () => runAuthIdentityRecover({runtime:native,args:process.argv.slice(3),signal:ac.signal}),
    'auth-identity-delete': () => runAuthIdentityDelete({runtime:native,args:process.argv.slice(3),signal:ac.signal}),
    'chat-quarantine': () => runChatQuarantine({store:native!.commands.chatQuarantine,args:process.argv.slice(3),signal:ac.signal}),
    serve: () => runServe({ signal: ac.signal, onFatal, runtime: native }),
    poll: () => runPoll({ signal: ac.signal, runtime: native!.poll }),
    'websub-renew': () => runWebsubRenew({ signal: ac.signal, store: native!.websub }),
    'sync-music-playlist': () => runSyncMusicPlaylist({ signal: ac.signal, store: native!.musicPlaylist }),
    'classify-streams': () => runClassifyStreams({ signal: ac.signal, storage: native!.poll.classifier }),
    'backfill-chat': () => runBackfillChat({ signal: ac.signal, store: native!.chat }),
    'refresh-channel-playlists': () => runRefreshChannelPlaylists({ signal: ac.signal, store: native!.channelPlaylists }),
    'refresh-category-art': () => runRefreshCategoryArt({ signal: ac.signal, store: native!.categoryArt }),
    'poll-clips': () => runPollClips({ signal: ac.signal, store: native!.clips }),
    'sweep-clips': () => runSweepClips({ signal: ac.signal, store: native!.clips }),
    'reconcile-scheduled': () => runReconcileScheduled({ signal: ac.signal, store: native!.poll.repair }),
    'youtube-status-reconcile': () => runYouTubeStatusReconciliation({ signal: ac.signal }, native!.poll.status),
    'prune-viewer-snapshots': () => runPruneViewerSnapshots({ signal: ac.signal, store: native!.operators }),
    'backfill-clip-spans': () => runBackfillClipSpans({ signal: ac.signal, store: native!.operators }),
    'drain-notifications': () => runDrainNotifications({ signal: ac.signal, store: native!.notifications }),
    'cleanup-phantom-collabs': () => runCleanupPhantomCollabsCli({ signal: ac.signal, store: native!.commands.phantomCleanup }),
    'discover-clip-channels': () => runDiscoverClipChannels({ signal: ac.signal, store: native!.commands.clipDiscovery }),
    'seed-vspo': () => runSeedVspo({ signal: ac.signal, store: native!.commands.rosterSeed }),
    'detect-events': () => runDetectEvents({ signal: ac.signal, store: native!.commands.eventBackfill }),
    'seed-music': () => runSeedMusic({ signal: ac.signal, store: native!.commands.musicSeed }),
    'backfill-archives': () => runBackfillArchives({ signal: ac.signal, store: native!.commands.archiveBackfill }),
    'backfill-external-streams': () => runBackfillExternalStreams({ signal: ac.signal, store: native!.commands.externalBackfill }),
    'backfill-clips': () => runBackfillClips({ signal: ac.signal, store: native!.commands.clipBackfill }),
    'd1-soak': () => runD1Soak({ runtime: native!, signal: ac.signal, minutes: soak!.minutes, router: soak!.router }),
    'youtube-status-mode': () => runYouTubeStatusMode({ signal: ac.signal, store: native!.commands.youtubeStatusMode }),
    'external-live-control': () => runExternalLiveControl({ signal: ac.signal, store: native!.commands.externalLiveControl }),
    'end-and-hide-stream': () => runEndAndHideStream({ signal: ac.signal, store: native!.commands.endAndHide }),
    'collaborator-delete': () => runCollaboratorDelete({ signal: ac.signal, store: native!.commands.collaboratorDelete }),
    'youtube-availability': () => runYouTubeAvailability({ signal: ac.signal, lane: native!.poll.availability,
      quotaSnapshot: native!.poll.quota.snapshot, args: process.argv.slice(3) }),
  } : {};
  const nativeCommand = nativeCommands[cmd];
  if (native && !nativeCommand) throw new Error(`Command '${cmd}' has no verified native database implementation`);
  // A repair given no store selects PostgreSQL, so the native ones must all be present.
  if (native && OPERATOR_REPAIR_ARGS[cmd]) assertNativeOperatorRepairStores(native.commands);
  youtubeQuota = installWorkerYouTubeQuotaRuntime(native?.poll.quota ?? createPostgresWorkerQuotaRuntime());
  if (native) {
    // The operator commands may run while the identity seed is closed: a
    // deletion barrier must be settable at any time, recovery inspects it.
    // serve is the one command that owns the corrections writer.
    await withD1Label('startup', () => native!.initialize(ac.signal, nativeInitMode(cmd)));
    await nativeCommand!();
  } else if (cmd === 'serve') {
    // serve owns the graceful-shutdown path (poll loop stop, chat pool flush,
    // server drain), so a fatal poll/watchdog error must trip THAT path rather
    // than a bare process.exit that skips the final chat flush. onFatal marks a
    // non-zero exit, aborts the shared signal to unwind the loops cleanly, then
    // arms a 15s hard-exit fallback — needed both as a wedge guard AND because
    // the warm DB pool (idleTimeout:0) keeps the event loop alive, so the
    // process won't exit on its own once shutdown finishes.
    await runServe({
      signal: ac.signal,
      onFatal,
    });
  } else {
    await commands[cmd]({ signal: ac.signal });
  }
  console.log(`Command '${cmd}' completed.`);
} catch (err) {
  captureWorkerError(`Command '${cmd}' failed`, err, { command: cmd });
  // Daemons keep their original fail-fast hard exit. One-shots fall through to
  // the teardown below so the pool is closed before exiting non-zero.
  // Flush first either way: the transport is async, so process.exit() would
  // drop the event we just queued.
  if (LONG_RUNNING.has(cmd)) {
    ac.abort();
    // serve's first writer initialization is this entrypoint's own: a failure after its claim (even one of unknown
    // outcome) hands the lease over here, since close refuses to release from a latched lane. No-op otherwise.
    await native?.relinquishCorrectionsWriter().catch(() => {});
    await native?.poll.classifier.drainDemandWrites();
    await youtubeQuota?.drain();
    await native?.close();
    await flushSentry();
    process.exit(1);
  }
  process.exitCode = 1;
}

await native?.poll.classifier.drainDemandWrites();
await youtubeQuota?.drain();
await native?.close();

// One-shot commands must release the shared DB pool so the process can exit.
// The pool is held open with idleTimeout:0 (warm-hold for the daemon, PR #488);
// without an explicit close its open socket keeps the event loop alive until
// the GitHub Actions job timeout SIGKILLs the run — surfacing as a "cancelled"
// run and silently stopping websub lease renewal + snapshot pruning since #488
// merged (2026-05-30). serve/poll deliberately keep the pool warm and only
// reach here when they exit on their own.
if (!LONG_RUNNING.has(cmd)) {
  await flushSentry();
  if (postgresSelected) await closeDb();
  process.exit(process.exitCode ?? 0);
}
