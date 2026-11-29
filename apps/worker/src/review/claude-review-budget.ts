import {withClaudeReleaseBudgetGuards} from '@tsukimi/db/d1';
import type {AnyD1Database} from 'drizzle-orm/d1';
import {remoteD1Failure,type RemoteD1Failure} from '@tsukimi/db/d1/remote';

export type ClaudeAuthorityKind='kernel'|'lifecycle-v0';
export interface ClaudeWorkerAuthority {workerId:string;generation:string;sourceHash:string}
export interface ClaudeBeginRun {runId:string;role:'batch'|'scheduled';trigger:'immediate'|'hourly'|'daily';slotMs:number|null;runExpiresAt:number;sourceHash:string}
export interface ClaudeBudgetRequest extends ClaudeWorkerAuthority {attemptId:string;runId:string;kernelRunId:string;ownerId:string|null;role:'batch'|'scheduled';requestHash:string;requestBytes:number;imageCount:number;imageBytes:number;imageHash:string;maxTokens:4096;model:'claude-sonnet-5-5';effort:'medium';deadlineMs:number}
export interface ClaudeBudgetReservation extends ClaudeBudgetRequest {status:'admitted';day:string;startedMs:number;reservedMicroUsd:4040960}
export interface ClaudeTokenUsage {input_tokens:number;cache_creation_input_tokens:number;cache_read_input_tokens:number;output_tokens:number;cache_creation:{ephemeral_5m_input_tokens:number;ephemeral_1h_input_tokens:number}}
export type ClaudeBudgetReserveResult=ClaudeBudgetReservation|{status:'denied'|'unknown'};
export type ClaudeBudgetBeginDenial='busy'|'retained'|'slot'|'budget'|'disabled'|'clock'|'capacity'|'replay';
export type ClaudeBudgetBeginResult={status:'admitted';runId:string;role:'batch'|'scheduled';startedMs:number;deadlineMs:number}|{status:'denied';reason?:ClaudeBudgetBeginDenial}|{status:'unknown'};
export type ClaudeBudgetSettleResult={status:'settled';actualMicroUsd:number}|{status:'unknown'};
export type ClaudeBudgetEndResult={status:'ended'|'retained'|'denied'|'unknown'};
export interface ClaudeBudgetFailure {readonly operation:'begin'|'reserve'|'settle'|'end';readonly stage:RemoteD1Failure['stage']|'unknown'|'acknowledgment'|'receipt';readonly httpStatus:number|null;readonly requestId:string|null;readonly code:RemoteD1Failure['code']}
export interface ClaudeReviewBudget {beginRun(input:unknown):Promise<ClaudeBudgetBeginResult>;reserve(input:unknown):Promise<ClaudeBudgetReserveResult>;settle(reservation:unknown,usage:unknown):Promise<ClaudeBudgetSettleResult>;endRun(input:unknown):Promise<ClaudeBudgetEndResult>;status():{enabled:boolean;closed:boolean;pending:number;lastFailure?:Readonly<ClaudeBudgetFailure>};whenIdle():Promise<void>;close():Promise<void>}

const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const day=`strftime('%Y-%m-%d',${clock}/1000,'unixepoch')`;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex32=/^[0-9a-f]{32}$/,hex64=/^[0-9a-f]{64}$/;
const bytes=(value:string)=>new TextEncoder().encode(value).byteLength;
const integer=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const copy=(value:unknown):Record<string,unknown>|undefined=>{
 try{if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return;
  const keys=Reflect.ownKeys(value),ds=Object.getOwnPropertyDescriptors(value);if(keys.some(k=>typeof k!=='string'||!ds[k]?.enumerable||!Object.hasOwn(ds[k]!,'value')))return;
  return Object.fromEntries((keys as string[]).map(k=>[k,ds[k]!.value]));
 }catch{return;}
};
const exact=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const requestKeys=['attemptId','runId','kernelRunId','ownerId','role','workerId','generation','sourceHash','requestHash','requestBytes','imageCount','imageBytes','imageHash','maxTokens','model','effort','deadlineMs']as const;
const usageKeys=['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens','cache_creation']as const;
/** Prices are USD microdollars, rounded up once after the exact tenth-microdollar
 * sum. Image tokens are included in input usage, never separately billed. */
export function claudeUsageMicroUsd(source:unknown):number|undefined {
 const u=copy(source);if(!u||!exact(u,usageKeys))return;const c=copy(u.cache_creation);
 if(!c||!exact(c,['ephemeral_5m_input_tokens','ephemeral_1h_input_tokens'])||usageKeys.slice(0,4).some(k=>!integer(u[k]))||Object.values(c).some(v=>!integer(v)))return;
 const input=u.input_tokens as number,created=u.cache_creation_input_tokens as number,read=u.cache_read_input_tokens as number,output=u.output_tokens as number,five=c.ephemeral_5m_input_tokens as number,hour=c.ephemeral_1h_input_tokens as number;
 if(input+created+read>1000000||output>4096||five+hour!==created)return;
 const result=Math.ceil((input*20+five*25+hour*40+read+output*100)/10);
 return Number.isSafeInteger(result)&&result<=4040960?result:undefined;
}
const validRequest=(source:unknown,authority:ClaudeWorkerAuthority):ClaudeBudgetRequest|undefined=>{
 const v=copy(source);if(!v||!exact(v,requestKeys)||['attemptId','runId','kernelRunId','workerId'].some(k=>typeof v[k]!=='string'||!uuid.test(v[k]))||!['batch','scheduled'].includes(v.role as string)||
 (v.role==='batch'?typeof v.ownerId!=='string'||!uuid.test(v.ownerId):v.ownerId!==null)||v.workerId!==authority.workerId||v.generation!==authority.generation||v.sourceHash!==authority.sourceHash||
 ['sourceHash','requestHash','imageHash'].some(k=>typeof v[k]!=='string'||!hex64.test(v[k]))||!integer(v.requestBytes)||v.requestBytes<1||v.requestBytes>1048576||!integer(v.imageCount)||v.imageCount>64||!integer(v.imageBytes)||v.imageBytes>v.requestBytes||v.imageCount===0&&v.imageBytes!==0||v.imageCount>0&&v.imageBytes===0||v.model!=='claude-sonnet-5-5'||v.effort!=='medium'||v.maxTokens!==4096||!integer(v.deadlineMs))return;
 return Object.freeze(v)as unknown as ClaudeBudgetRequest;
};
const control=(p:string)=>`EXISTS(SELECT 1 FROM app_review_worker_control c WHERE c.role=${p}.role AND c.enabled=1 AND c.worker_id=${p}.worker_id AND c.generation=${p}.generation AND c.source_hash=${p}.source_hash)`;
const rolled=`COALESCE((SELECT sum(charged_micro_usd) FROM app_review_claude_days WHERE day BETWEEN date(${clock}/1000,'unixepoch','-30 days') AND ${day}),0)`;
const beginGuard=`s.active_run_id IS NULL AND s.last_ms<=${clock} AND s.day<=${day} AND CASE WHEN s.day=${day} THEN s.begins ELSE 0 END<128 AND (s.run_rows<4096 OR EXISTS(SELECT 1 FROM app_review_claude_runs WHERE state='known' AND started_ms<${clock}-2678400000)) AND NOT EXISTS(SELECT 1 FROM app_review_claude_runs WHERE run_id=p.run_id) AND ${control('p')} AND p.source_hash=supplied_source_hash AND p.deadline_ms>${clock} AND p.deadline_ms<=${clock}+240000 AND ((p.trigger='immediate' AND p.role='batch' AND p.slot_ms IS NULL) OR(p.trigger='hourly' AND p.role='batch' AND p.slot_ms=CAST(${clock}/3600000 AS INTEGER)*3600000 AND EXISTS(SELECT 1 FROM app_review_claude_slots WHERE name='hourly' AND slot_ms<p.slot_ms)) OR(p.trigger='daily' AND p.role='scheduled' AND p.slot_ms=CAST(${clock}/3600000 AS INTEGER)*3600000 AND strftime('%H',${clock}/1000,'unixepoch','+9 hours') IN('09','12','15','18','20','21','22','23') AND EXISTS(SELECT 1 FROM app_review_claude_slots WHERE name='daily-'||strftime('%H',${clock}/1000,'unixepoch','+9 hours') AND slot_ms<p.slot_ms)))`;
const reserveGuard=`s.active_run_id=p.run_id AND s.last_ms<=${clock} AND s.day<=${day} AND CASE WHEN s.day=${day} THEN s.attempts ELSE 0 END<128 AND CASE WHEN s.day=${day} THEN s.request_bytes ELSE 0 END+p.request_bytes<=16777216 AND CASE WHEN s.day=${day} THEN s.day_reserved_micro_usd+s.day_charged_micro_usd ELSE 0 END+4040960<=10000000 AND s.held_micro_usd+4040960+${rolled}<=150000000 AND s.attempt_rows<4096 AND NOT EXISTS(SELECT 1 FROM app_review_claude_attempts WHERE attempt_id=p.attempt_id) AND NOT EXISTS(SELECT 1 FROM app_review_claude_attempts WHERE run_id=p.run_id AND state='reserved') AND (SELECT count(*) FROM app_review_claude_attempts WHERE run_id=p.run_id)<8 AND ${control('p')} AND EXISTS(SELECT 1 FROM app_review_claude_runs r JOIN app_review_kernel_runs k ON k.run_id=p.kernel_run_id WHERE r.run_id=p.run_id AND r.state='running' AND r.role=p.role AND r.worker_id=p.worker_id AND r.generation=p.generation AND r.source_hash=p.source_hash AND r.deadline_ms=p.deadline_ms AND r.deadline_ms>${clock} AND (r.kernel_run_id IS NULL OR(r.kernel_run_id=p.kernel_run_id AND r.owner_id IS p.owner_id)) AND k.role=p.role AND k.owner_id IS p.owner_id AND k.worker_id=p.worker_id AND k.generation=p.generation AND k.source_hash=p.source_hash AND k.started_ms<=${clock} AND k.lease_until>=p.deadline_ms AND p.deadline_ms<=k.started_ms+240000)`;
const returning=`attempt_id,run_id,kernel_run_id,owner_id,role,worker_id,generation,source_hash,request_hash,request_bytes,image_count,image_bytes,image_hash,max_tokens,model,effort,deadline_ms,day,started_ms,reserved_micro_usd`;
function receiptRows(result:unknown):Record<string,unknown>[] {
 if(!Array.isArray(result)||result.length!==1||bytes(JSON.stringify(result))>16384)throw Error('receipt');const item=copy(result[0]);
 if(!item||item.success!==true||!Array.isArray(item.results)||item.results.length>1||item.results.some(v=>!copy(v)))throw Error('receipt');return item.results as Record<string,unknown>[];
}

/** Trusted in-process D1 cost accounting. Unknown admissions retain the real
 * promise and conservative debit. No network, provider secret or reset API. */
export function createClaudeReviewBudget(binding:Pick<AnyD1Database,'prepare'|'batch'>,options:{enabled?:boolean;authority:ClaudeWorkerAuthority;authorityKind?:ClaudeAuthorityKind;replayRetention?:boolean;pilotHistoryRetention?:boolean;nativeRunDeadline?:boolean;releaseAccounting?:boolean;acknowledgmentMs?:number;drainMs?:number}):ClaudeReviewBudget {
 const a=copy(options?.authority),ack=options?.acknowledgmentMs??5000,drain=options?.drainMs??55000;
 const authorityKind=options?.authorityKind??'kernel';if(authorityKind!=='kernel'&&authorityKind!=='lifecycle-v0')throw Error('Invalid Claude budget configuration');
 const originalReserveGuard=authorityKind==='lifecycle-v0'?reserveGuard.replace('JOIN app_review_kernel_runs k ON k.run_id=p.kernel_run_id',"JOIN app_review_claude_lifecycle_runs k ON k.run_id=p.kernel_run_id AND k.logical_run_id=r.run_id AND k.state='running'"):reserveGuard;
 if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function'||!a||!exact(a,['workerId','generation','sourceHash'])||typeof a.workerId!=='string'||!uuid.test(a.workerId)||typeof a.generation!=='string'||!hex32.test(a.generation)||typeof a.sourceHash!=='string'||!hex64.test(a.sourceHash)||options.enabled!==undefined&&typeof options.enabled!=='boolean'||options.replayRetention!==undefined&&typeof options.replayRetention!=='boolean'||options.pilotHistoryRetention!==undefined&&typeof options.pilotHistoryRetention!=='boolean'||options.pilotHistoryRetention===true&&options.replayRetention!==true||options.nativeRunDeadline!==undefined&&typeof options.nativeRunDeadline!=='boolean'||options.releaseAccounting!==undefined&&typeof options.releaseAccounting!=='boolean'||!integer(ack)||ack<1||ack>5000||!integer(drain)||drain<1||drain>55000)throw Error('Invalid Claude budget configuration');
 const oldRun=`EXISTS(SELECT 1 FROM app_review_claude_runs WHERE state='known' AND started_ms<${clock}-2678400000)`,retainedOldRun=`EXISTS(SELECT 1 FROM app_review_claude_runs WHERE state='known' AND started_ms<${clock}-2678400000${options.replayRetention===true?" AND NOT EXISTS(SELECT 1 FROM app_review_claude_replay_cases p WHERE p.logical_run_id=app_review_claude_runs.run_id)":""}${options.pilotHistoryRetention===true?" AND NOT EXISTS(SELECT 1 FROM app_review_claude_pilot_history h WHERE h.logical_run_id=app_review_claude_runs.run_id)":""})`,originalBeginGuard=beginGuard.replace(oldRun,retainedOldRun);
 const selectedBeginGuard=options.releaseAccounting===true?withClaudeReleaseBudgetGuards(originalBeginGuard,'p'):originalBeginGuard,selectedReserveGuard=options.releaseAccounting===true?withClaudeReleaseBudgetGuards(originalReserveGuard,'p'):originalReserveGuard;
 const authority=Object.freeze(a)as unknown as ClaudeWorkerAuthority,enabled=options.enabled===true,pending=new Set<Promise<unknown>>();let closing=false,closePromise:Promise<void>|undefined;
 let lastFailure:Readonly<ClaudeBudgetFailure>|undefined;
 const execute=async<T>(operation:ClaudeBudgetFailure['operation'],sql:string,params:unknown[],parse:(rows:Record<string,unknown>[])=>T,unknown:T,diagnostic?:{sql:string;params:unknown[]}):Promise<T>=>{
  if(closing||pending.size>=2)return unknown;
  const started=performance.now(),actual=Promise.resolve().then(()=>binding.batch([binding.prepare(sql).bind(...params),...(diagnostic?[binding.prepare(diagnostic.sql).bind(...diagnostic.params)]:[])]));pending.add(actual);void actual.then(()=>pending.delete(actual),()=>pending.delete(actual));let timer:ReturnType<typeof setTimeout>|undefined;
  let stage:ClaudeBudgetFailure['stage']='unknown';const expired=Error('acknowledgment');
  try{const result=await Promise.race([actual,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(expired),ack);})]);if(performance.now()-started>=ack)throw expired;stage='receipt';if(!diagnostic)return parse(receiptRows(result));if(!Array.isArray(result)||result.length!==2)throw Error('receipt');const inserted=receiptRows([result[0]]),reason=receiptRows([result[1]]);if(reason.length!==1||!exact(reason[0]!,['reason'])||typeof reason[0]!.reason!=='string'||!['busy','retained','slot','budget','disabled','clock','capacity','replay'].includes(reason[0]!.reason))throw Error('receipt');return parse(inserted.length?inserted:reason);}catch(error){const remote=remoteD1Failure(error);lastFailure=Object.freeze({operation,stage:error===expired?'acknowledgment':remote?.stage??stage,httpStatus:remote?.httpStatus??null,requestId:remote?.requestId??null,code:remote?.code??null});return unknown;}finally{clearTimeout(timer);}
 };
 const whenIdle=async()=>{const deadline=performance.now()+drain;while(pending.size){let timer:ReturnType<typeof setTimeout>|undefined;const remaining=deadline-performance.now();if(remaining<=0)throw Error('claude_budget_drain_incomplete');try{await Promise.race([Promise.allSettled([...pending]),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('claude_budget_drain_incomplete')),remaining);})]);}finally{clearTimeout(timer);}}};
 return Object.freeze({
  status:()=>Object.freeze({enabled,closed:closing,pending:pending.size,...(lastFailure?{lastFailure}:{})}),whenIdle,
  close(){closing=true;return closePromise??=whenIdle();},
  async beginRun(input:unknown):Promise<ClaudeBudgetBeginResult>{
   const v=copy(input);if(!enabled||closing||!v||!exact(v,['runId','role','trigger','slotMs','runExpiresAt','sourceHash'])||typeof v.runId!=='string'||!uuid.test(v.runId)||!['batch','scheduled'].includes(v.role as string)||!['immediate','hourly','daily'].includes(v.trigger as string)||v.sourceHash!==authority.sourceHash||!integer(v.runExpiresAt)||(v.trigger==='immediate'?v.slotMs!==null:!integer(v.slotMs)))return {status:'denied'};
   // Replay keeps the earlier caller ceiling, but D1 owns its actual run clock.
   const values=options.nativeRunDeadline===true?`?,?,?,?,MIN(?,${clock}+240000),?,?,?,?`:'?,?,?,?,?,?,?,?,?';
   const sql=`WITH p(run_id,role,trigger,slot_ms,deadline_ms,worker_id,generation,source_hash,supplied_source_hash)AS(VALUES(${values})) INSERT INTO app_review_claude_runs(run_id,role,trigger,slot_ms,deadline_ms,worker_id,generation,source_hash,started_ms)SELECT p.run_id,p.role,p.trigger,p.slot_ms,p.deadline_ms,p.worker_id,p.generation,p.source_hash,${clock} FROM p,app_review_claude_state s WHERE s.id=1 AND ${selectedBeginGuard} RETURNING run_id,role,started_ms,deadline_ms`;
   const params=[v.runId,v.role,v.trigger,v.slotMs,v.runExpiresAt,authority.workerId,authority.generation,authority.sourceHash,v.sourceHash];
   const reason=`WITH p(run_id,role,trigger,slot_ms,deadline_ms,worker_id,generation,source_hash,supplied_source_hash)AS(VALUES(?,?,?,?,?,?,?,?,?)) SELECT CASE WHEN NOT ${control('p')} THEN 'disabled' WHEN s.last_ms>${clock} OR s.day>${day} THEN 'clock' WHEN s.active_run_id IS NOT NULL THEN CASE WHEN EXISTS(SELECT 1 FROM app_review_claude_runs r WHERE r.run_id=s.active_run_id AND r.state='running' AND r.deadline_ms>${clock}) THEN 'busy' ELSE 'retained' END WHEN EXISTS(SELECT 1 FROM app_review_claude_runs WHERE run_id=p.run_id) THEN 'replay' WHEN CASE WHEN s.day=${day} THEN s.begins ELSE 0 END>=128 THEN 'budget' WHEN s.run_rows>=4096 AND NOT EXISTS(SELECT 1 FROM app_review_claude_runs WHERE state='known' AND started_ms<${clock}-2678400000) THEN 'capacity' ELSE 'slot' END AS reason FROM p,app_review_claude_state s WHERE s.id=1`;
   return execute<ClaudeBudgetBeginResult>('begin',sql,params,rows=>{if(!rows.length)return {status:'denied'};const row=rows[0]!;if(exact(row,['reason']))return {status:'denied',reason:row.reason as ClaudeBudgetBeginDenial};if(!exact(row,['run_id','role','started_ms','deadline_ms'])||row.run_id!==v.runId||row.role!==v.role||!integer(row.started_ms)||!integer(row.deadline_ms)||(options.nativeRunDeadline===true?row.deadline_ms>(v.runExpiresAt as number):row.deadline_ms!==v.runExpiresAt)||row.deadline_ms<=row.started_ms||row.deadline_ms>row.started_ms+240000)throw Error('receipt');return Object.freeze({status:'admitted',runId:v.runId as string,role:v.role as 'batch'|'scheduled',startedMs:row.started_ms,deadlineMs:row.deadline_ms as number});},{status:'unknown'},{sql:reason.replace(oldRun,retainedOldRun),params});
  },
  async reserve(input:unknown):Promise<ClaudeBudgetReserveResult>{
   const v=validRequest(input,authority);if(!enabled||closing||!v)return {status:'denied'};
   const columns='attempt_id,run_id,kernel_run_id,owner_id,role,worker_id,generation,source_hash,request_hash,request_bytes,image_count,image_bytes,image_hash,max_tokens,model,effort,deadline_ms';
   const sql=`WITH p(${columns})AS(VALUES(${requestKeys.map(()=>'?').join(',')})) INSERT INTO app_review_claude_attempts(${columns},day,started_ms)SELECT ${columns.split(',').map(k=>'p.'+k).join(',')},${day},${clock} FROM p,app_review_claude_state s WHERE s.id=1 AND ${selectedReserveGuard} RETURNING ${returning}`;
   return execute<ClaudeBudgetReserveResult>('reserve',sql,requestKeys.map(k=>v[k]),rows=>{if(!rows.length)return {status:'denied'};const row=rows[0]!,snake=columns.split(',');if(!exact(row,[...snake,'day','started_ms','reserved_micro_usd'])||snake.some((k,i)=>row[k]!==v[requestKeys[i]!])||typeof row.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(row.day)||!integer(row.started_ms)||row.started_ms>=v.deadlineMs||row.reserved_micro_usd!==4040960)throw Error('receipt');return Object.freeze({...v,status:'admitted',day:row.day,startedMs:row.started_ms,reservedMicroUsd:4040960}) as ClaudeBudgetReservation;},{status:'unknown'});
  },
  async settle(input:unknown,providedUsage:unknown):Promise<ClaudeBudgetSettleResult>{
   const r=copy(input),raw=r&&Object.fromEntries(requestKeys.map(k=>[k,r[k]])),v=raw&&validRequest(raw,authority),cost=claudeUsageMicroUsd(providedUsage);
   if(!enabled||closing||!r||!exact(r,[...requestKeys,'status','day','startedMs','reservedMicroUsd'])||r.status!=='admitted'||!v||!integer(r.startedMs)||typeof r.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(r.day)||r.reservedMicroUsd!==4040960||cost===undefined)return {status:'unknown'};
   const u=copy(providedUsage)!,c=copy(u.cache_creation)!,usageJson=JSON.stringify({input_tokens:u.input_tokens,cache_creation_input_tokens:u.cache_creation_input_tokens,cache_read_input_tokens:u.cache_read_input_tokens,output_tokens:u.output_tokens,cache_creation:{ephemeral_5m_input_tokens:c.ephemeral_5m_input_tokens,ephemeral_1h_input_tokens:c.ephemeral_1h_input_tokens}});
   const columns='attempt_id,run_id,kernel_run_id,owner_id,role,worker_id,generation,source_hash,request_hash,request_bytes,image_count,image_bytes,image_hash,max_tokens,model,effort,deadline_ms';
   const match=columns.split(',').map(k=>`${k}${k==='owner_id'?' IS':'='}?`).join(' AND ')+` AND day=? AND started_ms=? AND reserved_micro_usd=4040960`;
   const sql=`UPDATE app_review_claude_attempts SET state='settled',actual_micro_usd=?,usage_json=?,settled_ms=CASE WHEN state='reserved' THEN ${clock} ELSE settled_ms END WHERE ${match} AND (state='reserved' OR(state='settled' AND actual_micro_usd=? AND usage_json=?)) RETURNING actual_micro_usd`;
   return execute('settle',sql,[cost,usageJson,...requestKeys.map(k=>v[k]),r.day,r.startedMs,cost,usageJson],rows=>{if(rows.length!==1||!exact(rows[0]!,['actual_micro_usd'])||rows[0]!.actual_micro_usd!==cost)return {status:'unknown'};return {status:'settled',actualMicroUsd:cost};},{status:'unknown'});
  },
  async endRun(input:unknown):Promise<ClaudeBudgetEndResult>{
   const v=copy(input);if(!enabled||closing||!v||!exact(v,['runId','outcome'])||typeof v.runId!=='string'||!uuid.test(v.runId)||!['known','unknown'].includes(v.outcome as string))return {status:'denied'};
   const state=v.outcome==='known'?'known':'unknown',sql=`UPDATE app_review_claude_runs SET state=?,ended_ms=${clock} WHERE run_id=? AND worker_id=? AND generation=? AND source_hash=? AND state='running' AND EXISTS(SELECT 1 FROM app_review_claude_state WHERE id=1 AND active_run_id=run_id AND last_ms<=${clock}) AND (?='unknown' OR NOT EXISTS(SELECT 1 FROM app_review_claude_attempts WHERE run_id=? AND state='reserved')) RETURNING state`;
   return execute<ClaudeBudgetEndResult>('end',sql,[state,v.runId,authority.workerId,authority.generation,authority.sourceHash,state,v.runId],rows=>{if(!rows.length)return {status:'denied'};if(!exact(rows[0]!,['state'])||rows[0]!.state!==state)throw Error('receipt');return {status:state==='known'?'ended':'retained'};},{status:'unknown'});
  },
 });
}
