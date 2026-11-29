import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import type {ClaudeReviewBudget,ClaudeBudgetBeginResult} from './claude-review-budget';

type Role='batch';
type Trigger='immediate'|'hourly';
type Admitted=Extract<ClaudeBudgetBeginResult,{status:'admitted'}>;
export interface ClaudeCoordinatedRun extends Admitted {trigger:Trigger;slotMs:number|null;sourceHash:string;monotonicDeadline:number}
export interface ClaudeCoordinatedResult {unknown:boolean;complete:boolean}
export interface ClaudeReviewCoordinatorOptions {
 enabled?:boolean;sourceHash:string;budget:Pick<ClaudeReviewBudget,'beginRun'|'endRun'>;
 peekWork:(role:Role)=>Promise<boolean>;
 run:(original:Readonly<ClaudeCoordinatedRun>)=>Promise<ClaudeCoordinatedResult>;
 now?:()=>number;monotonic?:()=>number;signal?:AbortSignal;
}
const integer=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>=0;
/** A process-local scheduler for durable authority, never a substitute for it.
 * Only actual worker notifications or eligible hour slots enter D1. Repeated
 * timer ticks do no I/O; all dispatch/slot/single-flight ceilings live in the
 * injected budget store. V0 has immediate scheduled/go-live changes and one
 * hourly backstop; daily sweeps are deferred. Unknown runs are not replaced.
 */
export function createClaudeReviewCoordinator(options:ClaudeReviewCoordinatorOptions){
 if(!options||!/^[0-9a-f]{64}$/.test(options.sourceHash)||typeof options.budget?.beginRun!=='function'||typeof options.budget?.endRun!=='function'||typeof options.peekWork!=='function'||typeof options.run!=='function'||options.enabled!==undefined&&typeof options.enabled!=='boolean'||options.now!==undefined&&typeof options.now!=='function'||options.monotonic!==undefined&&typeof options.monotonic!=='function')throw Error('Invalid Claude reviewer coordinator');
 const enabled=options.enabled===true,sourceHash=options.sourceHash,now=options.now??Date.now,monotonic=options.monotonic??(()=>performance.now());
 const seen=new Map<string,{slot:number;attempts:number;nextMs:number}>();let active:Promise<void>|undefined,closed=false,blocked=false,queued=false,notBefore=0;
 let last:{role:Role;trigger:Trigger;outcome:string;noWork:boolean;complete:boolean}|null=null;
 const available=()=>enabled&&!closed&&!blocked&&!options.signal?.aborted&&now()>=notBefore;
 const originalRun=async(role:Role,trigger:Trigger,slotMs:number|null)=>{
  if(!available())return;
  const started=now(),originalMono=monotonic();if(!integer(started)||!Number.isFinite(originalMono))throw Error('Invalid reviewer clock');
  const request=Object.freeze({runId:randomUUID(),role,trigger,slotMs,runExpiresAt:started+240000,sourceHash});
  let receipt:ClaudeBudgetBeginResult;
  try{receipt=await options.budget.beginRun(request);}catch{blocked=true;last={role,trigger,outcome:'unknown_admission',noWork:false,complete:false};return;}
  if(receipt.status!=='admitted'){
   const reason=receipt.status==='denied'&&'reason'in receipt?receipt.reason:undefined;
   // A durable denial must not turn ingestion notifications into an unbounded
   // admission-query loop. Reconsider only known transient limits; persistent
   // and unrecognized holds require a fresh process and durable admission.
   if(reason==='budget')notBefore=(Math.floor(now()/86400000)+1)*86400000;
   else if(reason==='busy')notBefore=now()+300000;
   else if(reason!=='slot'||trigger!=='hourly')blocked=true;
   last={role,trigger,outcome:receipt.status,noWork:false,complete:false};
   return reason==='busy'?'busy' as const:undefined;
  }
  if(receipt.runId!==request.runId||receipt.role!==role||!integer(receipt.startedMs)||!integer(receipt.deadlineMs)||receipt.deadlineMs<=receipt.startedMs||receipt.deadlineMs>receipt.startedMs+240000||receipt.deadlineMs>request.runExpiresAt||receipt.deadlineMs<=now()){
   blocked=true;last={role,trigger,outcome:'unknown_admission',noWork:false,complete:false};return;
  }
  let unknown=false,noWork=false,complete=false;
  try{
   if(!available())noWork=true;
   else{
    const work=await options.peekWork(role);if(typeof work!=='boolean')throw Error('Unknown work receipt');
    if(!work)noWork=true;
    else if(!available()||now()>=receipt.deadlineMs||monotonic()>=originalMono+Math.min(240000,receipt.deadlineMs-started))throw Error('Original run unavailable');
    else{
     const result=await options.run(Object.freeze({...receipt,trigger,slotMs,sourceHash,monotonicDeadline:originalMono+Math.min(240000,receipt.deadlineMs-started)}));
     if(!result||typeof result.unknown!=='boolean'||typeof result.complete!=='boolean')throw Error('Unknown review result');
     unknown=result.unknown;complete=!unknown&&result.complete;
    }
   }
  }catch{unknown=true;}
  let ended;
  try{ended=await options.budget.endRun({runId:request.runId,outcome:unknown?'unknown':'known'});}catch{ended={status:'unknown'};}
  if(unknown||ended.status!=='ended')blocked=true;
  last={role,trigger,outcome:unknown?'unknown':ended.status,noWork,complete};
 };
 const own=(work:()=>Promise<void>):Promise<void>=>{
  const promise=Promise.resolve().then(work);active=promise;
  void promise.then(()=>{if(active===promise)active=undefined;},()=>{blocked=true;if(active===promise)active=undefined;});return promise;
 };
 const wake=():Promise<void>=>{
  if(!available())return Promise.resolve();
  if(active){queued=true;return active;}
  return own(async()=>{
   // At most one coalesced successor per notification group. Persistent hook
   // debt and the next eligible tick retain anything beyond this finite lane.
   queued=false;await originalRun('batch','immediate',null);
   if(queued&&available()){queued=false;await originalRun('batch','immediate',null);}
  });
 };
 return Object.freeze({
  wake,
  async tick():Promise<void>{
   if(!available()||active)return;
   if(queued){await wake();if(!available()||active)return;}
   const sampled=now();if(!integer(sampled))throw Error('Invalid reviewer clock');
   const slot=Math.floor(sampled/3600000)*3600000;
   const due:Array<{key:string;role:Role;trigger:Trigger}>=[{key:'hourly',role:'batch',trigger:'hourly'}];
   await own(async()=>{
    for(const item of due){if(!available())break;const previous=seen.get(item.key);
     if(previous&&previous.slot>slot||previous?.slot===slot&&(previous.attempts>=2||sampled<previous.nextMs))continue;
     // Mark before the actual attempt. An unknown ACK is not a reason to retry
     // the same slot; the persistent store arbitrates restart/other containers.
     const marker={slot,attempts:previous?.slot===slot?previous.attempts+1:1,nextMs:Infinity};seen.set(item.key,marker);
     const outcome=await originalRun(item.role,item.trigger,slot);
     // Only an acknowledged busy owner permits one bounded current-slot
     // reconsideration. No expired-slot catchup or unknown-outcome retry.
     if(outcome==='busy'&&marker.attempts===1)marker.nextMs=now()+300000;
    }
   });
  },
  status:()=>Object.freeze({enabled,closed,blocked,deferredUntilMs:notBefore,pending:active?1:0,queued,last:last?Object.freeze({...last}):null}),
  async close():Promise<void>{
   closed=true;queued=false;if(!active)return;
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{await Promise.race([active,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Claude reviewer run drain incomplete')),55000);})]);}finally{clearTimeout(timer);}
  },
 });
}
