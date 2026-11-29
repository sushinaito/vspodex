import { createInstantReviewSpendLedger } from '../review/instant-review-budget';
import {createAuthIdentitySync,createD1AuthIdentityStore,type AuthSyncOptions} from '@tsukimi/db/d1';
import {randomUUID} from 'node:crypto';
import {createAuthIdentityDelivery,type AuthDeletionSource} from './auth-identity/delivery';
import {createAuthIdentityReconciliation,createD1AuthReconcileStore,type AuthAdminConfig} from './auth-identity/reconcile';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { POSTGRES_TEXT_PROFILE, withD1YouTubeCommit, reserveD1ReviewProviderUse } from '@tsukimi/db/d1';
import { createD1PollRuntime } from './d1-poll-runtime';
import { youtubeAdapter } from '@tsukimi/platform';
import { createAvatarAdmission, createRosterAvatars } from '../review/roster-avatars';
import { log } from './log';
import { assertNativePollRuntime } from './poll-runtime';
import { createD1ChatStore } from './chat/d1-store';
import { assertChatStore } from './chat/store';
import { createD1ClipJobsStore } from './clip/d1-jobs';
import { createD1WebsubRenewalStore } from './websub-renewal-store';
import { createD1NotificationStore } from './d1-notification-store';
import { assertNotificationStore } from './notification-store';
import { createD1CursorReviewDrain } from './d1-cursor-review-drain';
import { createD1DailyJobStore } from './d1-durable-schedule';
import { createD1CategoryArtStore } from './d1-category-art';
import { createD1ChannelPlaylistStore } from './d1-channel-playlists';
import { assertChannelPlaylistStore } from './channel-playlist-store';
import { createD1MusicPlaylistStore } from './d1-music-playlist';
import { createD1OperatorStore } from './operators/d1-store';
import { assertOperatorStore } from './operators/store';
import { createD1PhantomCleanupStore } from './commands/d1-phantom-cleanup';
import { assertPhantomCleanupStore } from './commands/phantom-cleanup-store';
import { createD1ClipDiscoveryStore } from './commands/d1-clip-discovery';
import { createD1RosterSeedStore } from './commands/d1-roster-seed';
import { createD1EventBackfillStore } from './commands/d1-event-backfill';
import { createD1MusicSeedStore } from './commands/d1-music-seed';
import { createD1ClipBackfillStore } from './commands/d1-clip-backfill';
import { createD1ArchiveBackfillStore } from './commands/d1-archive-backfill';
import { createD1ExternalBackfillStore } from './commands/d1-external-backfill';
import { createD1ChatQuarantineStore } from './commands/d1-chat-quarantine';
import { createD1SoakMirrorSource } from './soak/d1-mirror-source';
import { createD1OperatorRepairStores } from './commands/d1-operator-repairs';
import { assertNativeOperatorRepairStores } from './commands/operator-repair-store';
import { assertMusicPlaylistStore } from './music-playlist-store';
import { createNativeReviewStore,correctionsQuiescent,correctionsFenceHolds,claimCorrectionsWriter,renewCorrectionsWriter,releaseCorrectionsWriter } from '../review/store-native';
import {createProviderTools} from '../review/provider-tools';
import { createTrackedCorrectionBinding, CORRECTION_FENCE_MS } from '../review/correction-binding';
import { createCorrectionDispatch } from '../review/correction-dispatch';
import { createClaudeReviewRuntime } from '../review/claude-review-runtime';
import {createClaudeReplayStartup} from '../review/claude-review-replay-startup';
import {createClaudeCurrentStartup} from '../review/claude-review-current-startup';
import type {ClaudeCurrentAuditSink} from '../review/claude-review-current-audit';
import type { ClaudeReviewerBuildIdentity } from '../review/claude-review-profile';
import { createNativeCursorReviewer } from '../review/cursor-native';
import { createNativeScheduledReviewer } from '../review/scheduled-native';
import { createInstantReviewer, SQL as INSTANT_SQL, type InstantReviewerDeps } from '../review/instant-reviewer';
import { createHourlyAudit, d1HourlyAuditStore, type HourlyAuditDeps } from '../review/hourly-audit';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
export interface NativeWorkerOptions {
  textProfile: string;
  catalogHash: string;
  snapshotId: string;
  dailyLimit?: number;
  authSync?: {config:AuthSyncOptions;source:AuthDeletionSource};
  /** Supabase Auth Admin API for the daily read-only reconciliation; absent means the job reports itself unconfigured. */
  authAdmin?: AuthAdminConfig;
  /** REVIEW_NATIVE_WRITES as configured. Only exactly 'on' opens reviewer product writes;
   * exactly 'report-only' makes the batch and scheduled reviewers ready without them. */
  reviewWrites?: string;
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object' || !('success' in value) || value.success !== true
    || !('results' in value) || !Array.isArray(value.results) || value.results.length > 1
    || value.results.some(row => !row || typeof row !== 'object' || Array.isArray(row))
    || Buffer.byteLength(JSON.stringify(value.results)) > 1024) throw new Error('Unknown native worker contract receipt');
  return value.results as Record<string, unknown>[];
}

/** One trusted composition for every daemon producer. Construction performs no
 * I/O. The caller supplies the verified import identity; initialize checks it
 * once before any producer starts. No environment flag selects this by itself.
 */
export function createD1WorkerRuntime(binding: Binding, options: NativeWorkerOptions) {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function'
    || options?.textProfile !== POSTGRES_TEXT_PROFILE.id || !/^[a-f0-9]{64}$/.test(options.catalogHash)
    || typeof options.snapshotId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(options.snapshotId)) {
    throw new Error('Invalid native worker import configuration');
  }
  if(options.authSync&&(options.authSync.config.catalogHash!==options.catalogHash||options.authSync.config.snapshotId!==options.snapshotId))throw Error('Auth runtime import binding mismatch');
  const authTarget=options.authSync?createAuthIdentitySync(binding,options.authSync.config):undefined;
  const authSync=options.authSync?createAuthIdentityDelivery(options.authSync.source,authTarget!,options.authSync.config):undefined;
  const poll = createD1PollRuntime(binding, options);
  // Clips read the poll runtime's cached quota snapshot instead of their own.
  const clips = createD1ClipJobsStore(binding, { quotaSnapshot: poll.quota.snapshot });
  const status = { storage: 'd1' as const, schemaCompatible: null as boolean | null };
  // Unset, empty and 'off' close reviewer writes; any other value also closes them and is reported.
  // 'report-only' lets the batch and scheduled reviewers run (ready) with every product write refused;
  // the Grok corrections writer is ready only when it can write, as on PostgreSQL.
  const reviewWrites = options.reviewWrites === 'on' ? 'on' as const
    : options.reviewWrites === 'report-only' ? 'report-only' as const
    : [undefined, '', 'off'].includes(options.reviewWrites) ? 'off' as const : 'invalid' as const;
  const reviewMode = reviewWrites === 'on' ? 'write' as const : 'report-only' as const;
  const reviewReady = reviewWrites === 'on' || reviewWrites === 'report-only';
  const originalReviewWrites=options.reviewWrites;
  const identity=Object.freeze({snapshotId:options.snapshotId,catalogHash:options.catalogHash});
  // Dedicated tracking covers corrections only. Other producer bindings keep
  // their existing owners, ledgers and physical-drain contracts.
  // In write mode every corrections batch carries a D1-enforced deadline
  // (CORRECTION_FENCE_MS) and this process's writer id. Other modes claim no
  // writer, so D1 would refuse their fence as another owner's, reads included;
  // they refuse product writes before admission, so only accounting writes go
  // unfenced there. Only the serving process claims the writer
  // (initialize with correctionsWriter), and only from a released or stale lease;
  // it renews the lease every minute and releases it on a clean close. D1 refuses
  // every other owner's batch.
  const writerId=randomUUID();
  // relinquishing: shutdown began; a recovery check in flight must not go on to claim the lease.
  let correctionsWriter=false,writerReleased=false,relinquishing=false,writerTick:ReturnType<typeof setInterval>|undefined,relinquished:Promise<boolean>|undefined;
  const trackedCorrections=createTrackedCorrectionBinding(binding,reviewMode==='write'?{fence:{windowMs:CORRECTION_FENCE_MS,owner:writerId}}:{});
  // Reviewer provider tools: the worker's own Twitch app credentials, and a
  // dedicated reviewer alert webhook (never the stream-announcement one). Each
  // lookup and alert is reserved in D1 first, so restarts keep the bounds.
  const providers=createProviderTools({
    twitch:process.env.TWITCH_CLIENT_ID&&process.env.TWITCH_CLIENT_SECRET?{clientId:process.env.TWITCH_CLIENT_ID,clientSecret:process.env.TWITCH_CLIENT_SECRET}:null,
    alertWebhookUrl:process.env.REVIEW_ALERT_WEBHOOK_URL||null,
    reserve:input=>reserveD1ReviewProviderUse(trackedCorrections.binding,input),
  });
  const nativeCorrections=createNativeReviewStore(trackedCorrections.binding,{mode:reviewMode,providers});
  // An unknown outcome latches reviewer writes. They reopen on their own after
  // the quiet period, by when the D1 deadline fence guarantees that no batch
  // dispatched before the latch can still commit, once this process holds the
  // writer claim and no corrections command is in flight.
  const corrections={storage:'d1' as const,...createCorrectionDispatch({
    ...nativeCorrections,whenIdle:trackedCorrections.whenIdle,status:trackedCorrections.status,
  },{recovery:{
    quietMs:180_000,fenceMs:CORRECTION_FENCE_MS,
    // Recovery re-proves the fence itself, takes the writer over (only the serving
    // process, and never from a live lease of another process), then checks that
    // no command is in flight.
    verify:async()=>correctionsWriter&&!relinquishing&&await correctionsFenceHolds(trackedCorrections.binding)
      &&!relinquishing&&await claimCorrectionsWriter(trackedCorrections.binding,writerId)==='owned'&&await correctionsQuiescent(trackedCorrections.binding),
    renew:()=>renewCorrectionsWriter(trackedCorrections.binding,writerId),
    // On shutdown (relinquish), at once: one plain statement on the unfenced binding.
    release:()=>releaseCorrectionsWriter(binding,writerId),
    onEvent:event=>{
      const fields={reason:event.reason,tool:event.tool,since:new Date(event.sinceMs).toISOString()};
      // Operator commands never write corrections, and losing the writer to a newer
      // process is the normal end of a deploy's old instance.
      if(event.type==='latched'&&event.reason==='not_writer')log.info('corrections: not the serving process; corrections writes refused',fields);
      else if(event.type==='latched'&&event.reason==='not_owner')log.warn('corrections: another process now owns the writer; writes refused',fields);
      else if(event.type==='latched')log.error('corrections: writer latched; writes refused until a verified recovery',undefined,fields);
      else if(event.type==='recovery_failed')log.warn('corrections: writer recovery check failed; retrying after the quiet period',fields);
      else if(event.type==='stalled')log.error('corrections: an operation has not settled; the writer lane stays owned',undefined,fields);
      else log.info('corrections: writer recovered',fields);
    },
  }})};
  type ClaudeReviewer=ReturnType<typeof createClaudeReviewRuntime>;
  let reviewerStartup:{value:ClaudeReviewer}|{error:unknown}|undefined;
  type ClaudeReplay=ReturnType<typeof createClaudeReplayStartup>;
  const replayProcessNonce=randomUUID();
  let replayStartup:{value:ClaudeReplay}|{error:unknown}|undefined;
  type ClaudeCurrent=ReturnType<typeof createClaudeCurrentStartup>;
  let currentStartup:{value:ClaudeCurrent}|{error:unknown}|undefined;
  let closing:Promise<void>|undefined;
  let initialized: Promise<void> | undefined;
  let initializedWriter: boolean | undefined;
  let identityInitialized: Promise<void> | undefined;
  return {
    storage: 'd1' as const,
    authSync,
    // Operator deletion barrier (auth-identity-delete) and the daily read-only
    // reconciliation. Both are inert until their command or daily slot runs.
    authIdentity: createD1AuthIdentityStore(binding),
    authReconcile: createAuthIdentityReconciliation(createD1AuthReconcileStore(binding), options.authAdmin),
    close:()=>closing??=(async()=>{
      if(writerTick)clearInterval(writerTick);
      const outcomes=await Promise.allSettled([corrections.close().then(async()=>{
        // Drained and not latched: hand the writer over at once (the next process takes a released lease).
        if(correctionsWriter&&!writerReleased&&!corrections.status().inhibited)await releaseCorrectionsWriter(binding,writerId).catch(()=>{});
      },error=>{
        // An operator command's dispatcher was never a writer: idle and latched only as not_writer, it has nothing to drain.
        const s=corrections.status();
        if(!correctionsWriter&&!s.busy&&s.latch?.reason==='not_writer')return;
        throw error;
      }),authSync?.close()]);
      for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason;
    })(),
    /** Shutdown, first (serve, on SIGTERM): hand the corrections writer over at once instead of after the
     * reviewers' in-flight work, which can outlast Render's stop grace. Fail-closed: the fence refuses every
     * later batch of this process. Operator commands never held the writer. Resolves false when the release
     * failed (the lease then goes stale), true otherwise. */
    relinquishCorrectionsWriter:():Promise<boolean>=>{
      relinquishing=true;
      // Nothing to hand over yet (not answered from memory: a later call after a claim still releases).
      if(!correctionsWriter)return Promise.resolve(true);
      return relinquished??=(async()=>{
      if(writerTick){clearInterval(writerTick);writerTick=undefined;}
      if(await corrections.relinquish())writerReleased=true;
      // Reported once, here, for every caller: serve's shutdown and startup paths and the entrypoint's failure path.
      else log.warn('corrections: writer release failed; the lease goes stale instead');
      return writerReleased;
      })();
    },
    poll,
    chat: createD1ChatStore(binding),
    clips,
    websub: createD1WebsubRenewalStore(binding),
    notifications: createD1NotificationStore(binding),
    cursor: createD1CursorReviewDrain(binding),
    daily: createD1DailyJobStore(binding),
    categoryArt: createD1CategoryArtStore(binding, options),
    channelPlaylists: createD1ChannelPlaylistStore(binding, poll.quota.snapshot),
    musicPlaylist: createD1MusicPlaylistStore(binding, { ...options, quotaSnapshot: poll.quota.snapshot }),
    operators: createD1OperatorStore(binding),
    // Operator commands ported from the PostgreSQL CLIs. Each store is inert
    // until its command runs; the daemon never calls them.
    commands: {
      phantomCleanup: createD1PhantomCleanupStore(binding, options),
      clipDiscovery: createD1ClipDiscoveryStore(binding, clips),
      rosterSeed: createD1RosterSeedStore(binding),
      eventBackfill: createD1EventBackfillStore(binding, options),
      musicSeed: createD1MusicSeedStore(binding),
      clipBackfill: createD1ClipBackfillStore(binding, clips),
      archiveBackfill: createD1ArchiveBackfillStore(binding),
      externalBackfill: createD1ExternalBackfillStore(binding),
      // Native-only: inspect/release a chat stream quarantined after an unknown commit outcome.
      chatQuarantine: createD1ChatQuarantineStore(binding),
      // d1-soak only: the read-only staging export its YouTube mirror is built from.
      soakMirror: createD1SoakMirrorSource(binding),
      // youtube-status-mode, external-live-control, end-and-hide-stream, collaborator-delete.
      ...createD1OperatorRepairStores(binding),
    },
    corrections,
    /** Private daemon startup only. The reviewer never owns the shared lane;
     * serve drains it before native close. Failed startup is retained once. */
    claudeReviewer(environment:Readonly<Record<string,string|undefined>>,build:ClaudeReviewerBuildIdentity,sourceRoot:string):ClaudeReviewer {
      if(currentStartup||Object.hasOwn(environment,'CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED'))throw Error('Current Claude acceptance owns this process');
      if(replayStartup)throw Error('Claude replay owns this process');
      if(reviewerStartup){if('error'in reviewerStartup)throw reviewerStartup.error;return reviewerStartup.value;}
      try{
        const value=createClaudeReviewRuntime({binding,identity,reviewWrites:originalReviewWrites,
          environment:Object.freeze({...environment}),build:Object.freeze({...build}),sourceRoot,corrections});
        reviewerStartup={value};return value;
      }catch(error){reviewerStartup={error};throw error;}
    },
    /** One RAM incarnation; failed or terminal replay never falls back to the
     * ordinary reviewer. Serve owns its lifetime before native shutdown. */
    claudeReplay(environment:Readonly<Record<string,string|undefined>>,build:ClaudeReviewerBuildIdentity,sourceRoot:string):ClaudeReplay {
      if(currentStartup||Object.hasOwn(environment,'CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED'))throw Error('Current Claude acceptance owns this process');
      if(reviewerStartup)throw Error('Ordinary Claude reviewer owns this process');
      if(replayStartup){if('error'in replayStartup)throw replayStartup.error;return replayStartup.value;}
      try{
        const value=createClaudeReplayStartup({binding,identity,processNonce:replayProcessNonce,
          environment:Object.freeze({...environment}),build:Object.freeze({...build}),sourceRoot});
        replayStartup={value};return value;
      }catch(error){replayStartup={error};throw error;}
    },
    claudeReplayStatus:()=>!replayStartup?null:'value'in replayStartup?replayStartup.value.status():Object.freeze({enabled:false,state:'unavailable',processNonce:replayProcessNonce,pending:0}),
    claudeCurrentAcceptance(environment:Readonly<Record<string,string|undefined>>,build:ClaudeReviewerBuildIdentity,sourceRoot:string,auditSink?:ClaudeCurrentAuditSink):ClaudeCurrent {
      if(reviewerStartup||replayStartup||Object.hasOwn(environment,'CLAUDE_REVIEW_REPLAY_ENABLED'))throw Error('Conflicting Claude process owner');
      if(currentStartup){if('error'in currentStartup)throw currentStartup.error;return currentStartup.value;}
      try{const value=createClaudeCurrentStartup({binding,identity,processNonce:replayProcessNonce,environment:Object.freeze({...environment}),build:Object.freeze({...build}),sourceRoot,reviewWrites:originalReviewWrites,corrections,auditSink});currentStartup={value};return value;}catch(error){currentStartup={error};throw error;}
    },
    claudeCurrentAcceptanceStatus:()=>!currentStartup?null:'value'in currentStartup?currentStartup.value.status():Object.freeze({enabled:false,state:'unavailable',processNonce:replayProcessNonce,pending:0}),
    /** Instant collaborator review (2026-10-10): fixed bounded SELECTs on this
     * binding, writes only through the shared corrections lane. Never runs in
     * a process that started the v0 reviewer, replay or acceptance. */
    instantReviewer(deps:Pick<InstantReviewerDeps,'claude'|'startedAtMs'|'log'|'limits'|'now'>){
      if(reviewerStartup||replayStartup||currentStartup)throw Error('Another Claude reviewer owns this process');
      const query=async(sql:string,params:unknown[])=>{const r=await binding.prepare(sql).bind(...params).all<Record<string,unknown>>();return (r.results??[]) as Array<Record<string,any>>;};
      return createInstantReviewer({...deps,corrections,spendLedger:createInstantReviewSpendLedger(query),
        // Latched (inhibited): every write would be refused, so the reviewer holds its streams until it recovers.
        writerReady:()=>!corrections.status().inhibited,
        query,
        imageExists:url=>fetch(url,{method:'HEAD',signal:AbortSignal.timeout(3000)}).then(r=>r.ok),
        // The thumbnail check's reference avatars: the roster's YouTube avatars, one channels.list per 50 channels a day
        // (shared admission). A refresh needs room below the live-only cliff and takes its units from a durable counter on
        // the Pacific quota day (createAvatarAdmission), so restarts and retries cannot spend more.
        rosterAvatars:createRosterAvatars({query,fetchProfiles:ids=>youtubeAdapter.fetchChannelProfiles(ids),log:deps.log,
          admit:createAvatarAdmission({quota:poll.quota.snapshot,take:async(day,units,limit)=>(await query(INSTANT_SQL.dayTake,['avatar_units',day,units,limit])).length>0})})});
    },
    /** Hourly Opus audit (2026-10-28): the same bounded SELECTs and corrections lane as the instant reviewer, beside it;
     * its hour claim and carried state live in worker_job_run rows, shared by every process. */
    hourlyAudit(deps:Pick<HourlyAuditDeps,'claude'|'log'|'limits'|'now'>){
      if(reviewerStartup||replayStartup||currentStartup)throw Error('Another Claude reviewer owns this process');
      const query=async(sql:string,params:unknown[])=>{const r=await binding.prepare(sql).bind(...params).all<Record<string,unknown>>();return (r.results??[]) as Array<Record<string,any>>;};
      return createHourlyAudit({...deps,corrections,query,writerReady:()=>!corrections.status().inhibited,
        store:d1HourlyAuditStore(createD1DailyJobStore(binding),query)});
    },
    batchReviewer: createNativeCursorReviewer(binding, { mode: reviewMode, ready: reviewReady }),
    scheduledReviewer: createNativeScheduledReviewer(binding, { mode: reviewMode, ready: reviewReady }),
    databaseStatus: () => ({ ...status }),
    /** ready: the batch and scheduled reviewers report ready (Cursor dispatch waits for it). */
    reviewerStatus: () => ({ writes: reviewWrites, ready: reviewReady }),
    /** Corrections writer latch for /monitor: whether writes are refused, why and since when. */
    correctionsWriterStatus: () => { const d=corrections.status(); return Object.freeze({ latched: d.inhibited, latch: d.latch, busy: d.busy, stalled: d.stalled }); },
    /** correctionsWriter: this is the serving process, the one that claims the corrections writer. */
    initialize(signal?: AbortSignal, mode?: {identityRecovery?:boolean;correctionsWriter?:boolean}): Promise<void> {
      // The first initialization decides writer authority; a later call cannot change it.
      const writer = mode?.correctionsWriter === true;
      if (initializedWriter !== undefined && initializedWriter !== writer) return Promise.reject(new Error('Native runtime initialized with different writer authority'));
      initializedWriter = writer;
      // Retain a failed or unknown attempt. Startup does not silently retry.
      initialized ??= (async () => {
        const receipt = await withD1YouTubeCommit(5000, () => binding.prepare(
          'SELECT s.snapshot_id,s.catalog_hash FROM _d1_import_state s WHERE s.id=1 AND EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?) '
          + 'AND EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1) '
          + 'AND EXISTS(SELECT 1 FROM public__external_live_control WHERE id=1) '
          + 'AND EXISTS(SELECT 1 FROM cursor_review__config WHERE id=1) '
          + "AND (SELECT count(*) FROM public__grok_correction_budget WHERE bucket IN ('capabilities','snapshots','corrections','rows'))=4",
        ).bind(options.textProfile).all<{ snapshot_id: string; catalog_hash: string }>(), signal);
        const row = rows(receipt)[0];
        status.schemaCompatible = row?.snapshot_id === options.snapshotId && row?.catalog_hash === options.catalogHash;
        if (!status.schemaCompatible) throw new Error('Native worker import contract mismatch');
        // Writes rely on the fence: prove it once at startup, or keep them latched (fail closed).
        // The serving process then claims the writer; once that commits, the batches of the
        // process it replaces (Render runs both during a deploy) can no longer commit.
        // Operator commands never claim and never write corrections.
        if (reviewMode === 'write') {
          if (!mode?.correctionsWriter) corrections.inhibit('not_writer');
          else if (!await correctionsFenceHolds(trackedCorrections.binding).catch(() => false)) { correctionsWriter = true; corrections.inhibit('fence_unverified'); }
          else {
            correctionsWriter = true;
            // Never from a live lease: a starting process that is not yet healthy must not displace the owner.
            const claim = await claimCorrectionsWriter(trackedCorrections.binding, writerId).catch(() => 'unknown' as const);
            if (claim !== 'owned') corrections.inhibit(claim === 'unseeded' ? 'writer_unseeded' : claim === 'not_owner' ? 'not_owner' : 'owner_unverified');
          }
          // Renew the lease, or retry the takeover once due, every minute with no caller needed.
          if (correctionsWriter && !writerTick) { writerTick = setInterval(() => { void corrections.tick().catch(() => {}); }, 60_000); writerTick.unref?.(); }
        }

      })();
      // Recovery may inspect a closed barrier, but cannot cache admission for
      // a later ordinary producer on this same runtime. Full import acceptance
      // remains a separate gate; this checks only the identity generation.
      if(mode?.identityRecovery||!authTarget)return initialized;
      identityInitialized??=initialized.then(()=>authTarget.assertReady(signal));
      return identityInitialized;
    },
    async databaseReachable(): Promise<boolean> {
      try {
        const result = await withD1YouTubeCommit(5000, () => binding.prepare('SELECT 1 AS ok').all<{ ok: number }>());
        const selected = rows(result);
        return selected.length === 1 && selected[0]?.ok === 1;
      } catch { return false; }
    },
  };
}
export type NativeWorkerRuntime = ReturnType<typeof createD1WorkerRuntime>;

/** Validate every optional injection before it could choose a legacy default. */
export function assertNativeWorkerRuntime(runtime: NativeWorkerRuntime): void {
  const methods: Array<[unknown, string[]]> = [
    [runtime, ['initialize', 'databaseStatus', 'databaseReachable', 'reviewerStatus', 'claudeReviewer', 'claudeReplay', 'claudeReplayStatus', 'claudeCurrentAcceptance', 'claudeCurrentAcceptanceStatus', 'close']],
    [runtime?.clips, ['quotaSnapshot', 'createBudget', 'assertInput', 'existing', 'updateVideo',
      'insertVideoWithTalents', 'updateChannel', 'missingProfiles', 'findSource', 'approvedTalentIds',
      'findYouTubeChannel', 'aliases', 'rosterTokens', 'youtubeLinks', 'resetCaches', 'selectChannels', 'stampRss',
      'stampRssMany', 'demoteUnlicensed', 'selectPush', 'settlePush', 'repairOrphans', 'revisitHidden']],
    [runtime?.clips?.recovery, ['reserve']],
    [runtime?.chat, ['quarantineStatus']],
    [runtime?.commands?.soakMirror, ['read']],
    [runtime?.websub, ['select', 'claim']],
    [runtime?.cursor, ['dispatch']],
    [runtime?.daily, ['claim', 'finish']],
    [runtime?.authIdentity, ['deleteIdentity', 'findDeletion', 'inspectTarget']],
    [runtime?.authReconcile, ['run']],
    [runtime?.categoryArt, ['candidates', 'write']],
    [runtime?.corrections, ['call', 'close', 'whenIdle', 'status']],
    [runtime?.batchReviewer, ['call', 'close']],
    [runtime?.scheduledReviewer, ['call', 'close']],
  ];
  if (runtime?.storage !== 'd1' || !runtime.chat || !runtime.notifications
    || methods.some(([object, names]) => !object || names.some(name =>
      typeof (object as Record<string, unknown>)[name] !== 'function'))) {
    throw new Error('A complete native worker runtime is required');
  }
  assertNativePollRuntime(runtime.poll);
  assertChatStore(runtime.chat);
  assertNotificationStore(runtime.notifications);
  assertChannelPlaylistStore(runtime.channelPlaylists);
  assertMusicPlaylistStore(runtime.musicPlaylist);
  assertOperatorStore(runtime.operators);
  // The daily cleanup-phantom-collabs job would otherwise fall back to PostgreSQL.
  assertPhantomCleanupStore(runtime.commands?.phantomCleanup);
  // Each operator repair would otherwise default to its PostgreSQL store.
  assertNativeOperatorRepairStores(runtime.commands);
}
