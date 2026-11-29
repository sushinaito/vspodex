import {createHash} from 'node:crypto';
import {claudeReviewerAcceptanceSchemaStatements} from './claude-reviewer-acceptance-schema.mjs';
import {claudeReviewerLifecycleSchemaStatements} from './claude-reviewer-lifecycle-schema.mjs';
import {claudeReviewerPilotHistorySchemaStatements} from './claude-reviewer-pilot-history-schema.mjs';
import {claudeReviewerReplaySchemaStatements,buildClaudeReplayPrepareProgram} from './claude-reviewer-replay-schema.mjs';

// A one-time, private retirement of an expired first-request failure. This does
// not settle the provider request, make any original known, or retry a tool.
const R='app_review_claude_retired_current';
const C='app_review_claude_retire_current_command';
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const sha=s=>createHash('sha256').update(s).digest('hex');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex=/^[a-f0-9]{64}$/;
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Reflect.ownKeys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k)&&Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'));
const keys=['intentHash','commit','profileHash','schemaHash','snapshotId','catalogHash','workerId','generation','sourceHash','logicalRunId','kernelRunId','ownerId','intentDeadlineMs'];
const cols=['intent_hash','commit_sha','profile_hash','schema_hash','snapshot_id','catalog_hash','worker_id','generation','source_hash','logical_run_id','kernel_run_id','owner_id','intent_deadline_ms'];
const acceptanceFields=['id',...cols,'started_ms','last_ms','scope_json','state','process_nonce','seal_receipt_hash','run_deadline_ms','query_count','reason'];
const budgetFields=['id','day','last_ms','begins','attempts','request_bytes','day_reserved_micro_usd','day_charged_micro_usd','held_micro_usd','active_run_id','run_rows','attempt_rows'];
const runFields=['run_id','role','trigger','slot_ms','worker_id','generation','source_hash','started_ms','deadline_ms','kernel_run_id','owner_id','state','ended_ms'];
const kernelFields=['run_id','logical_run_id','role','owner_id','worker_id','generation','source_hash','started_ms','lease_until','state','operations'];
const attemptFields=['attempt_id','run_id','kernel_run_id','owner_id','role','worker_id','generation','source_hash','request_hash','request_bytes','image_count','image_bytes','image_hash','max_tokens','model','effort','deadline_ms','day','started_ms','reserved_micro_usd','state','actual_micro_usd','usage_json','settled_ms'];
const caseFields=['stream_id','phase','phase_advanced','host_revision','run_id','state','created_ms','updated_ms','next_ms','reason','report','disposition_audit'];
const scopeFields=['ordinal','stream_id','phase','host_revision'];
// json_set preserves null-valued columns. Each call stays below 32 arguments.
const object=(alias,fields)=>{
 let sql="json('{}')";
 for(let n=0;n<fields.length;n+=12)sql=`json_set(${sql},${fields.slice(n,n+12).flatMap(k=>["'$."+k+"'",`${alias}.${k}`]).join(',')})`;
 return sql;
};
const req=k=>`json_extract(NEW.request_json,'$.${k}')`;
const prior=k=>req('previousContext.'+k);
const archived=k=>`json_extract(r.archive_json,'$.${k}')`;
const admitted=`EXISTS(SELECT 1 FROM ${C} WHERE id=1 AND admitted=1)`;
const single=(table,alias,fields,where)=>`(SELECT ${object(alias,fields)} FROM ${table} ${alias} WHERE ${where})`;
const array=(table,alias,fields,where,order)=>`(SELECT json_group_array(json(row_json)) FROM(SELECT ${object(alias,fields)} row_json FROM ${table} ${alias} WHERE ${where} ORDER BY ${order}))`;
const archive=`json_object('budget',json(${single('app_review_claude_state','b',budgetFields,'b.id=1')}),'run',json(${single('app_review_claude_runs','g',runFields,`g.run_id=${prior('logicalRunId')}`)}),'attempt',json(${single('app_review_claude_attempts','a',attemptFields,`a.run_id=${prior('logicalRunId')}`)}),'kernel',json(${single('app_review_claude_lifecycle_runs','k',kernelFields,`k.run_id=${prior('kernelRunId')}`)}),'cases',json(${array('app_review_claude_lifecycle_cases','c',caseFields,`c.run_id=${prior('kernelRunId')}`,'c.stream_id,c.phase')}),'acceptance',json(${single('app_review_claude_acceptance_state','s',acceptanceFields,'s.id=1')}),'scopes',json(${array('app_review_claude_acceptance_scopes','q',scopeFields,'1','q.ordinal')}))`;
const sameAuthority=(a,b)=>['worker_id','generation','source_hash'].map(k=>`${a}.${k} IS ${b}.${k}`).join(' AND ');
const originalRaw=`EXISTS(SELECT 1 FROM app_review_claude_acceptance_state s
 JOIN app_review_claude_runs g ON g.run_id=s.logical_run_id
 JOIN app_review_claude_lifecycle_runs k ON k.run_id=s.kernel_run_id
 JOIN app_review_claude_attempts a ON a.run_id=g.run_id
 JOIN app_review_claude_state b ON b.id=1 AND b.active_run_id=g.run_id
 JOIN app_review_worker_control w ON w.role='batch' AND w.enabled=0
 JOIN _d1_import_state i ON i.id=1 AND i.snapshot_id=s.snapshot_id AND i.catalog_hash=s.catalog_hash
 WHERE s.id=1 AND ${cols.map((col,n)=>`s.${col} IS ${prior(keys[n])}`).join(' AND ')}
 AND s.state='unknown' AND s.reason='original_outcome_unknown' AND s.query_count=2
 AND s.process_nonce=${req('previousProcessNonce')} AND s.seal_receipt_hash=${req('previousSealReceiptHash')}
 AND ${sameAuthority('s','g')} AND ${sameAuthority('s','k')} AND ${sameAuthority('s','a')} AND ${sameAuthority('s','w')}
 AND s.run_deadline_ms<${clock} AND s.last_ms<=${clock} AND b.last_ms<=${clock}
 AND g.state='unknown' AND g.role='batch' AND g.trigger='immediate' AND g.slot_ms IS NULL
 AND g.ended_ms IS NOT NULL AND g.ended_ms<=g.deadline_ms AND g.deadline_ms=s.run_deadline_ms
 AND g.kernel_run_id=s.kernel_run_id AND g.owner_id=s.owner_id
 AND k.state='running' AND k.role='batch' AND k.operations=0
 AND k.logical_run_id=g.run_id AND k.owner_id=s.owner_id AND k.lease_until=g.deadline_ms
 AND a.kernel_run_id=k.run_id AND a.owner_id=s.owner_id AND a.role='batch' AND a.deadline_ms=g.deadline_ms
 AND a.state='reserved' AND a.actual_micro_usd IS NULL AND a.usage_json IS NULL AND a.settled_ms IS NULL
 AND a.reserved_micro_usd=4040960 AND a.image_count=0 AND a.image_bytes=0
 AND b.held_micro_usd>=a.reserved_micro_usd AND b.day_reserved_micro_usd>=a.reserved_micro_usd AND b.day=a.day
 AND(SELECT count(*) FROM app_review_claude_attempts WHERE run_id=g.run_id)=1
 AND(SELECT count(*) FROM app_review_claude_acceptance_scopes) BETWEEN 1 AND 4
 AND(SELECT count(*) FROM app_review_claude_lifecycle_cases WHERE run_id=k.run_id)=(SELECT count(*) FROM app_review_claude_acceptance_scopes)
 AND NOT EXISTS(SELECT 1 FROM app_review_claude_lifecycle_cases c LEFT JOIN app_review_claude_acceptance_scopes q ON q.stream_id=c.stream_id AND q.phase=c.phase WHERE c.run_id=k.run_id AND(q.ordinal IS NULL OR c.state<>'active' OR c.host_revision IS NOT q.host_revision OR c.report IS NOT NULL OR c.disposition_audit IS NOT NULL))
 AND NOT EXISTS(SELECT 1 FROM app_review_claude_runs WHERE state<>'known' AND run_id<>g.run_id)
 AND NOT EXISTS(SELECT 1 FROM app_review_claude_attempts WHERE state<>'settled' AND attempt_id<>a.attempt_id)
 AND NOT EXISTS(SELECT 1 FROM app_review_claude_lifecycle_runs WHERE state<>'known' AND run_id<>k.run_id)
 AND NOT EXISTS(SELECT 1 FROM app_review_claude_lifecycle_cases WHERE state IN('active','unknown') AND run_id IS NOT k.run_id))`;
// Balance fixed conjunctions to stay below native D1 expression depth100.
const conjunction=clauses=>clauses.length===1?'('+clauses[0]+')':'('+conjunction(clauses.slice(0,Math.floor(clauses.length/2)))+' AND '+conjunction(clauses.slice(Math.floor(clauses.length/2)))+')';
const whereAt=originalRaw.indexOf(' WHERE s.id=1 AND ');
const original=originalRaw.slice(0,whereAt)+' WHERE '+conjunction(originalRaw.slice(whereAt+7,-1).split('\n AND '))+')';
const emptyCommands=['app_review_claude_acceptance_command','app_review_claude_lifecycle_command','app_review_claude_replay_command','app_review_claude_pilot_replace_command','app_correction_tool'].map(t=>`NOT EXISTS(SELECT 1 FROM ${t})`).join(' AND ');
const fresh=`${req('newAuthority.workerId')} IS NOT ${prior('workerId')} AND ${req('newAuthority.generation')} IS NOT ${prior('generation')}`;
const allowed=`NOT EXISTS(SELECT 1 FROM ${R}) AND ${original} AND ${emptyCommands} AND NOT EXISTS(SELECT 1 FROM app_review_claude_replay_state) AND ${fresh}`;
const acceptedArchive=`EXISTS(SELECT 1 FROM ${R} r JOIN ${C} c ON c.id=1 AND c.admitted=1 AND c.request_json=r.request_json WHERE r.id=1 AND r.created_ms=c.started_ms)`;
const archivedRow=(key,fields)=>`EXISTS(SELECT 1 FROM ${R} r JOIN ${C} c ON c.id=1 AND c.admitted=1 AND c.request_json=r.request_json WHERE r.id=1 AND r.created_ms=c.started_ms AND ${archived(key)}=${object('OLD',fields)})`;
const archivedArrayRow=(key,fields)=>`EXISTS(SELECT 1 FROM ${R} r JOIN ${C} c ON c.id=1 AND c.admitted=1 AND c.request_json=r.request_json JOIN json_each(r.archive_json,'$.${key}') j WHERE r.id=1 AND r.created_ms=c.started_ms AND j.value=${object('OLD',fields)})`;

const base=[...claudeReviewerAcceptanceSchemaStatements,...claudeReviewerLifecycleSchemaStatements,...claudeReviewerReplaySchemaStatements,...claudeReviewerPilotHistorySchemaStatements];
const replaceTrigger=(id,sql)=>{const old=base.findLast(row=>row.id===id);if(!old)throw Error('Missing predecessor '+id);const name=/^CREATE TRIGGER ([a-z0-9_]+)/.exec(old.sql)?.[1];if(!name)throw Error('Invalid predecessor');return[{id:id+'-retirement-drop',sql:'DROP TRIGGER '+name},{id,sql}];};
const originalsFrozen=[['runs','run.run_id','run_id'],['attempts','attempt.attempt_id','attempt_id'],['lifecycle_runs','kernel.run_id','run_id']].map(([table,path,key])=>({id:'claude-retired-freeze-'+table,sql:`CREATE TRIGGER app_review_claude_retired_freeze_${table} BEFORE UPDATE ON app_review_claude_${table} WHEN EXISTS(SELECT 1 FROM ${R} r WHERE ${archived(path)}=OLD.${key}) BEGIN SELECT RAISE(ABORT,'claude_retired_original_immutable');END`}));
const heldClauses=[['runs','known','run.run_id','run_id'],['attempts','settled','attempt.attempt_id','attempt_id'],['lifecycle_runs','known','kernel.run_id','run_id']];
function exemptExactRetiredOriginal(sql){
 for(const [suffix,state,path,id]of heldClauses){
  const table='app_review_claude_'+suffix,needle=`${table} WHERE state<>'${state}'`;
  sql=sql.replaceAll(needle,`${needle} AND NOT EXISTS(SELECT 1 FROM ${R} r WHERE ${archived(path)}=${table}.${id})`);
 }
 return sql;
}
const admissionOverrides=['claude-acceptance-state-insert','claude-replay-state-insert','claude-pilot-replace-apply','claude-pilot-replace-final'].flatMap(id=>{
 const old=base.findLast(row=>row.id===id),sql=exemptExactRetiredOriginal(old.sql);
 if(sql===old.sql)throw Error('Missing fixed retired-original predicate '+id);
 return replaceTrigger(id,sql);
});

const validHash=(key,size=64)=>`json_type(NEW.request_json,'$.${key}')='text' AND length(${req(key)})=${size} AND ${req(key)} NOT GLOB '*[^a-f0-9]*'`;
const validUuid=key=>`json_type(NEW.request_json,'$.${key}')='text' AND length(${req(key)})=36 AND ${[9,14,19,24].map(n=>`substr(${req(key)},${n},1)='-'`).join(' AND ')} AND length(replace(${req(key)},'-',''))=32 AND replace(${req(key)},'-','') NOT GLOB '*[^a-f0-9]*'`;
const objectShape=(path,allowed)=>`json_type(NEW.request_json,'$.${path}')='object' AND(SELECT count(*) FROM json_each(NEW.request_json,'$.${path}'))=${allowed.length} AND NOT EXISTS(SELECT 1 FROM json_each(NEW.request_json,'$.${path}') WHERE key NOT IN(${allowed.map(k=>"'"+k+"'").join(',')}))`;
const nativeShape=conjunction([objectShape('previousContext',keys),objectShape('newAuthority',['workerId','generation','sourceHash']),validUuid('previousProcessNonce'),validUuid('newAuthority.workerId'),validHash('newAuthority.generation',32),...['previousSealReceiptHash','closureReceiptHash','retirementHash','newAuthority.sourceHash'].map(k=>validHash(k))]);

export const claudeReviewerRetireCurrentSchemaStatements=[
 {id:'claude-retired-current',sql:`CREATE TABLE ${R}(id INTEGER PRIMARY KEY CHECK(id=1),retirement_hash TEXT NOT NULL CHECK(length(retirement_hash)=64),request_json TEXT NOT NULL CHECK(json_valid(request_json) AND length(CAST(request_json AS BLOB))<=8192),archive_json TEXT NOT NULL CHECK(json_valid(archive_json) AND length(CAST(archive_json AS BLOB))<=98304),created_ms INTEGER NOT NULL) STRICT`},
 {id:'claude-retire-current-command',sql:`CREATE TABLE ${C}(id INTEGER PRIMARY KEY CHECK(id=1),request_json TEXT NOT NULL CHECK(json_valid(request_json) AND length(CAST(request_json AS BLOB))<=8192),started_ms INTEGER NOT NULL,admitted INTEGER NOT NULL DEFAULT 0 CHECK(admitted IN(0,1)),wire TEXT) STRICT`},
 {id:'claude-retire-command-insert',sql:`CREATE TRIGGER ${C}_insert BEFORE INSERT ON ${C} BEGIN SELECT CASE WHEN NEW.started_ms<>${clock} OR NEW.admitted<>0 OR NEW.wire IS NOT NULL OR(SELECT count(*) FROM json_each(NEW.request_json))<>6 OR EXISTS(SELECT 1 FROM json_each(NEW.request_json) WHERE key NOT IN('previousContext','previousProcessNonce','previousSealReceiptHash','closureReceiptHash','newAuthority','retirementHash')) OR NOT(${nativeShape}) THEN RAISE(ABORT,'claude_retire_command_denied') END;END`},
 {id:'claude-retired-current-insert',sql:`CREATE TRIGGER ${R}_insert BEFORE INSERT ON ${R} BEGIN SELECT CASE WHEN NEW.id<>1 OR NEW.created_ms<>${clock} OR NOT EXISTS(SELECT 1 FROM ${C} c WHERE c.id=1 AND c.admitted=1 AND c.request_json=NEW.request_json AND json_extract(c.request_json,'$.retirementHash')=NEW.retirement_hash) OR NEW.archive_json IS NOT ${archive} THEN RAISE(ABORT,'claude_retired_archive_denied') END;END`},
 ...['UPDATE','DELETE'].map(event=>({id:'claude-retired-current-'+event.toLowerCase(),sql:`CREATE TRIGGER ${R}_${event.toLowerCase()} BEFORE ${event} ON ${R} BEGIN SELECT RAISE(ABORT,'claude_retired_archive_immutable');END`})),
 ...replaceTrigger('claude-acceptance-state-retain',`CREATE TRIGGER app_review_claude_acceptance_state_retain BEFORE DELETE ON app_review_claude_acceptance_state BEGIN SELECT CASE WHEN NOT(${archivedRow('acceptance',acceptanceFields)}) AND (${base.findLast(row=>row.id==='claude-acceptance-state-retain').sql.match(/SELECT CASE WHEN (.*)THEN RAISE/s)[1]}) THEN RAISE(ABORT,'claude_acceptance_retained')END;END`),
 ...replaceTrigger('claude-acceptance-scope-retain',`CREATE TRIGGER app_review_claude_acceptance_scope_retain BEFORE DELETE ON app_review_claude_acceptance_scopes BEGIN SELECT CASE WHEN NOT(${archivedArrayRow('scopes',scopeFields)}) AND (${base.findLast(row=>row.id==='claude-acceptance-scope-retain').sql.match(/SELECT CASE WHEN (.*)THEN RAISE/s)[1]}) THEN RAISE(ABORT,'claude_acceptance_scope_retained')END;END`),
 ...replaceTrigger('claude-lifecycle-case-retain',`CREATE TRIGGER app_review_claude_lifecycle_case_retain BEFORE DELETE ON app_review_claude_lifecycle_cases BEGIN SELECT CASE WHEN NOT(${archivedArrayRow('cases',caseFields)}) AND (${base.findLast(row=>row.id==='claude-lifecycle-case-retain').sql.match(/SELECT CASE WHEN (.*)THEN RAISE/s)[1]}) THEN RAISE(ABORT,'claude_lifecycle_case_retained')END;END`),
 ...originalsFrozen,
 ...admissionOverrides,
 ...['acceptance','replay'].map(kind=>({id:'claude-retired-nonce-'+kind,sql:`CREATE TRIGGER app_review_claude_retired_nonce_${kind} BEFORE UPDATE OF process_nonce ON app_review_claude_${kind}_state WHEN NEW.process_nonce IS NOT NULL AND EXISTS(SELECT 1 FROM ${R} r WHERE ${archived('acceptance.process_nonce')}=NEW.process_nonce) BEGIN SELECT RAISE(ABORT,'claude_pilot_nonce_reused');END`})),
 {id:'claude-retired-control-fence',sql:`CREATE TRIGGER app_review_claude_retired_control_fence BEFORE UPDATE ON app_review_worker_control WHEN NEW.enabled=1 OR NEW.worker_id IS NOT OLD.worker_id OR NEW.generation IS NOT OLD.generation BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM ${R} r WHERE NEW.worker_id=${archived('run.worker_id')} OR NEW.generation=${archived('run.generation')}) THEN RAISE(ABORT,'claude_retired_generation')END;END`},
 {id:'claude-retire-command-apply',sql:`CREATE TRIGGER ${C}_apply AFTER INSERT ON ${C} BEGIN
 UPDATE ${C} SET admitted=1 WHERE id=1 AND ${allowed};
 INSERT INTO ${R}(id,retirement_hash,request_json,archive_json,created_ms) SELECT 1,${req('retirementHash')},NEW.request_json,${archive},${clock} WHERE ${admitted};
 DELETE FROM app_review_claude_lifecycle_cases WHERE run_id=${prior('kernelRunId')} AND ${admitted};
 DELETE FROM app_review_claude_acceptance_scopes WHERE ${admitted};
 DELETE FROM app_review_claude_acceptance_state WHERE id=1 AND ${admitted};
 UPDATE app_review_claude_state SET active_run_id=NULL,last_ms=${clock} WHERE id=1 AND active_run_id=${prior('logicalRunId')} AND ${admitted};
 UPDATE app_review_worker_control SET worker_id=${req('newAuthority.workerId')},generation=${req('newAuthority.generation')},source_hash=${req('newAuthority.sourceHash')} WHERE role='batch' AND enabled=0 AND ${admitted};
 UPDATE ${C} SET wire=CASE WHEN admitted=0 THEN '{"status":"denied"}' ELSE json_object('status','retired','retirementHash',${req('retirementHash')},'heldMicroUsd',(SELECT held_micro_usd FROM app_review_claude_state WHERE id=1)) END WHERE id=1;END`},
 {id:'claude-retire-command-final',sql:`CREATE TRIGGER ${C}_final BEFORE DELETE ON ${C} BEGIN SELECT CASE WHEN OLD.wire IS NULL OR ${clock}<OLD.started_ms OR ${clock}>=OLD.started_ms+5000 OR OLD.admitted=1 AND(NOT ${acceptedArchive} OR NOT EXISTS(SELECT 1 FROM app_review_claude_state b JOIN ${R} r ON r.id=1 WHERE b.id=1 AND b.active_run_id IS NULL AND ${budgetFields.filter(k=>!['active_run_id','last_ms'].includes(k)).map(k=>`b.${k} IS ${archived('budget.'+k)}`).join(' AND ')}) OR EXISTS(SELECT 1 FROM app_review_claude_acceptance_state) OR EXISTS(SELECT 1 FROM app_review_claude_acceptance_scopes)) THEN RAISE(ABORT,'claude_retire_final_denied')END;END`},
];

export function buildClaudeRetireCurrentProgram(input){
 if(!exact(input,['previousContext','previousProcessNonce','previousSealReceiptHash','closureReceiptHash','newAuthority'])||!exact(input.previousContext,keys)||!exact(input.newAuthority,['workerId','generation','sourceHash']))throw Error('Invalid retirement input');
 const c=input.previousContext,a=input.newAuthority;
 if(typeof input.previousProcessNonce!=='string'||!uuid.test(input.previousProcessNonce)||![input.previousSealReceiptHash,input.closureReceiptHash,c.intentHash,c.profileHash,c.schemaHash,c.catalogHash,c.sourceHash,a.sourceHash].every(x=>typeof x==='string'&&hex.test(x))||![c.workerId,c.logicalRunId,c.kernelRunId,c.ownerId,a.workerId].every(x=>typeof x==='string'&&uuid.test(x))||![c.generation,a.generation].every(x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x))||typeof c.commit!=='string'||!/^[a-f0-9]{40}$/.test(c.commit)||typeof c.snapshotId!=='string'||Buffer.byteLength(c.snapshotId)<1||Buffer.byteLength(c.snapshotId)>128||!Number.isSafeInteger(c.intentDeadlineMs)||c.intentDeadlineMs<1)throw Error('Invalid retirement context');
 const captured=JSON.parse(JSON.stringify(input)),retirementHash=sha(JSON.stringify(captured)),body=JSON.stringify({...captured,retirementHash});
 if(Buffer.byteLength(body)>8192)throw Error('Retirement input oversized');
 return Object.freeze([{sql:`INSERT INTO ${C}(id,request_json,started_ms) VALUES(1,?,${clock})`,params:[body]},{sql:`SELECT wire FROM ${C} WHERE id=1`,params:[]},{sql:`DELETE FROM ${C} WHERE id=1`,params:[]}].map(x=>Object.freeze({...x,params:Object.freeze(x.params)})));
}

/** Explicit private path for a later replay under the upgraded schema. */
export function buildClaudeReplayPrepareAfterRetirementProgram(input){
 return Object.freeze(buildClaudeReplayPrepareProgram(input).map(row=>Object.freeze({...row,sql:exemptExactRetiredOriginal(row.sql)})));
}

/** Immediate original-scope readback only; this receipt is not fresh authority. */
export function buildClaudeRetireCurrentReadbackProgram(input){
 const program=buildClaudeRetireCurrentProgram(input),body=program[0].params[0],request=JSON.parse(body),a=input.newAuthority,c=input.previousContext;
 return Object.freeze([{sql:`SELECT json_object('status','retired','retirementHash',r.retirement_hash,'heldMicroUsd',b.held_micro_usd) wire FROM ${R} r JOIN app_review_claude_state b ON b.id=1 JOIN app_review_worker_control w ON w.role='batch' WHERE r.id=1 AND r.retirement_hash=? AND r.request_json=? AND b.active_run_id IS NULL AND b.held_micro_usd=json_extract(r.archive_json,'$.budget.held_micro_usd') AND w.enabled=0 AND w.worker_id=? AND w.generation=? AND w.source_hash=? AND EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND NOT EXISTS(SELECT 1 FROM ${C}) AND NOT EXISTS(SELECT 1 FROM app_review_claude_acceptance_state) AND NOT EXISTS(SELECT 1 FROM app_review_claude_acceptance_scopes) AND NOT EXISTS(SELECT 1 FROM app_review_claude_lifecycle_cases WHERE run_id=?)`,params:Object.freeze([request.retirementHash,body,a.workerId,a.generation,a.sourceHash,c.snapshotId,c.catalogHash,c.kernelRunId])}].map(Object.freeze));
}
