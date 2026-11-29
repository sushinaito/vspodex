import type {AnyD1Database} from 'drizzle-orm/d1';
import {performance} from 'node:perf_hooks';
export interface ClaudeLifecycleAuthority {workerId:string;generation:string;sourceHash:string}
export interface ClaudeLifecycleOptions {enabled?:boolean;authority:ClaudeLifecycleAuthority;identity:{snapshotId:string;catalogHash:string};replayRetention?:boolean;pilotHistoryRetention?:boolean;currentAcceptance?:boolean;acknowledgmentMs?:number;drainMs?:number}
export interface ClaudeLifecycleOriginal {logicalRunId:string;runId:string;ownerId:string;deadlineMs:number}
export interface ClaudeLifecycleCase {stream_id:string;phase:'scheduled'|'live';host_revision:string;reason:string;phase_advanced:boolean}
export type ClaudeLifecycleClaim={status:'claimed';runId:string;ownerId:string;leaseUntil:number;records:readonly ClaudeLifecycleCase[]}|{status:'empty'|'denied'|'unknown'};
export type ClaudeLifecycleRecordReceipt={status:'recorded';outcome:'complete'|'pending'|'unknown'|'missed';nextEligibleMs:number|null;sourceChanged:boolean;phaseAdvanced:boolean}|{status:'stale'|'denied'|'unknown'};
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)",base='app_review_claude_lifecycle_',cmd=base+'command';
const p=(k:string)=>`json_extract(request_json,'$.${k}')`;
const candidates = `
  SELECT s.id AS stream_id, coalesce(h.phase, s.status) AS phase, r.host_revision,
         coalesce(h.reason, 'first_observed') AS reason, coalesce(h.phase_advanced, 0) AS phase_advanced
  FROM public__stream s
  JOIN public__channel c ON c.id = s.channel_id
  JOIN app_correction_revision r ON r.stream_id = s.id
  LEFT JOIN ${base}cases h ON h.stream_id = s.id AND (
    h.phase = s.status OR (h.phase = 'scheduled' AND h.state = 'pending' AND h.phase_advanced = 1)
  )
  WHERE s.status IN ('scheduled', 'live') AND s.is_hidden = 0
    AND c.is_active = 1 AND c.review_status = 'approved'
    AND length(r.host_revision) = 32
    AND NOT EXISTS (SELECT 1 FROM ${base}state WHERE overflow = 1)
    AND (
      h.stream_id IS NULL OR (h.state = 'pending' AND h.next_ms <= ${clock})
      OR (h.state = 'complete' AND h.host_revision <> r.host_revision)
    )
  ORDER BY coalesce(h.created_ms, 0), s.id, phase
  LIMIT 8`;

// The native singleton binds the original run and the current phase and revision before selecting a case.
const acceptanceCandidates = `
  SELECT s.id AS stream_id, q.phase, r.host_revision,
         coalesce(h.reason, 'acceptance_selected') AS reason, coalesce(h.phase_advanced, 0) AS phase_advanced
  FROM app_review_claude_acceptance_state a JOIN app_review_claude_acceptance_scopes q
  JOIN public__stream s ON s.id = q.stream_id
  JOIN public__channel c ON c.id = s.channel_id
  JOIN app_correction_revision r ON r.stream_id = s.id
  LEFT JOIN ${base}cases h ON h.stream_id = s.id AND h.phase = q.phase
  WHERE a.id = 1 AND a.state = 'running'
    AND a.logical_run_id   = (SELECT ${p('logicalRunId')} FROM ${cmd})
    AND a.kernel_run_id    = (SELECT ${p('runId')} FROM ${cmd})
    AND a.owner_id         = (SELECT ${p('ownerId')} FROM ${cmd})
    AND a.run_deadline_ms  = (SELECT ${p('deadlineMs')} FROM ${cmd})
    AND s.status = q.phase AND r.host_revision = q.host_revision AND s.is_hidden = 0
    AND c.is_active = 1 AND c.review_status = 'approved'
    AND NOT EXISTS (SELECT 1 FROM ${base}state WHERE overflow = 1)
    AND (h.stream_id IS NULL OR (h.state IN ('pending', 'complete', 'missed') AND h.phase_advanced = 0))
  ORDER BY q.ordinal
  LIMIT 4`;

const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const bytes=(v:string)=>Buffer.byteLength(v,'utf8');
const copy=(v:unknown):Record<string,unknown>|undefined=>{try{if(!v||typeof v!=='object'||Array.isArray(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))return;const d=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(v);if(keys.some(k=>typeof k!=='string'||!d[k]?.enumerable||!Object.hasOwn(d[k]!,'value')))return;return Object.fromEntries((keys as string[]).map(k=>[k,d[k]!.value]));}catch{return;}};
const exact=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).sort().join(',')===keys.sort().join(',');
const validOriginal=(v:unknown):v is ClaudeLifecycleOriginal=>{const r=copy(v);return !!r&&exact(r,['logicalRunId','runId','ownerId','deadlineMs'])&&['logicalRunId','runId','ownerId'].every(k=>typeof r[k]==='string'&&uuid.test(r[k]))&&Number.isSafeInteger(r.deadlineMs)&&(r.deadlineMs as number)>0;};
const claimSql=[
 `DELETE FROM ${base}cases WHERE(stream_id,phase)IN(SELECT stream_id,phase FROM ${base}cases WHERE state IN('pending','complete','missed')AND updated_ms<${clock}-604800000 AND NOT EXISTS(SELECT 1 FROM ${base}runs WHERE run_id=${base}cases.run_id AND state<>'known')ORDER BY updated_ms,stream_id,phase LIMIT 16)`,
 `DELETE FROM ${base}runs WHERE run_id IN(SELECT run_id FROM ${base}runs WHERE state='known'AND started_ms<${clock}-604800000 AND NOT EXISTS(SELECT 1 FROM ${base}cases WHERE run_id=${base}runs.run_id)ORDER BY started_ms,run_id LIMIT 16)`,
 `INSERT INTO ${base}runs(run_id,logical_run_id,role,owner_id,worker_id,generation,source_hash,started_ms,lease_until)SELECT ${p('runId')},${p('logicalRunId')},'batch',${p('ownerId')},${p('workerId')},${p('generation')},${p('sourceHash')},${clock},${p('deadlineMs')}FROM ${cmd} WHERE EXISTS(SELECT 1 FROM(${candidates}))AND NOT EXISTS(SELECT 1 FROM ${base}runs WHERE run_id=${p('runId')}OR logical_run_id=${p('logicalRunId')}OR owner_id=${p('ownerId')})AND(SELECT count(*)FROM ${base}runs)<2048 AND(SELECT count(*)FROM ${base}cases)<2048 AND EXISTS(SELECT 1 FROM ${base}state WHERE day<=strftime('%Y-%m-%d',${clock}/1000,'unixepoch')AND CASE WHEN day=strftime('%Y-%m-%d',${clock}/1000,'unixepoch')THEN claims ELSE 0 END<128)`,
 `INSERT INTO ${base}cases(stream_id,phase,host_revision,run_id,state,created_ms,updated_ms)SELECT stream_id,phase,host_revision,${p('runId')},'active',${clock},${clock} FROM(${candidates}),${cmd} WHERE admitted=1 ON CONFLICT(stream_id,phase)DO UPDATE SET run_id=excluded.run_id,host_revision=excluded.host_revision,state='active',updated_ms=excluded.updated_ms`,
 `UPDATE ${base}state SET day=strftime('%Y-%m-%d',${clock}/1000,'unixepoch'),claims=CASE WHEN day=strftime('%Y-%m-%d',${clock}/1000,'unixepoch')THEN claims+1 ELSE 1 END WHERE id=1 AND(SELECT admitted FROM ${cmd})=1`,
 `UPDATE ${cmd} SET wire=CASE WHEN admitted=0 THEN CASE WHEN EXISTS(SELECT 1 FROM ${base}state WHERE overflow=1)OR EXISTS(SELECT 1 FROM(${candidates}))THEN '{"status":"denied"}'ELSE '{"status":"empty"}'END ELSE json_object('status','claimed','runId',${p('runId')},'ownerId',${p('ownerId')},'leaseUntil',${p('deadlineMs')},'records',json((SELECT json_group_array(json_object('stream_id',stream_id,'phase',phase,'host_revision',host_revision,'reason',reason,'phase_advanced',json(CASE WHEN phase_advanced=1 THEN 'true'ELSE 'false'END)))FROM(SELECT * FROM ${base}cases WHERE run_id=${p('runId')}ORDER BY stream_id,phase))))END`,
];
const scope=`SELECT h.phase,h.host_revision FROM ${base}cases h WHERE h.run_id=${p('runId')}AND h.stream_id=${p('streamId')}AND h.state='active'AND h.phase=coalesce(${p('phase')},(SELECT status FROM public__stream WHERE id=${p('streamId')}))`;
const evidenceJson=`WITH chip_projection AS MATERIALIZED(SELECT * FROM public__stream_collaborator WHERE stream_id=(SELECT ${p('streamId')}FROM ${cmd})ORDER BY id LIMIT 9)SELECT json_object('status','evidence','stream_id',s.id,'phase',h.phase,'host_revision',h.host_revision,'title',substr(s.title,1,512),'description',substr(s.description,1,1536),'status_now',s.status,'channel_id',s.channel_id,'complete',json('false'),'projection_partial',json('true'),
 'chat',json((SELECT json_group_array(json_object('author_name',substr(author_display_name,1,64),'author_channel_id',author_channel_uuid,'message',substr(message,1,160),'observed_at',ts_emitted))FROM(SELECT * FROM public__chat_event WHERE stream_id=s.id ORDER BY ts_emitted DESC LIMIT 8))),
 'chips',json((SELECT json_group_array(json_object('id',id,'raw_name',substr(raw_name,1,100),'matched_channel_id',matched_channel_id,'external_streamer_id',external_streamer_id,'review_status',review_status,'source',source))FROM(SELECT * FROM chip_projection ORDER BY id LIMIT 8))),'chips_truncated',json(CASE WHEN EXISTS(SELECT 1 FROM chip_projection LIMIT 1 OFFSET 8)THEN 'true'ELSE 'false'END),
 'overlap',json((SELECT json_group_array(json_object('stream_id',id,'channel_id',channel_id,'title',substr(title,1,128),'status',status))FROM(SELECT other.* FROM public__stream other WHERE other.id<>s.id AND other.is_hidden=0 AND other.status IN('scheduled','live')AND julianday(coalesce(other.actual_start_at,other.scheduled_start_at))BETWEEN julianday(coalesce(s.actual_start_at,s.scheduled_start_at),'-10 minutes')AND julianday(coalesce(s.actual_start_at,s.scheduled_start_at),'+10 minutes')ORDER BY other.id LIMIT 4))))
 FROM ${cmd} JOIN ${base}cases h ON h.run_id=${p('runId')}AND h.stream_id=${p('streamId')}AND h.state='active'AND h.phase=coalesce(${p('phase')},(SELECT status FROM public__stream WHERE id=${p('streamId')}))JOIN public__stream s ON s.id=h.stream_id JOIN app_correction_revision r ON r.stream_id=s.id WHERE r.host_revision=h.host_revision AND s.is_hidden=0 AND s.status=h.phase`;
const evidenceSql=[`UPDATE ${base}runs SET operations=operations+1 WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})`,
 `UPDATE ${cmd} SET wire=CASE WHEN NOT EXISTS(SELECT 1 FROM(${scope}))THEN '{"status":"denied"}'WHEN EXISTS(SELECT 1 FROM(${scope})h JOIN public__stream s ON s.id=${p('streamId')}WHERE h.phase='scheduled'AND s.status<>'scheduled')THEN '{"status":"missed_schedule_phase"}'WHEN NOT EXISTS(SELECT 1 FROM(${evidenceJson}))THEN '{"status":"stale"}'WHEN length(CAST((${evidenceJson})AS BLOB))>8192 THEN '{"status":"oversized"}'ELSE(${evidenceJson})END`];
const identities=`SELECT id,'channel' kind,substr(display_name,1,100)name,NULL platform FROM public__channel WHERE is_active=1 AND review_status='approved'AND(id=${p('id')}OR display_name=${p('name')})UNION ALL SELECT id,'external'kind,substr(display_name,1,100)name,platform FROM public__external_streamer WHERE review_status='approved'AND(id=${p('id')}OR raw_name=${p('name')}OR display_name=${p('name')}OR platform_handle=${p('name')})ORDER BY kind,id LIMIT 8`;
const identitySql=[`UPDATE ${base}runs SET operations=operations+1 WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})`,
 `UPDATE ${cmd} SET wire=CASE WHEN NOT EXISTS(SELECT 1 FROM(${scope}))THEN '{"status":"denied"}'ELSE json_object('status','identities','complete',json('false'),'projection_partial',json('true'),'ambiguous',json(CASE WHEN(SELECT count(*)FROM(${identities}))<>1 THEN 'true'ELSE 'false'END),'matches',json((SELECT json_group_array(json_object('id',id,'kind',kind,'name',name,'platform',platform,'review_status','approved'))FROM(${identities}))))END`];
// A known current-source race is accounting debt, not a physical unknown. The
// original captured tuple remains the write fence; current source only selects
// the truthful terminal disposition and cannot replace original ownership.
const currentSource=`EXISTS(SELECT 1 FROM public__stream s JOIN app_correction_revision r ON r.stream_id=s.id WHERE s.id=${base}cases.stream_id AND s.is_hidden=0 AND s.status=${base}cases.phase AND r.host_revision=${base}cases.host_revision)`;
const advancedPhase=`phase='scheduled'AND(phase_advanced=1 OR EXISTS(SELECT 1 FROM public__stream s WHERE s.id=${base}cases.stream_id AND s.status<>'scheduled'))`;
const actualOutcome=`CASE WHEN(SELECT ${p('outcome')}FROM ${cmd})='unknown'THEN 'unknown'WHEN ${advancedPhase}THEN 'missed'WHEN(SELECT ${p('outcome')}FROM ${cmd})='complete'AND NOT(${currentSource})THEN 'pending'ELSE(SELECT ${p('outcome')}FROM ${cmd})END`;
const recordedCase=`SELECT * FROM ${base}cases WHERE run_id=${p('runId')}AND stream_id=${p('streamId')}AND phase=${p('phase')}`;
const recordSql=[
 `UPDATE ${base}cases SET state=${actualOutcome},phase_advanced=CASE WHEN ${advancedPhase}THEN 1 ELSE phase_advanced END,reason=(SELECT ${p('reason')}FROM ${cmd}),report=(SELECT ${p('report')}FROM ${cmd}),disposition_audit=json_object('outcome',${actualOutcome},'source_changed',json(CASE WHEN ${currentSource}THEN 'false'ELSE 'true'END),'phase_advanced',json(CASE WHEN ${advancedPhase}THEN 'true'ELSE 'false'END),'observed_phase',(SELECT status FROM public__stream WHERE id=${base}cases.stream_id),'full_review_complete',json('false')),updated_ms=${clock},next_ms=CASE WHEN ${actualOutcome}='pending'THEN ${clock}+900000 ELSE 0 END WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})AND stream_id=(SELECT ${p('streamId')}FROM ${cmd})AND phase=(SELECT ${p('phase')}FROM ${cmd})AND host_revision=(SELECT ${p('hostRevision')}FROM ${cmd})AND state='active'AND((SELECT ${p('outcome')}FROM ${cmd})<>'missed'OR(${advancedPhase}))`,
 `UPDATE ${cmd} SET admitted=changes(),wire=CASE WHEN changes()=1 THEN(SELECT json_object('status','recorded','outcome',state,'nextEligibleMs',CASE WHEN state='pending'THEN next_ms ELSE NULL END,'sourceChanged',json(CASE WHEN json_extract(disposition_audit,'$.source_changed')=1 THEN 'true'ELSE 'false'END),'phaseAdvanced',json(CASE WHEN json_extract(disposition_audit,'$.phase_advanced')=1 THEN 'true'ELSE 'false'END))FROM(${recordedCase}))ELSE '{"status":"stale"}'END`,
 `UPDATE ${base}cases SET state='unknown',reason='sibling_outcome_unknown',updated_ms=${clock} WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})AND state='active'AND EXISTS(SELECT 1 FROM ${cmd} WHERE admitted=1 AND ${p('outcome')}='unknown')`,
 `UPDATE ${base}runs SET operations=operations+1,state=CASE WHEN EXISTS(SELECT 1 FROM ${base}cases WHERE run_id=${base}runs.run_id AND state='unknown')THEN 'unknown'WHEN NOT EXISTS(SELECT 1 FROM ${base}cases WHERE run_id=${base}runs.run_id AND state='active')THEN 'known'ELSE state END WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})`,
];
const finishSql=[
 `UPDATE ${base}cases SET state='unknown',reason='original_outcome_unknown',updated_ms=${clock} WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})AND state='active'AND(SELECT ${p('outcome')}FROM ${cmd})='unknown'`,
 `UPDATE ${base}runs SET state=CASE WHEN(SELECT ${p('outcome')}FROM ${cmd})='unknown'THEN 'unknown'ELSE 'known'END WHERE run_id=(SELECT ${p('runId')}FROM ${cmd})AND(state='known'OR state='running'AND NOT EXISTS(SELECT 1 FROM ${base}cases WHERE run_id=${base}runs.run_id AND state IN('active','unknown'))OR(SELECT ${p('outcome')}FROM ${cmd})='unknown')`,
 `UPDATE ${cmd} SET wire=CASE WHEN ${p('outcome')}='unknown'THEN '{"status":"retained"}'WHEN EXISTS(SELECT 1 FROM ${base}runs WHERE run_id=${p('runId')}AND state='known')THEN '{"status":"recorded"}'ELSE '{"status":"denied"}'END`,
];
/** Internal fixed SQL only. Logical timeouts inhibit this instance while actual
 * D1 promises stay owned; no replay, lease renewal or editorial write exists. */
export function createClaudeReviewLifecycle(binding:Pick<AnyD1Database,'prepare'|'batch'>,options:ClaudeLifecycleOptions){
 const a=copy(options?.authority),i=copy(options?.identity),ack=options?.acknowledgmentMs??5000,drainMs=options?.drainMs??55000;
 if(!a||!i||typeof a.workerId!=='string'||!uuid.test(a.workerId)||typeof a.generation!=='string'||!/^[0-9a-f]{32}$/.test(a.generation)||typeof a.sourceHash!=='string'||!/^[0-9a-f]{64}$/.test(a.sourceHash)||typeof i.snapshotId!=='string'||bytes(i.snapshotId)>128||typeof i.catalogHash!=='string'||!/^[0-9a-f]{64}$/.test(i.catalogHash)||options.replayRetention!==undefined&&typeof options.replayRetention!=='boolean'||options.pilotHistoryRetention!==undefined&&typeof options.pilotHistoryRetention!=='boolean'||options.pilotHistoryRetention===true&&options.replayRetention!==true||options.currentAcceptance!==undefined&&typeof options.currentAcceptance!=='boolean'||!Number.isInteger(ack)||ack<1||ack>5000||!Number.isInteger(drainMs)||drainMs<1||drainMs>55000)throw Error('Invalid lifecycle configuration');
 const selectedCandidates=options.currentAcceptance===true?acceptanceCandidates:candidates;
 const selectedClaimSql=claimSql.map((sql,n)=>{let selected=sql.replaceAll(candidates,selectedCandidates);if(options.currentAcceptance===true&&n===2)selected=selected.replace(`WHERE EXISTS(SELECT 1 FROM(${selectedCandidates}))`,`WHERE(SELECT count(*)FROM(${selectedCandidates}))=(SELECT count(*)FROM app_review_claude_acceptance_scopes)AND EXISTS(SELECT 1 FROM(${selectedCandidates}))`);if(options.replayRetention===true&&n===1)selected=selected.replace("AND NOT EXISTS(SELECT 1 FROM "+base+"cases WHERE run_id="+base+"runs.run_id)","AND NOT EXISTS(SELECT 1 FROM app_review_claude_replay_cases p WHERE p.kernel_run_id="+base+"runs.run_id)AND NOT EXISTS(SELECT 1 FROM "+base+"cases WHERE run_id="+base+"runs.run_id)");if(options.pilotHistoryRetention===true&&n===1)selected=selected.replace("AND NOT EXISTS(SELECT 1 FROM "+base+"cases WHERE run_id="+base+"runs.run_id)","AND NOT EXISTS(SELECT 1 FROM app_review_claude_pilot_history h WHERE h.kernel_run_id="+base+"runs.run_id)AND NOT EXISTS(SELECT 1 FROM "+base+"cases WHERE run_id="+base+"runs.run_id)");return selected;});
 const authority={...a,snapshotId:i.snapshotId,catalogHash:i.catalogHash};const enabled=options.enabled===true,tasks=new Set<Promise<unknown>>();let closed=false,inhibited=false;
 const execute=async(kind:string,request:Record<string,unknown>,program:string[])=>{
  if(!enabled||closed||inhibited)return undefined;
  const startedWall=Date.now(),startedMono=performance.now();
  const body=JSON.stringify({...request,...authority});if(bytes(body)>16384)return undefined;
  let actual:Promise<any>;try{actual=Promise.resolve(binding.batch([binding.prepare(`INSERT INTO ${cmd}(id,kind,request_json,started_ms)VALUES(1,?,?,${clock})`).bind(kind,body),...program.map(sql=>binding.prepare(sql)),binding.prepare(`SELECT wire FROM ${cmd}`),binding.prepare(`DELETE FROM ${cmd} WHERE id=1`)]));}catch{inhibited=true;return undefined;}
  tasks.add(actual);void actual.then(()=>tasks.delete(actual),()=>tasks.delete(actual));let timer:ReturnType<typeof setTimeout>|undefined;
  try{const result=await Promise.race([actual,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('ACK deadline')),ack);})]);if(!Array.isArray(result)||result.some(x=>x.success!==true))throw Error();const rows=result[result.length-2]?.results;if(!Array.isArray(rows)||rows.length!==1||typeof rows[0]?.wire!=='string'||bytes(rows[0].wire)>8192)throw Error();const parsed=JSON.parse(rows[0].wire);if(Date.now()<startedWall||Date.now()-startedWall>=ack||performance.now()<startedMono||performance.now()-startedMono>=ack)throw Error('ACK expired');return parsed;}catch{inhibited=true;return undefined;}finally{clearTimeout(timer);}
 };
 const drain=async()=>{const deadline=performance.now()+drainMs;while(tasks.size){let timer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([Promise.allSettled([...tasks]),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('lifecycle_drain_incomplete')),Math.max(1,deadline-performance.now()));})]);}finally{clearTimeout(timer);}if(performance.now()>=deadline&&tasks.size)throw Error('lifecycle_drain_incomplete');}};
 return Object.freeze({
  async peekWork(){if(!enabled||closed||inhibited||options.currentAcceptance===true)return false;const r=await execute('peek',{},[`UPDATE ${cmd} SET wire=CASE WHEN EXISTS(SELECT 1 FROM ${base}state WHERE overflow=1)THEN '{"status":"capacity_hold"}'ELSE json_object('work',json(CASE WHEN EXISTS(SELECT 1 FROM(${candidates}))THEN 'true'ELSE 'false'END))END`]);if(r?.status==='capacity_hold')throw Error('lifecycle_capacity_hold');if(!r||typeof r.work!=='boolean')throw Error('lifecycle_peek_unknown');return r.work;},
  async claim(original:unknown):Promise<ClaudeLifecycleClaim>{
   if(!validOriginal(original)||!enabled||closed||inhibited)return {status:'denied'};
   const unknown=():ClaudeLifecycleClaim=>{inhibited=true;return {status:'unknown'};};
   const r=await execute('claim',original as unknown as Record<string,unknown>,selectedClaimSql);if(!r)return unknown();
   if(r.status==='empty'||r.status==='denied')return {status:r.status};
   const body=copy(r);if(!body||!exact(body,['status','runId','ownerId','leaseUntil','records'])||body.status!=='claimed'||body.runId!==original.runId||body.ownerId!==original.ownerId||body.leaseUntil!==original.deadlineMs||!Array.isArray(body.records)||body.records.length<1||body.records.length>(options.currentAcceptance===true?4:8))return unknown();
   const records:ClaudeLifecycleCase[]=[],seen=new Set<string>();
   for(const value of body.records){const v=copy(value);if(!v||!exact(v,['stream_id','phase','host_revision','reason','phase_advanced'])||typeof v.stream_id!=='string'||!uuid.test(v.stream_id)||!['scheduled','live'].includes(v.phase as string)||typeof v.host_revision!=='string'||!/^[0-9a-f]{32}$/.test(v.host_revision)||typeof v.reason!=='string'||bytes(v.reason)>400||typeof v.phase_advanced!=='boolean'||v.phase==='live'&&v.phase_advanced)return unknown();const key=v.stream_id+':'+v.phase;if(seen.has(key))return unknown();seen.add(key);records.push(Object.freeze(v)as unknown as ClaudeLifecycleCase);}
   return Object.freeze({status:'claimed',runId:original.runId,ownerId:original.ownerId,leaseUntil:original.deadlineMs,records:Object.freeze(records)});
  },
  async evidence(original:unknown,input:unknown):Promise<Record<string,any>>{const v=copy(input);if(!validOriginal(original)||!v||!(exact(v,['streamId'])||exact(v,['streamId','phase'])&&['scheduled','live'].includes(v.phase as string))||typeof v.streamId!=='string'||!uuid.test(v.streamId)||!enabled||closed||inhibited)return {status:'denied'};const r=await execute('evidence',{...original,...v},evidenceSql);return r??{status:'unknown'};},
  async lookupIdentities(original:unknown,input:unknown):Promise<Record<string,any>>{const v=copy(input);if(!validOriginal(original)||!v||typeof v.streamId!=='string'||!uuid.test(v.streamId)||!(exact(v,['streamId','id'])&&typeof v.id==='string'&&uuid.test(v.id)||exact(v,['streamId','name'])&&typeof v.name==='string'&&bytes(v.name)>0&&bytes(v.name)<=100)||!enabled||closed||inhibited)return {status:'denied'};return await execute('identity',{...original,...v},identitySql)??{status:'unknown'};},
  async recordCase(original:unknown,input:unknown):Promise<ClaudeLifecycleRecordReceipt>{
   const v=copy(input);if(!validOriginal(original)||!v||!exact(v,['streamId','phase','hostRevision','outcome','reason','report'])||typeof v.streamId!=='string'||!uuid.test(v.streamId)||!['scheduled','live'].includes(v.phase as string)||typeof v.hostRevision!=='string'||!/^[0-9a-f]{32}$/.test(v.hostRevision)||!['complete','pending','unknown','missed'].includes(v.outcome as string)||typeof v.reason!=='string'||bytes(v.reason)<1||bytes(v.reason)>400||typeof v.report!=='string'||bytes(v.report)>8192||!enabled||closed||inhibited)return {status:'denied'};
   try{const report=JSON.parse(v.report);if(!copy(report))return {status:'denied'};}catch{return {status:'denied'};}
   const unknown=():ClaudeLifecycleRecordReceipt=>{inhibited=true;return {status:'unknown'};};
   const r=copy(await execute('record',{...original,...v},recordSql));if(!r)return unknown();
   if((r.status==='stale'||r.status==='denied')&&exact(r,['status']))return {status:r.status};
   if(!exact(r,['status','outcome','nextEligibleMs','sourceChanged','phaseAdvanced'])||r.status!=='recorded'||!['complete','pending','unknown','missed'].includes(r.outcome as string)||typeof r.sourceChanged!=='boolean'||typeof r.phaseAdvanced!=='boolean'||(r.outcome==='pending'?!(Number.isSafeInteger(r.nextEligibleMs)&&(r.nextEligibleMs as number)>0):r.nextEligibleMs!==null)||r.phaseAdvanced&&v.phase!=='scheduled')return unknown();
   if(r.outcome!==v.outcome&&!(r.outcome==='pending'&&v.outcome==='complete'&&r.sourceChanged||r.outcome==='missed'&&v.outcome!=='unknown'&&r.phaseAdvanced))return unknown();
   if(r.outcome==='missed'&&!r.phaseAdvanced||r.outcome==='complete'&&(r.sourceChanged||r.phaseAdvanced))return unknown();
   return Object.freeze(r)as unknown as ClaudeLifecycleRecordReceipt;
  },
  async finish(original:unknown,input:unknown):Promise<{status:'recorded'|'retained'|'denied'|'unknown'}>{const v=copy(input);if(!validOriginal(original)||!v||!exact(v,['outcome'])||!['known','unknown'].includes(v.outcome as string)||!enabled||closed)return {status:'denied'};if(inhibited||tasks.size)return {status:'unknown'};return await execute('finish',{...original,...v},finishSql)??{status:'unknown'};},
  status:()=>({enabled,closed,inhibited,pending:tasks.size}),drain,async close(){closed=true;await drain();},
 });
}
