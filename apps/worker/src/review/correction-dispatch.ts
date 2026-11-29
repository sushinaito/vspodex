import {performance} from 'node:perf_hooks';
import {CorrectionBudgetError} from './budget';
import {schemas,READ_ONLY_TOOLS,type ToolName} from './contracts';
import {ReviewDeferred} from './errors';
import type {D1ClaudeCorrectionAuthority} from '@tsukimi/db/d1';
import {remoteD1Failure} from '@tsukimi/db/d1/remote';

declare const contextBrand:unique symbol;
export type ClaudeCorrectionContext=Readonly<{[contextBrand]:true}>;
export type ClaudeCorrectionContextInput=D1ClaudeCorrectionAuthority&{monotonicDeadline:number};
const contexts=new WeakMap<object,{tuple:D1ClaudeCorrectionAuthority;deadline:number;wall:number;mono:number;now:()=>number;monotonic:()=>number}>();
/** Host-only capability. Model arguments cannot mint or extend this context. */
export function createClaudeCorrectionContext(input:ClaudeCorrectionContextInput,options:{now?:()=>number;monotonic?:()=>number}={}):ClaudeCorrectionContext {
  const v=capture(input) as Record<string,unknown>,now=options.now??Date.now,monotonic=options.monotonic??(()=>performance.now());
  const keys=['logicalRunId','runId','ownerId','workerId','generation','sourceHash','snapshotId','catalogHash','streamId','phase','hostRevision','deadlineMs','monotonicDeadline'];
  const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  if(!v||Object.keys(v).sort().join(',')!==keys.sort().join(',')||!['logicalRunId','runId','ownerId','workerId','streamId'].every(k=>typeof v[k]==='string'&&uuid.test(v[k]))||!['generation','hostRevision'].every(k=>typeof v[k]==='string'&&/^[0-9a-f]{32}$/.test(v[k]))||!['sourceHash','catalogHash'].every(k=>typeof v[k]==='string'&&/^[0-9a-f]{64}$/.test(v[k]))||typeof v.snapshotId!=='string'||Buffer.byteLength(v.snapshotId)<1||Buffer.byteLength(v.snapshotId)>128||!['scheduled','live'].includes(v.phase as string)||!Number.isSafeInteger(v.deadlineMs)||typeof v.monotonicDeadline!=='number'||!Number.isFinite(v.monotonicDeadline)||typeof now!=='function'||typeof monotonic!=='function')throw Error('Invalid original Claude authority');
  const wall=now(),mono=monotonic();if(!Number.isSafeInteger(wall)||!Number.isFinite(mono)||(v.deadlineMs as number)<=wall||(v.monotonicDeadline as number)<=mono)throw Error('Invalid original Claude authority');
  const {monotonicDeadline,...tuple}=v,token=Object.freeze({}) as ClaudeCorrectionContext;
  contexts.set(token,{tuple:Object.freeze(tuple) as unknown as D1ClaudeCorrectionAuthority,deadline:monotonicDeadline as number,wall,mono,now,monotonic});return token;
}
/** Private native handoff; returns only the original immutable SQL tuple. */
export function readClaudeCorrectionContext(context:ClaudeCorrectionContext,name:ToolName,args:Record<string,unknown>):D1ClaudeCorrectionAuthority {
  const entry=context&&typeof context==='object'?contexts.get(context):undefined;
  if(!entry)throw new ReviewDeferred('original_claude_authority_unavailable');
  const wall=entry.now(),mono=entry.monotonic(),t=entry.tuple;
  if(!Number.isSafeInteger(wall)||!Number.isFinite(mono)||wall<entry.wall||mono<entry.mono||wall>=t.deadlineMs||mono>=entry.deadline||!['review_snapshot','review_find_collaborators','review_collaborator'].includes(name)||args.stream_id!==t.streamId||name==='review_collaborator'&&args.host_revision!==t.hostRevision)throw new ReviewDeferred('original_claude_authority_unavailable');
  return t;
}

export interface CorrectionDispatchStore {
  call(name:ToolName,input:unknown):Promise<unknown>;
  callClaude?(context:ClaudeCorrectionContext,name:ToolName,input:unknown):Promise<unknown>;
  close():Promise<void>;
  /** Trusted composition may expose genuine raw-D1 work through this drain. */
  whenIdle?():Promise<void>;
  /** Local raw-binding occupancy remains visible after a bounded drain fails. */
  status?():Readonly<{pending:number}>;
}
/** Why writes are refused: a fixed reason code, the tool whose outcome was
 * unknown (null for occupancy or drain faults), and the wall-clock time the
 * incident began. Never carries request data. */
export type CorrectionDispatchLatch=Readonly<{reason:string;tool:ToolName|null;sinceMs:number}>;
/** Self-healing for the write latch. The quiet period runs on the monotonic
 * clock `now` (default performance.now); `wall` (default Date.now) only stamps
 * events. `fenceMs` is the binding's D1 deadline window: no batch can commit
 * later than that after dispatch, so the quiet period must outlast it with
 * room for clock skew. `verify` resolves true only when no corrections command
 * is in flight. Without a policy the latch stays until the process restarts. */
export interface CorrectionDispatchRecovery {
  quietMs:number;
  verify():Promise<boolean>;
  /** Renew this process's writer lease (a fenced write), run by tick() through the lane. */
  renew?():Promise<'owned'|'not_owner'>;
  /** Release this process's writer lease at once (relinquish, on shutdown): after it, the fence refuses every batch
   * of this process and no claim of it can take the lease back, so nothing of it can commit any more. */
  release?():Promise<void>;
  fenceMs?:number;
  now?():number;
  wall?():number;
  onEvent?(event:Readonly<{type:'latched'|'recovered'|'recovery_failed'|'stalled'}>&CorrectionDispatchLatch):void;
}
/** Clock skew and margin the quiet period keeps beyond the fence window. */
const FENCE_MARGIN_MS=60_000;
/** The longest a shutdown release may take: Render allows a stopping process only seconds. */
const RELEASE_MS=5000;
export interface CorrectionDispatch {
  call(name:ToolName,input:unknown):Promise<unknown>;
  callClaude(context:ClaudeCorrectionContext,name:ToolName,input:unknown):Promise<unknown>;
  close():Promise<void>;
  whenIdle():Promise<void>;
  status():Readonly<{busy:boolean;inhibited:boolean;pending:number;closed:boolean;latch:CorrectionDispatchLatch|null;stalled:Readonly<{tool:ToolName;sinceMs:number}>|null}>;
  /** Refuse writes for a fixed reason (for example an unproven deadline fence) until a verified recovery. */
  inhibit(reason:string):void;
  /** Periodic upkeep with no caller: renew the writer lease when idle, or run the recovery check once it is due.
   * A latch taken before the lane ever dispatched anything (at startup) is checked at once: nothing of this
   * process can still commit, so there is no quiet period to wait out. */
  tick():Promise<void>;
  /** Shutdown: refuse new calls, stop renewals and release the writer lease at once, without waiting for the
   * lane (fail-closed: the fence refuses an in-flight batch from then on). True when the release succeeded;
   * then a latch no longer fails close. */
  relinquish():Promise<boolean>;
}
/** Fixed reason codes only: no error text, SQL or request data. Native
 * writers wrap transport failures, so a bounded, cycle-safe walk of the cause
 * chain finds the first recognised one. */
function latchReason(error:unknown):string {
  // The classifier only labels a latch; a throwing accessor must never keep the latch from being set.
  try{return classify(error);}catch{return 'other';}
}
function classify(error:unknown):string {
  if(error instanceof ReviewDeferred)return 'unknown_deferral';
  const seen=new Set<unknown>();
  for(let e:unknown=error,depth=0;e instanceof Error&&depth<8&&!seen.has(e);e=(e as {cause?:unknown}).cause,depth++){
    seen.add(e);
    if(e.message==='Invalid correction acknowledgment'||e.message==='Invalid correction data'||e.message==='correction_fence_receipt_invalid')return 'invalid_ack';
    // Another process now owns the corrections writer (a deploy replaced this one): the batch rolled back.
    if(remoteD1Failure(e)?.code==='correction_writer_not_owner'||/^D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT(?: |$)/.test(e.message))return 'not_owner';
    if(remoteD1Failure(e)||e.message.startsWith('D1 remote operation failed'))return 'remote_unknown';
    if(e.name==='D1DeadlineError')return 'deadline';
    if(e.message==='correction_dispatch_unknown')return 'drain_timeout';
  }
  return 'other';
}
const knownDeferrals=new Set(['original_claude_authority_unavailable','writer_unavailable','operation_unavailable','invalid_team_members','invalid_identity_request','writer_busy; defer','identity_changed; correction rolled back','host_changed; correction rolled back']);
const outcomes:Partial<Record<ToolName,readonly string[]>>={
  review_collaborator:['out_of_scope','stale','unchanged','applied','invalid_identity','identity_not_approved','external_removal_requires_operator','already_linked','invalid_new_chip','oversized_membership','missing_event'],
  review_event_membership:['out_of_scope','stale','unchanged','applied','oversized_membership','missing_event'],
  review_classification:['applied','stale','out_of_scope','unchanged','unknown_mapping','audit_limit'],
  review_twitch_live:['applied','unchanged','out_of_scope','stale','invalid_live_evidence','stale_or_ineligible'],
  review_create_event:['applied','stale','out_of_scope','conflict'],
  review_alert:['applied','duplicate','limit','unavailable','failed'],
  review_hide_stream:['applied','stale','out_of_scope','live_stream','hide_limit'],
  review_restore_stream:['applied','stale','not_reviewer_hidden'],
  review_event_metadata:['applied','stale','unchanged','missing_event','invalid_description'],
  review_tournament_roster:['applied','unchanged','missing','invalid_roster','roster_limit'],
  review_external_identity:['applied','duplicate_identity','roster_identity','alias_conflict','blocked_account','invalid_profile','not_pending','missing_identity','impact_overflow','identity_rejected','stale','unchanged'],
};
/** Copy data without executing getters or serialization hooks. */
function capture(source:unknown):unknown {
  let nodes=0;
  const visit=(v:unknown,depth:number):unknown=>{
    if(++nodes>8192||depth>24)throw Error('Invalid correction data');
    if(v===null||typeof v==='boolean'||typeof v==='string'||typeof v==='number'&&Number.isFinite(v))return v;
    if(!v||typeof v!=='object'||![Object.prototype,null,Array.prototype].includes(Object.getPrototypeOf(v)))throw Error('Invalid correction data');
    const ds=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(v);
    if(Array.isArray(v)){
      if(v.length>1024||keys.some(k=>k!=='length'&&(typeof k!=='string'||!/^\d+$/.test(k)||!Object.hasOwn(ds[k]!,'value'))))throw Error('Invalid correction data');
      return Array.from({length:v.length},(_,i)=>{if(!Object.hasOwn(ds,String(i)))throw Error('Invalid correction data');return visit(ds[String(i)]!.value,depth+1);});
    }
    if(keys.some(k=>typeof k!=='string'||!ds[k]?.enumerable||!Object.hasOwn(ds[k]!,'value')))throw Error('Invalid correction data');
    return Object.fromEntries((keys as string[]).map(k=>[k,visit(ds[k]!.value,depth+1)]));
  };
  return visit(source,0);
}
function accepted(name:ToolName,input:Record<string,unknown>,source:unknown):unknown {
  const value=capture(source);
  if(!value||typeof value!=='object'||Array.isArray(value)||Buffer.byteLength(JSON.stringify(value))>(name==='review_find_collaborators'?8192:2048))throw Error('Invalid correction acknowledgment');
  const result=value as Record<string,unknown>;
  if(READ_ONLY_TOOLS.includes(name)){if(result.isError===true||Object.hasOwn(result,'error'))throw Error('Invalid correction acknowledgment');return value;}
  if(typeof result.status!=='string'||!outcomes[name]?.includes(result.status)||!Number.isSafeInteger(result.changed)||result.changed!==(result.status==='applied'?(name==='review_create_event'?(input.members as unknown[]).length:1):0))throw Error('Invalid correction acknowledgment');
  const keys=name==='review_external_identity'?['changed','external_streamer_id','review_status','status']:name==='review_create_event'?['changed','event_id','status']:name==='review_twitch_live'&&['applied','unchanged'].includes(result.status)?['changed','live_page','status']:['changed','status'];
  if(Object.keys(result).sort().join(',')!==keys.sort().join(','))throw Error('Invalid correction acknowledgment');
  if(name==='review_create_event'&&result.event_id!==(result.status==='applied'?(input.event as Record<string,unknown>).id:null))throw Error('Invalid correction acknowledgment');
  return value;
}

/** One process-local dispatcher shared by HTTP and direct Claude callers.
 * D1 retains the durable CAS/budgets. A public timeout is never cleanup proof.
 * An unknown outcome latches later writes, reads included: they spend durable
 * accounting writes (admission budget, provider ledger). A read that settled
 * with a malformed answer has nothing left in flight and only defers. With a
 * recovery policy the latch reopens only after its quiet period (monotonic)
 * and a passing in-flight check; there is still no reset or replay API. An
 * operation that does not settle within `stallMs` is reported once as stalled
 * and keeps owning the lane. */
export function createCorrectionDispatch(store:CorrectionDispatchStore,options:{drainMs?:number;stallMs?:number;recovery?:CorrectionDispatchRecovery}={}):CorrectionDispatch {
  const drainMs=options.drainMs??55000,stallMs=options.stallMs??120_000,recovery=options.recovery;
  if(!store||typeof store.call!=='function'||typeof store.close!=='function'||store.whenIdle!==undefined&&typeof store.whenIdle!=='function'||store.status!==undefined&&(typeof store.status!=='function'||typeof store.whenIdle!=='function')||!Number.isSafeInteger(drainMs)||drainMs<1||drainMs>55000||!Number.isSafeInteger(stallMs)||stallMs<1||stallMs>600_000)throw Error('Invalid correction dispatcher');
  if(recovery!==undefined&&(!recovery||typeof recovery!=='object'||!Number.isSafeInteger(recovery.quietMs)||recovery.quietMs<1||recovery.quietMs>3_600_000||typeof recovery.verify!=='function'||recovery.now!==undefined&&typeof recovery.now!=='function'||recovery.renew!==undefined&&typeof recovery.renew!=='function'||recovery.wall!==undefined&&typeof recovery.wall!=='function'||recovery.onEvent!==undefined&&typeof recovery.onEvent!=='function'||recovery.release!==undefined&&typeof recovery.release!=='function'
    ||recovery.fenceMs!==undefined&&(!Number.isSafeInteger(recovery.fenceMs)||recovery.fenceMs<1||recovery.quietMs<recovery.fenceMs+FENCE_MARGIN_MS)))throw Error('Invalid correction dispatcher');
  const now=()=>recovery?.now?recovery.now():performance.now(),wall=()=>recovery?.wall?recovery.wall():Date.now();
  const pending=new Set<Promise<unknown>>();let closed=false,inhibited=false,latch:CorrectionDispatchLatch|null=null,latchMono=Number.NaN,firstMono=Number.NaN,generation=0,closePromise:Promise<void>|undefined;
  let stalled:Readonly<{tool:ToolName;sinceMs:number}>|null=null,lastCapabilities:Record<string,unknown>|null=null;
  // dispatched: the lane has started a store call or a renewal at least once (until then nothing of this process
  // can be in D1). relinquished: shutting down, new calls refused. released: the lease release succeeded.
  let dispatched=false,relinquished=false,released=false,relinquishPromise:Promise<boolean>|undefined;
  const emit=(type:'latched'|'recovered'|'recovery_failed'|'stalled',value:CorrectionDispatchLatch)=>{try{recovery?.onEvent?.(Object.freeze({type,...value}));}catch{/* reporting never changes dispatch */}};
  /** Restart the quiet period: the newest batch that may still commit decides when recovery may run. */
  const quiet=()=>{latchMono=now();};
  // Every re-arm bumps the generation, so a recovery check that began before it can never clear it.
  // An unknown outcome (commit) restarts the quiet period, also while already latched; a passive
  // fault, such as an invalid occupancy read, only latches (it dispatched nothing). The incident
  // keeps its first reason, tool and time.
  const setLatch=(reason:string,tool:ToolName|null,commit=true)=>{
    inhibited=true;generation++;
    if(latch){if(commit)quiet();return;}
    latch=Object.freeze({reason,tool,sinceMs:wall()});quiet();firstMono=latchMono;emit('latched',latch);
  };
  /** Monotonic time since the quiet period last restarted; NaN when unknown. */
  const latchAge=()=>{const t=now();if(!Number.isFinite(latchMono)&&Number.isFinite(t))latchMono=t;return t-latchMono;};
  /** Monotonic time since the incident began; NaN when unknown. */
  const incidentAge=()=>now()-firstMono;
  const rawPending=():number|undefined=>{
    if(!store.status)return 0;
    try{
      const value=capture(store.status());
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).join(',')!=='pending')throw Error('Invalid native occupancy');
      const count=(value as Record<string,unknown>).pending;
      if(typeof count!=='number'||!Number.isSafeInteger(count)||count<0)throw Error('Invalid native occupancy');
      return count;
    }catch{setLatch('status_invalid',null,false);return;}
  };
  const own=<T>(work:Promise<T>):Promise<T>=>{pending.add(work);void work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
  const bounded=async<T>(work:Promise<T>,ms:number):Promise<T>=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('correction_dispatch_unknown')),ms);})]);}
    finally{clearTimeout(timer);}
  };
  /** Reopen only after the quiet period (or at once, `pristine`, when the lane never dispatched anything), with
   * no dispatcher or raw work in flight (checked by the caller), and a passing in-flight check. The check owns
   * the lane while it runs, so nothing can start before it settles. */
  const recover=async(pristine=false):Promise<boolean>=>{
    const age=latchAge();
    if(!recovery||!latch)return false;
    if(!pristine&&(!Number.isFinite(age)||age<recovery.quietMs))return false;
    const checked=generation;let passed=false;
    try{passed=(await own(bounded(Promise.resolve().then(()=>recovery.verify()),drainMs)))===true;}catch{passed=false;}
    // A re-arm while the check ran (a new unknown outcome, inhibit, an invalid occupancy read) wins over its result,
    // and so does shutdown: after relinquish this process writes nothing more.
    if(passed&&(generation!==checked||rawPending()!==0||relinquished||closed))passed=false;
    // Shutdown cancelled the check: the latch stays, and nothing will retry, so there is no failure to report.
    if(relinquished||closed)return false;
    if(!passed||!latch){quiet();emit('recovery_failed',latch??Object.freeze({reason:'status_invalid',tool:null,sinceMs:wall()}));return false;}
    const cleared=latch;latch=null;latchMono=Number.NaN;firstMono=Number.NaN;inhibited=false;emit('recovered',cleared);return true;
  };
  /** ready:false with the latch, over the last capabilities answer: answered without D1 while latched. */
  const latchedCapabilities=(base:Record<string,unknown>|null)=>{
    const seconds=(ms:number)=>Number.isFinite(ms)?Math.max(0,ms/1000):null;
    const ago=seconds(incidentAge()),left=recovery?seconds(recovery.quietMs-latchAge()):null;
    return {...(base??{}),ready:false,writer_latched:{reason:latch?.reason??'status_invalid',since_s_ago:ago===null?null:Math.floor(ago),recheck_in_s:left===null?null:Math.ceil(left)}};
  };
  const whenIdle=async()=>{
    const deadline=performance.now()+drainMs;
    while(pending.size){const left=deadline-performance.now();if(left<=0){setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}try{await bounded(Promise.allSettled([...pending]),left);}catch{setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}}
    const raw=rawPending();
    if(raw===undefined)throw Error('correction_dispatch_unknown');
    if(raw>0){
      const left=deadline-performance.now();if(left<=0){setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}
      try{await bounded(own(Promise.resolve().then(()=>store.whenIdle!())),left);}catch{setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}
      if(rawPending()!==0){setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}
    }
    // After a released lease the fence refuses every batch of this process: a latch leaves nothing that can commit.
    if(inhibited&&!released)throw Error('correction_dispatch_unknown');
  };
  const call=async(name:ToolName,input:unknown,context?:ClaudeCorrectionContext):Promise<unknown>=>{
      if(closed||relinquished)throw new ReviewDeferred('writer_unavailable');
      if(typeof name!=='string'||!Object.hasOwn(schemas,name))throw Error('Unsupported correction tool');
      const args=schemas[name].parse(capture(input)) as Record<string,unknown>;
      if(context!==undefined){readClaudeCorrectionContext(context,name,args);if(typeof store.callClaude!=='function')throw new ReviewDeferred('original_claude_authority_unavailable');}
      if(pending.size)throw new ReviewDeferred('writer_busy; defer');
      const raw=rawPending();if(raw===undefined)throw new ReviewDeferred('writer_unknown; verify current state');if(raw>0)throw new ReviewDeferred('writer_busy; defer');
      // While latched every tool waits for recovery, reads included: each spends a durable
      // admission debit (a fenced write) that must not run while an earlier batch may land.
      // The first call after the quiet period runs the check; capabilities answer locally.
      if(inhibited&&!await recover()){
        if(relinquished||closed)throw new ReviewDeferred('writer_unavailable');
        if(name==='review_capabilities')return latchedCapabilities(lastCapabilities);
        throw new ReviewDeferred('writer_unknown; verify current state');
      }
      // Shutdown may have begun while the recovery check ran.
      if(closed||relinquished)throw new ReviewDeferred('writer_unavailable');
      const startedWall=wall();dispatched=true;
      const actual:Promise<unknown>=Promise.resolve().then(async()=>{
        let result:unknown,failure:unknown,known=false,settled=false;
        try{if(context!==undefined)readClaudeCorrectionContext(context,name,args);const answer=await(context===undefined?store.call(name,args):store.callClaude!(context,name,args));settled=true;result=accepted(name,args,answer);known=true;}
        catch(error){failure=error;
          // Classifying must never keep an unknown outcome from latching: a throwing accessor means unknown.
          try{known=error instanceof CorrectionBudgetError||error instanceof ReviewDeferred&&knownDeferrals.has(error.message);}catch{known=false;}}
        if(store.whenIdle)try{await bounded(own(Promise.resolve().then(()=>store.whenIdle!())),drainMs);}catch(error){failure=error;known=false;settled=false;}
        if(!known){
          // A read that came back (malformed) has nothing left in flight: a
          // known, retryable refusal. Any other unknown outcome latches.
          if(READ_ONLY_TOOLS.includes(name)&&settled)throw new ReviewDeferred('read_unavailable; defer');
          // A refusal for a replaced owner rolled back in D1: it latches writes but
          // dispatched nothing that could still commit, so the quiet period stands.
          const reason=latchReason(failure);setLatch(reason,name,reason!=='not_owner');throw new ReviewDeferred('writer_unknown; verify current state');
        }
        if(failure)throw failure;
        if(name==='review_capabilities'){lastCapabilities=result as Record<string,unknown>;if(latch)return latchedCapabilities(lastCapabilities);}
        return result;
      });
      // Watchdog: report an operation that has not settled, once; it keeps the lane.
      const watch=setTimeout(()=>{if(!pending.has(actual))return;stalled=Object.freeze({tool:name,sinceMs:startedWall});emit('stalled',{reason:'operation_stalled',tool:name,sinceMs:startedWall});},stallMs);
      watch.unref?.();
      const done=()=>{clearTimeout(watch);pending.delete(actual);stalled=null;};
      pending.add(actual);void actual.then(done,done);return actual;
    };
  return Object.freeze({
    status:()=>{const count=Math.min(Number.MAX_SAFE_INTEGER,pending.size+(rawPending()??1));return Object.freeze({busy:count>0,inhibited,pending:count,closed,latch,stalled});},whenIdle,
    inhibit:(reason:string)=>{if(typeof reason!=='string'||!/^[a-z_]{1,40}$/.test(reason))throw Error('Invalid correction dispatcher');setLatch(reason,null);},
    tick:async()=>{
      if(closed||relinquished||pending.size||rawPending()!==0)return;
      if(inhibited){await recover(!dispatched);return;}
      if(!recovery?.renew)return;
      dispatched=true;
      // The renewal is a fenced write: it owns the lane, and an unknown outcome latches like any other.
      let outcome:unknown,failure:unknown,failed=false;
      try{outcome=await own(bounded(Promise.resolve().then(()=>recovery.renew!()),drainMs));}catch(error){failure=error;failed=true;}
      if(store.whenIdle)try{await bounded(own(Promise.resolve().then(()=>store.whenIdle!())),drainMs);}catch(error){if(!failed){failure=error;failed=true;}}
      if(!failed&&outcome==='owned')return;
      // The lease is gone (another process took it over): a definite refusal that dispatched nothing still in flight.
      if(!failed&&outcome==='not_owner'){setLatch('not_owner',null,false);return;}
      setLatch(failed?latchReason(failure):'other',null);
    },
    relinquish(){
      relinquished=true;
      // At once, without waiting for the lane or a recovery check in flight: the release is final in D1 for this
      // process (a claim of it that D1 runs later cannot take the lease back), and the fence refuses its batches.
      return relinquishPromise??=(async()=>{
        if(!recovery?.release)return false;
        try{await bounded(Promise.resolve().then(()=>recovery.release!()),Math.min(drainMs,RELEASE_MS));released=true;}catch{/* close keeps its latched-lane failure */}
        return released;
      })();
    },
    call:(name:ToolName,input:unknown)=>call(name,input),
    callClaude:async(context:ClaudeCorrectionContext,name:ToolName,input:unknown)=>{if(!context||!contexts.has(context))throw new ReviewDeferred('original_claude_authority_unavailable');return call(name,input,context);},
    close(){
      closed=true;
      return closePromise??=(async()=>{await whenIdle();try{await bounded(own(Promise.resolve().then(()=>store.close())),drainMs);}catch{setLatch('drain_timeout',null);throw Error('correction_dispatch_unknown');}})();
    },
  });
}
