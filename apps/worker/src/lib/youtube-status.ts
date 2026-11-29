import { sql, executeYouTubeCommit } from '@tsukimi/db';
import { admissionStartedAt, YouTubeDispatchAuthorization, fetchYouTubeStatusDetailed, resolveYouTubeDailyQuotaLimit,
  youtubeTransportHealth, admissionClock, failYouTubeTransport, decodeYouTubeAdmission, type AdmissionClock, type YouTubeAdmissionReceipt, type YouTubeStatusCandidate, type YouTubeStatusObservation, type YouTubeStatusResult } from '@tsukimi/platform';
import { setTimeout as delay } from 'node:timers/promises';
import { db } from './db';
import { log } from './log';
import { pushRevalidate } from './revalidate';
import { YouTubeFrameClock, type YouTubeFramePlan } from './youtube-frame-clock';
export { YOUTUBE_STATUS_FRAME_MS } from './youtube-frame-clock';

type Frame = YouTubeAdmissionReceipt & { mode: string; generation: number; frame: number | null;
  work: YouTubeStatusCandidate[]; overflow: boolean; enteredAt?: string; paused?: boolean };
type PendingTarget = 'live' | 'ended';
/** Ends an eligible row whose video can no longer be shown publicly, hidden as
 * upstream_gone: a provider-reported end, or a live row the provider has not
 * returned at all for SETTLED_OMISSION_MS. No top-level start, so an apply
 * function without this support skips it. */
export type YouTubeStatusWithdrawal = { video: string; channel: string;
  withdrawn: { reason: 'ended'; start: string; end: string } | { reason: 'absent'; end: string } };
const MAX_PENDING_APPLICATIONS = 100;
/** How long successful provider responses must keep definitively omitting an
 * eligible ID (not returned, private, non-embeddable, failed upload or owner
 * mismatch) before readiness stops treating it as an unresolved observation
 * failure: three fallback frames of monotonic time, without a failed request
 * or a gap beyond the mode's freshness bound in between. Once settled, it keeps
 * that standing across a gap in which no status request was made (missed or
 * failed claims) of up to this interval plus the freshness bound, for an
 * unchanged claimed row; the gap itself still reads stale. It still counts in
 * `failures`, so maintenance reconciliation stays incomplete. A live row whose
 * video was not returned at all for this long (private or deleted), without
 * any gap, is ended. */
export const SETTLED_OMISSION_MS = 15 * 60_000;
/** `absence`: within the same continuous omission, the unbroken run of
 * responses that did not return the ID at all while it was claimed live for
 * the same owner, with the admission (database) time of the first of them. */
type Absence = { sinceMono: number; at: number; channel: string };
/** `channel` and `status`: the claimed row at the latest omission. A settled
 * omission is carried across a gap in coverage only for that same row. */
type Omission = { sinceMono: number; lastMono: number; settled: boolean; reported: boolean; absence: Absence | null;
  channel: string; status: number };
const state = { mode: 'unknown', generation: -1, intendedFrame: 0, lastAttemptAt: 0,
  lastCompletedAt: 0, lastTransitionAt: 0, failures: 0, unsettledFailures: 0, unansweredFailures: 0, transportFailures: 0, workFailureStreak: 0, controlFailures: 0, missedFrames: 0, overflow: false,
  observations: new Map<string, number>(), omissions: new Map<string, Omission>(),
  pendingApplications: new Map<string, PendingTarget>(),
  pendingCoverage: null as PendingTarget | null, eligible: [] as string[], paused: false, enteredAt: null as string | null };
const freshnessMs=(mode:string)=>mode==='fallback' ? 310_000 : 40_000;
const settledOmission=(id:string)=>state.omissions.get(id)?.settled===true;
/** The clock whose monotonic readings stamped `lastMono`: health must age
 * omission evidence in that same domain, immune to wall-clock adjustments. */
let omissionClock:AdmissionClock=admissionClock;

function strongestTarget(a:PendingTarget|null|undefined,b:PendingTarget):PendingTarget {
  return a==='ended' || b==='ended' ? 'ended' : 'live';
}
function rememberPending(id:string,target:PendingTarget) {
  const previous=state.pendingApplications.get(id);
  if (previous || state.pendingApplications.size<MAX_PENDING_APPLICATIONS) {
    state.pendingApplications.set(id,strongestTarget(previous,target));
  } else {
    // Rotation can expose arbitrarily many IDs. Preserve unresolved coverage
    // without growing an unbounded per-ID cache or forgetting stronger evidence.
    state.pendingCoverage=strongestTarget(state.pendingCoverage,target);
  }
}
function syncPending(claimed:Frame,keep:Set<string>) {
  if (!claimed.overflow) {
    // Only an untruncated committed selection proves an omitted ID ineligible.
    for (const id of state.pendingApplications.keys()) if (!keep.has(id)) state.pendingApplications.delete(id);
    if (state.pendingCoverage) {
      const target=state.pendingCoverage;
      state.pendingCoverage=null;
      // Forgotten identities could be any current eligible row. Conservatively
      // require the strongest unresolved target for all of them (at most 100).
      // This is health bookkeeping only; it never synthesizes provider evidence
      // or writes a lifecycle change. Rows absent from this complete set need
      // no tracking; present rows resolve through apply/committed-state evidence.
      for (const id of keep) rememberPending(id,target);
    }
  }
  for (const [id,,status] of claimed.work) {
    if (status===1 && state.pendingApplications.get(id)==='live') state.pendingApplications.delete(id);
  }
}
const hasPending=()=>state.pendingApplications.size>0 || state.pendingCoverage!==null;

export function youtubeStatusHealth() {
  const now = Date.now();
  // A settled omission's latest definitive answer is its freshness evidence, so
  // it does not make the observer stale; once those answers stop arriving it
  // ages on the monotonic clock. It is always newer than any observation of
  // the same ID, because an observation deletes the omission entry.
  const mono=omissionClock.monotonic();
  // A negative or non-finite age is a clock fault, never fresh evidence.
  const evidenceAge=(omission:Omission)=>{
    const age=mono-omission.lastMono;
    return Number.isFinite(age) && age>=0 ? age : Infinity;
  };
  const ages=state.eligible.map(id=>{
    const omission=state.omissions.get(id);
    if (omission?.settled) return evidenceAge(omission);
    return state.observations.has(id) ? now-state.observations.get(id)! : Infinity;
  });
  const maxAge=ages.length ? Math.max(...ages) : null;
  const stale=maxAge!=null && maxAge>freshnessMs(state.mode);
  // The alerting view counts any definitive omission as an answer, settled or
  // not: only an ID the provider has stopped answering for is silent.
  const silent=state.eligible.some(id=>{
    const omission=state.omissions.get(id);
    const age=omission ? evidenceAge(omission) : state.observations.has(id) ? now-state.observations.get(id)! : Infinity;
    return age>freshnessMs(state.mode);
  });
  const control=youtubeTransportHealth()!=null || state.paused || state.mode==='unknown' || state.mode==='maintenance' || state.overflow || state.controlFailures>0 || hasPending();
  const degraded=control || stale || state.unsettledFailures>0;
  return { mode: state.mode, generation: state.generation, intendedFrame: state.intendedFrame,
    lastAttemptAt: state.lastAttemptAt, lastCompletedAt: state.lastCompletedAt, lastTransitionAt: state.lastTransitionAt,
    failures: state.failures, transportFailures: state.transportFailures, workFailureStreak: state.workFailureStreak, controlFailures: state.controlFailures, missedFrames: state.missedFrames, overflow: state.overflow,
    maxObservationAgeMs: maxAge!=null && Number.isFinite(maxAge) ? maxAge : null,
    pendingApplications: state.pendingApplications.size,
    pendingCoverage: state.pendingCoverage,
    unobserved: state.eligible.filter(id => !state.observations.has(id)).length,
    settledOmissions: state.eligible.filter(id => settledOmission(id)).length,
    paused: state.paused,
    transportUnhealthy: youtubeTransportHealth(),
    degraded,
    // What the Sentry heartbeat goes silent for: `degraded` minus definitive
    // omissions that are merely still qualifying. Never stricter than `degraded`.
    alertable: degraded && (control || silent || state.unansweredFailures>0),
    maintenanceOverdue: state.mode==='maintenance' && state.enteredAt!=null && now-Date.parse(state.enteredAt)>600_000,
  };
}

export interface StatusClaim { receipt: Frame | null; serverNowMs: number }
export interface StatusFrameDependencies {
  reconcile?: boolean;
  claim(frame: number | null, keySuffix: string, signal: AbortSignal, reconcile?: boolean): Promise<StatusClaim>;
  /** A plain observation array carries no invalid-ID classification. */
  fetch: (candidates: readonly YouTubeStatusCandidate[], apiKey: string, authorization: YouTubeDispatchAuthorization,
    signal: AbortSignal) => Promise<YouTubeStatusObservation[] | YouTubeStatusResult>;
  apply(generation: number, observations: (YouTubeStatusObservation | YouTubeStatusWithdrawal)[], signal: AbortSignal, frame: number): Promise<number>;
  changed(): void;
  clock: AdmissionClock;
}
export interface StatusRuntimeDependencies extends StatusFrameDependencies {
  wait(ms: number, signal: AbortSignal): Promise<void>;
  keys(): string[];
  complete(generation: number, frame: number, signal: AbortSignal): Promise<boolean>;
}
async function claimStatusFrame(frame:number|null,keySuffix:string,signal:AbortSignal,reconcile=false):Promise<StatusClaim> {
    // Also return a DB-clock sample on a denied/control-only claim. NULL expected
    // frame establishes clock mapping without spending or claiming any frame.
    const rows = await executeYouTubeCommit(db, sql`SELECT youtube_status_receipt(admit_youtube_request(
      'ordinary','status',${keySuffix},${resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT)},${frame}::bigint,${reconcile})) AS permit,
      (extract(epoch FROM clock_timestamp())*1000)::double precision AS "serverNowMs"`, 1000, signal);
    const serverNowMs=rows[0]?.serverNowMs;
    if (!Number.isFinite(serverNowMs)) throw new Error('Missing database clock sample');
    const r=rows[0]?.permit;
    if (r==null) return {receipt:null,serverNowMs};
    if (!Array.isArray(r) || r.length!==9 || !Array.isArray(r[7]) || !Array.isArray(r[8])) throw new Error('Invalid status wire receipt');
    const work:YouTubeStatusCandidate[]=r[8].map((c:any[])=>[c[0],r[7][c[1]],c[2]]);
    const receipt=r[6] ? decodeYouTubeAdmission(r[6],{bucket:'ordinary',keySuffix,attempts:Math.ceil(work.length/50)}) : {};
    return {receipt:{...receipt,mode:r[0],generation:r[1],frame:r[2],overflow:r[3],enteredAt:r[4],paused:r[5],work} as Frame,serverNowMs};
}
/** Shared controller defaults; storage selection never changes clocks, provider
 * transport, key selection, cache invalidation or waiting policy. */
export function createWorkerYouTubeStatusRuntime(
  storage: Pick<StatusRuntimeDependencies, 'claim' | 'apply' | 'complete'>,
): StatusRuntimeDependencies {
  return {
    ...storage,
    fetch: fetchYouTubeStatusDetailed,
    changed: () => { void pushRevalidate(['streams', 'list-all-channels']); },
    clock: admissionClock,
    wait: async (ms, signal) => { await delay(Math.max(0, ms), undefined, { signal }); },
    keys: () => (process.env.YOUTUBE_API_KEYS ?? process.env.YOUTUBE_API_KEY ?? '').split(',').map(k => k.trim()).filter(Boolean),
  };
}
const production = createWorkerYouTubeStatusRuntime({
  claim:claimStatusFrame,

  apply: async(generation, observations, signal, frame) => {
    const rows = await executeYouTubeCommit(db, sql`SELECT apply_youtube_status(
      ${generation}::bigint,${JSON.stringify(observations)}::jsonb,${frame}::bigint) AS changed`, 3000, signal);
    if (!Number.isInteger(rows[0]?.changed)) throw new Error('Missing status apply acknowledgment');
    return rows[0]!.changed as number;
  },
  complete: async(generation,frame,signal) => {
    const [r]=await executeYouTubeCommit(db,sql`SELECT complete_youtube_status_reconcile(
      ${generation}::bigint,${frame}::bigint) AS complete`,1000,signal);
    return r?.complete===true;
  },
});

/** One absolute monotonic deadline derived conservatively from database time.
 * Explicit checks also contain a continuation resumed before an abort timer runs.
 */
function frameDeadline(plan:YouTubeFramePlan,lifetime:AbortSignal,clock:AdmissionClock) {
  const started=admissionStartedAt(clock);
  const remaining=plan.expiresAt-started.monotonic;
  const signal=AbortSignal.any([lifetime,AbortSignal.timeout(Math.max(0,Math.floor(remaining)))]);
  const check=()=>{
    const elapsed=clock.monotonic()-started.monotonic,wall=clock.wall()-started.wall;
    if (!Number.isFinite(elapsed) || !Number.isFinite(wall) || elapsed<0 || wall<0 || Math.abs(elapsed-wall)>5000)
      failYouTubeTransport('status frame clock discontinuity',clock);
    if (clock.monotonic()>=plan.expiresAt) throw new Error('YouTube status frame deadline exceeded');
    signal.throwIfAborted();
  };
  return {signal,check,remaining};
}
/** Track IDs a successful response definitively omitted. `unsettled` while any
 * is not yet settled or the response could not be judged for one (`invalid`);
 * `unjudged` only for the latter, which unlike an omission is not an answer. An
 * observation, invalid data, a failed request or a gap in coverage restarts the
 * qualifying interval, which is measured on the monotonic clock. A settled
 * omission of an unchanged claimed row survives a bounded gap in status
 * requests: missed frames are no evidence that the video came back, and
 * re-qualifying would hold readiness degraded for another fifteen minutes
 * after each lost D1 claim. `absent` lists rows `missing` from
 * every response for that long while claimed live, with no gap in coverage,
 * dated by `observedAt` of the first such response. */
function recordOmissions(batch:readonly YouTubeStatusCandidate[],answered:ReadonlySet<string>,
  invalid:ReadonlySet<string>,missing:ReadonlySet<string>,clock:AdmissionClock,observedAt:number) {
  // Stamps from another clock source are not comparable: start over.
  if (clock!==omissionClock) { state.omissions.clear(); omissionClock=clock; }
  const mono=clock.monotonic(),wall=clock.wall(),gap=freshnessMs(state.mode);
  let unsettled=false,unjudged=false;
  const absent:{video:string;channel:string;since:number}[]=[];
  for (const [id,channel,status] of batch) {
    if (answered.has(id)) { state.omissions.delete(id); continue; }
    if (invalid.has(id)) { state.omissions.delete(id); unsettled=unjudged=true; continue; }
    const previous=state.omissions.get(id);
    const since=previous!==undefined && mono>=previous.lastMono ? mono-previous.lastMono : Infinity;
    const covered=since<=gap;
    // Across a gap, a settled omission carries only for the row it was settled
    // on: the full poll may have started the stream or changed its owner.
    const continuous=covered || (previous?.settled===true && since<=SETTLED_OMISSION_MS+gap
      && previous.channel===channel && previous.status===status);
    const omission:Omission=continuous ? previous! : {sinceMono:mono,lastMono:mono,settled:false,reported:false,absence:null,channel,status};
    omission.lastMono=mono; omission.channel=channel; omission.status=status;
    omission.settled=mono-omission.sinceMono>=SETTLED_OMISSION_MS;
    // Only time missing while live counts: a returned video (unlisted, another
    // owner) is not private or deleted, and a waiting room's time never carries
    // over into its broadcast. An owner change or a gap in coverage starts over.
    const run=covered ? omission.absence : null;
    omission.absence=status===1 && missing.has(id)
      ? run && run.channel===channel ? run : {sinceMono:mono,at:observedAt,channel} : null;
    state.omissions.set(id,omission);
    if (omission.absence && mono-omission.absence.sinceMono>=SETTLED_OMISSION_MS)
      absent.push({video:id,channel,since:omission.absence.at});
    if (!omission.settled) { unsettled=true; continue; }
    if (!omission.reported) {
      omission.reported=true;
      // For any other row the operator remedy is moderation: until the row
      // leaves eligibility, maintenance reconciliation cannot complete for it.
      log.warn('youtube-status: provider keeps omitting an eligible video',
        {video:id,since:new Date(wall-(mono-omission.sinceMono)).toISOString()});
    }
  }
  return {unsettled,unjudged,absent};
}
function controlState(claimed:Frame) {
  state.mode=claimed.mode; state.paused=claimed.paused ?? false;
  state.generation=claimed.generation; state.enteredAt=claimed.enteredAt ?? null;
}

/** One frame owns query, sequential HTTP chunks and commit under an absolute deadline. */
export async function runYouTubeStatusFrame(plan:YouTubeFramePlan,key:string,lifetime:AbortSignal,
  deps:StatusFrameDependencies=production) {
  const {frame}=plan;
  const deadline=frameDeadline(plan,lifetime,deps.clock);
  if (deadline.remaining<=0) { state.missedFrames++; return {kind:'control' as const}; }
  const {signal,check}=deadline;
  const began=admissionStartedAt(deps.clock);
  state.intendedFrame=frame;
  let claimed:Frame|null;
  try { check(); claimed=(await deps.claim(frame,key.slice(-6),signal,deps.reconcile)).receipt; check(); }
  catch(err) { state.controlFailures++; throw err; }
  if (!claimed) { state.missedFrames++; state.controlFailures++; return {kind:'control' as const}; }
  state.controlFailures=0;
  if (!Array.isArray(claimed.work) || claimed.work.length>100) throw new Error('Invalid status frame');
  controlState(claimed);
  if (claimed.mode==='legacy' || (claimed.mode==='maintenance' && !deps.reconcile) || claimed.paused) {
    state.eligible=[]; return {kind:'idle' as const};
  }
  // Connectivity is not recovery from failed observation/application work.
  if (claimed.frame==null) return {kind:'idle' as const};
  if (claimed.frame!==frame) throw new Error('Mismatched status frame');
  state.eligible=claimed.work.map(c=>c[0]); state.overflow=claimed.overflow;
  const keep=new Set(state.eligible);
  for (const id of state.observations.keys()) if (!keep.has(id)) state.observations.delete(id);
  for (const id of state.omissions.keys()) if (!keep.has(id)) state.omissions.delete(id);
  syncPending(claimed,keep);
  let failures=0,unsettledFailures=0,unansweredFailures=0,transportFailures=0;
  try {
    const permit=claimed.work.length ? new YouTubeDispatchAuthorization(claimed,began,deps.clock) : null;
    const transitions:YouTubeStatusObservation[]=[];
    const withdrawals:YouTubeStatusWithdrawal[]=[];
    // Date an absence in the database clock domain the apply clamps against,
    // immune to later worker wall-clock steps.
    const observedAt=Number.isFinite(claimed.serverNowMs) ? claimed.serverNowMs : deps.clock.wall();
    for (let offset=0;offset<claimed.work.length;offset+=50) {
      check();
      const batch=claimed.work.slice(offset,offset+50);
      state.lastAttemptAt=deps.clock.wall();
      try {
        const response=await deps.fetch(batch,key,permit!,signal);
        check();
        const seen=Array.isArray(response) ? response : response.observations;
        const invalid=new Set(Array.isArray(response) ? [] : response.invalid);
        // Only a detailed answer can prove an end or an absence.
        const withdrawn=Array.isArray(response) ? [] : response.withdrawn;
        const missing=new Set(Array.isArray(response) ? [] : response.missing);
        for (const observation of seen) {
          state.observations.set(observation.video,deps.clock.wall());
          const old=batch.find(c=>c[0]===observation.video);
          if (observation.start && (observation.end || old?.[2]===0)) {
            transitions.push(observation);
            rememberPending(observation.video,observation.end ? 'ended' : 'live');
          }
        }
        // A provider end is an answer, even for a video the site cannot show.
        for (const {video,channel,start,end} of withdrawn) {
          state.observations.set(video,deps.clock.wall());
          withdrawals.push({video,channel,withdrawn:{reason:'ended',start,end}});
          rememberPending(video,'ended');
        }
        const answered=new Set([...seen,...withdrawn].map(o=>o.video));
        if (answered.size<batch.length) {
          failures++;
          const omitted=recordOmissions(batch,answered,invalid,missing,deps.clock,observedAt);
          if (omitted.unsettled) unsettledFailures++;
          if (omitted.unjudged) unansweredFailures++;
          // Not tracked as pending: once the video is answered again nothing
          // could complete an 'ended' target. It stays a settled omission and
          // is re-sent each frame while the absence persists.
          for (const {video,channel,since} of omitted.absent)
            withdrawals.push({video,channel,withdrawn:{reason:'absent',end:new Date(since).toISOString()}});
        } else {
          for (const [id] of batch) state.omissions.delete(id);
        }
      } catch(err) {
        failures++; unsettledFailures++; unansweredFailures++; transportFailures++;
        // A failed request breaks the continuity a settled omission needs.
        for (const [id] of batch) state.omissions.delete(id);
        log.error('youtube-status: chunk failed',err,{frame,offset});
      }
    }
    if (transitions.length || withdrawals.length) {
      check();
      if (withdrawals.length) log.info('youtube-status: ending withdrawn videos',
        {videos:withdrawals.map(w=>w.video),reasons:withdrawals.map(w=>w.withdrawn.reason)});
      const changed=await deps.apply(claimed.generation,[...transitions,...withdrawals],signal,frame);
      check();
      // SQL returns a changed-row count, not per-ID acceptance. Only a full
      // batch count proves all targets applied. A zero/partial result can mean
      // stale generation, changed owner/hide or already-applied evidence; let
      // later committed roster evidence resolve it instead of guessing IDs.
      if (changed===transitions.length+withdrawals.length) {
        for (const observation of transitions) {
          // A start-only acknowledgement cannot satisfy an unresolved end.
          if (observation.end || state.pendingApplications.get(observation.video)==='live')
            state.pendingApplications.delete(observation.video);
        }
        for (const {video,withdrawn} of withdrawals) if (withdrawn.reason==='ended') state.pendingApplications.delete(video);
      }
      if (changed>0) { state.lastTransitionAt=deps.clock.wall(); deps.changed(); }
    }
    check();
  } catch(err) {
    state.failures=failures+1; state.unsettledFailures=unsettledFailures+1; state.unansweredFailures=unansweredFailures+1; state.transportFailures=transportFailures+1;
    state.workFailureStreak++;
    throw err;
  }
  state.failures=Math.max(failures,hasPending() ? 1 : 0); state.transportFailures=transportFailures;
  state.unsettledFailures=Math.max(unsettledFailures,hasPending() ? 1 : 0);
  state.unansweredFailures=unansweredFailures;
  state.workFailureStreak=transportFailures ? state.workFailureStreak+1 : hasPending() ? state.workFailureStreak : 0;
  state.lastCompletedAt=deps.clock.wall();
  log.info('youtube-status: frame',youtubeStatusHealth());
  return {kind:'work' as const,complete:state.failures===0&&!claimed.overflow,generation:claimed.generation,frame};
}

function measuredClaims(deps:StatusFrameDependencies,mapping:YouTubeFrameClock):StatusFrameDependencies['claim'] {
  return async(frame,key,signal,reconcile=deps.reconcile)=>{
    const sent=deps.clock.monotonic();
    const result=await deps.claim(frame,key,signal,reconcile);
    mapping.observe(result.serverNowMs,sent,deps.clock.monotonic());
    return result;
  };
}
const backoff=(failures:number)=>Math.min(300_000,30_000*2**Math.min(Math.max(0,failures-3),3));

/** Independent of full polls. Clock bootstrap/recovery is uncharged and bounded;
 * each regular claim refreshes the mapping without an additional round trip. */
export async function runYouTubeStatusLoop(signal:AbortSignal,deps:StatusRuntimeDependencies=production) {
  const keys=deps.keys();
  if (!keys.length) { log.error('youtube-status: missing provider configuration'); return; }
  const mapping=new YouTubeFrameClock();
  const claim=measuredClaims(deps,mapping);
  let index=0;
  while (!signal.aborted) {
    let plan=mapping.next(deps.clock.monotonic());
    if (!plan) {
      try {
        const sample=await claim(null,keys[index%keys.length]!.slice(-6),signal);
        plan=mapping.next(deps.clock.monotonic());
        if (!plan) throw new Error('Database clock sample outside supported uncertainty');
        state.controlFailures=0;
        if (sample.receipt) controlState(sample.receipt);
      } catch(err) {
        state.controlFailures++;
        log.error('youtube-status: clock probe failed',err);
        try { await deps.wait(backoff(state.controlFailures),signal); } catch { return; }
        continue;
      }
    }
    try { await deps.wait(plan.dispatchAt-deps.clock.monotonic(),signal); } catch { return; }
    let kind:'work'|'idle'|'control'='control';
    try { kind=(await runYouTubeStatusFrame(plan,keys[index++%keys.length]!,signal,{...deps,claim})).kind; }
    catch(err) { kind=state.controlFailures ? 'control' : 'work'; log.error('youtube-status: frame failed',err,{frame:plan.frame}); }
    // An idle fallback probe neither clears nor increments the work streak.
    const failures=kind==='work' ? state.workFailureStreak : kind==='control' ? state.controlFailures : 0;
    if (failures>=3 || !mapping.next(deps.clock.monotonic())) {
      try { await deps.wait(backoff(failures),signal); } catch { return; }
    }
  }
}

/** Explicit maintenance recovery: one future database frame, at most two attempts. */
export async function runYouTubeStatusReconciliation({signal}:{signal:AbortSignal},deps:StatusRuntimeDependencies=production) {
  const key=deps.keys()[0];
  if (!key) throw new Error('Missing YouTube API configuration');
  const mapping=new YouTubeFrameClock();
  const maintenance={...deps,reconcile:true};
  const claim=measuredClaims(maintenance,mapping);
  await claim(null,key.slice(-6),signal);
  const plan=mapping.next(deps.clock.monotonic());
  if (!plan) throw new Error('Database clock sample outside supported uncertainty');
  await deps.wait(plan.dispatchAt-deps.clock.monotonic(),signal);
  const result=await runYouTubeStatusFrame(plan,key,signal,{...maintenance,claim});
  if (result.kind!=='work' || !result.complete) throw new Error('Maintenance reconciliation incomplete; remain fail-stale');
  // Reuse the absolute expiry, not a fresh one-second allowance after work.
  const deadline=frameDeadline(plan,signal,deps.clock);
  deadline.check();
  const complete=await deps.complete(result.generation,result.frame,deadline.signal);
  deadline.check();
  if (!complete) throw new Error('Maintenance reconciliation was not acknowledged before its deadline');
  log.info('youtube-status: maintenance reconciliation complete',{frame:plan.frame,generation:result.generation});
}
