import {createHash} from 'node:crypto';
import {buildClaudeReviewerRetirementUpgrade} from './claude-reviewer-retirement-upgrade.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';

const previousHash='60b11e718ed42dde9db441088fb201b32b62e2b20ceff901e10f8b95a3e5cea2';
const trigger='app_review_claude_pilot_replace_apply';
const sha=s=>createHash('sha256').update(s).digest('hex');
const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const wireBytes=rows=>Buffer.byteLength(JSON.stringify({mode:'batch',statements:rows.map(({sql,params=[]})=>({sql,params}))}));
const req=k=>`json_extract(NEW.request_json,'$.${k}')`;
const keys=['cohortHash','manifestHash','commit','profileHash','schemaHash','snapshotId','catalogHash','workerId','generation','sourceHash','deadlineMs'];
const columns=['cohort_hash','manifest_hash','commit_sha','profile_hash','schema_hash','snapshot_id','catalog_hash','worker_id','generation','source_hash','deadline_ms'];
// Keep the immutable predecessor intact. Its second json_patch chunk omits
// explicit nulls; this forward revision restores them in both copy and guard.
function preserveReplayHeaderNulls(sql,alias){
 const fields=['id',...columns,'started_ms','last_ms','mapping_json','state','process_nonce','seal_receipt_hash','next_ordinal','active_ordinal','query_count','reason','qualification_hash','normal_profile_hash','normal_source_hash'];
 const object=part=>`json_object(${part.flatMap(k=>[`'${k}'`,`${alias}.${k}`]).join(',')})`;
 const before=`json_patch(${object(fields.slice(0,14))},${object(fields.slice(14))})`;
 if(sql.indexOf(before)<0||sql.indexOf(before)!==sql.lastIndexOf(before))throw Error('Missing exact replay header serializer');
 const nullable=['active_ordinal','qualification_hash','normal_profile_hash','normal_source_hash'];
 return sql.replace(before,`json_set(${before},${nullable.flatMap(k=>[`'$.${k}'`,`${alias}.${k}`]).join(',')})`);
}
const same=columns.map((k,n)=>`s.${k} IS ${req('previousContext.'+keys[n])}`).join(' AND ');
// This branch has no native run to finish. It archives the stopped header and
// all forty source records; it never changes their outcome to known/completed.
const stopped=`EXISTS(SELECT 1 FROM app_review_claude_replay_state s WHERE s.id=1 AND s.state='stopped' AND s.reason='budget_admission' AND s.next_ordinal=0 AND s.active_ordinal IS NULL AND s.query_count=42 AND s.qualification_hash IS NULL AND s.normal_profile_hash IS NULL AND s.normal_source_hash IS NULL AND ${same} AND s.process_nonce=${req('previousProcessNonce')} AND s.seal_receipt_hash=${req('previousSealReceiptHash')} AND ${req('context.workerId')} IS NOT s.worker_id AND ${req('context.generation')} IS NOT s.generation AND EXISTS(SELECT 1 FROM _d1_import_state i WHERE i.id=1 AND i.snapshot_id=s.snapshot_id AND i.catalog_hash=s.catalog_hash) AND EXISTS(SELECT 1 FROM app_review_worker_control w WHERE w.role='batch' AND w.enabled=0 AND w.worker_id=s.worker_id AND w.generation=s.generation AND w.source_hash=s.source_hash) AND(SELECT count(*) FROM app_review_claude_replay_cases)=40 AND NOT EXISTS(SELECT 1 FROM app_review_claude_replay_cases c WHERE c.state<>'pending' OR c.source_read<>1 OR c.run_deadline_ms IS NOT NULL OR c.record_json IS NOT NULL OR c.record_hash IS NOT NULL OR c.unsafe<>0 OR EXISTS(SELECT 1 FROM app_review_claude_runs g WHERE g.run_id=c.logical_run_id) OR EXISTS(SELECT 1 FROM app_review_claude_lifecycle_runs k WHERE k.run_id=c.kernel_run_id OR k.logical_run_id=c.logical_run_id OR k.owner_id=c.owner_id) OR EXISTS(SELECT 1 FROM app_review_claude_attempts a WHERE a.attempt_id=c.attempt_id OR a.run_id=c.logical_run_id OR a.kernel_run_id=c.kernel_run_id OR a.owner_id=c.owner_id)) AND NOT EXISTS(SELECT 1 FROM json_each(NEW.request_json,'$.mapping') j,app_review_claude_replay_cases c WHERE ${['logicalRunId','kernelRunId','ownerId','attemptId'].map(k=>`json_extract(j.value,'$.${k}') IN(c.logical_run_id,c.kernel_run_id,c.owner_id,c.attempt_id)`).join(' OR ')}))`;

function changedTrigger(previous){
 const old=previous.source.find(row=>row.id==='claude-pilot-replace-apply');
 if(!old||sha(old.sql)!=='72f2861203edb752cb100d0d18740e5381e614c9eb4ecf4e8aa0dcd452acffe6')throw Error('Unreviewed stopped replay predecessor');
 const marker="WHEN 'replay'THEN ",start=old.sql.indexOf(marker)+marker.length;
 if(start<marker.length||old.sql.indexOf(marker+'EXISTS(',start)!==-1||!old.sql.startsWith('EXISTS(',start))throw Error('Replay replacement branch missing');
 let depth=0,quoted=false,end=start;
 for(;end<old.sql.length;end++){
  const c=old.sql[end];if(c==="'"){if(quoted&&old.sql[end+1]==="'"){end++;continue;}quoted=!quoted;}
  if(!quoted){if(c==='(')depth++;if(c===')'&&--depth===0){end++;break;}}
 }
 if(depth!==0||quoted||!old.sql.startsWith('AND ',end))throw Error('Replay replacement boundary');
 return {...old,sql:preserveReplayHeaderNulls(old.sql.slice(0,start)+'('+old.sql.slice(start,end)+' OR '+stopped+')'+old.sql.slice(end),'s')};
}
const inertPrevious=buildClaudeReviewerRetirementUpgrade({snapshotId:'schema-source-only',catalogHash:'0'.repeat(64)});
function changedRetains(previous){
 const command="EXISTS(SELECT 1 FROM app_review_claude_pilot_replace_command r JOIN app_review_claude_pilot_history h ON h.retirement_hash=json_extract(r.request_json,'$.retirementHash') AND h.kind='replay-header' AND h.row_key='header' WHERE r.id=1 AND r.admitted=1 AND r.kind='replay' AND json_extract(h.body_json,'$.state.state')='stopped' AND json_extract(h.body_json,'$.state.reason')='budget_admission' AND json_extract(h.body_json,'$.state.next_ordinal')=0 AND json_extract(h.body_json,'$.state.active_ordinal') IS NULL AND json_extract(h.body_json,'$.state.query_count')=42)";
 return ['state','case'].map(kind=>{
  const old=previous.source.find(r=>r.id==='claude-replay-'+kind+'-retain');
  const before=kind==='state'?"OLD.state<>'complete'OR NOT ":"OLD.state<>'known'OR NOT ",allowed=kind==='state'?"OLD.state='complete'OR(OLD.state='stopped'AND OLD.next_ordinal=0 AND OLD.active_ordinal IS NULL AND OLD.reason='budget_admission'AND OLD.query_count=42 AND "+command+')':"OLD.state='known'OR(OLD.state='pending'AND OLD.source_read=1 AND OLD.run_deadline_ms IS NULL AND OLD.record_json IS NULL AND OLD.record_hash IS NULL AND OLD.unsafe=0 AND "+command+')';
  if(!old?.sql.includes(before)||old.sql.indexOf(before)!==old.sql.lastIndexOf(before))throw Error('Missing exact replay retain guard');
  const sql=old.sql.replace(before,'NOT('+allowed+')OR NOT ');
  return {...old,sql:kind==='state'?preserveReplayHeaderNulls(sql,'OLD'):sql};
 });
}
export const claudeReviewerStoppedReplaySchemaStatements=freeze([changedTrigger(inertPrevious),...changedRetains(inertPrevious)].flatMap(row=>[
 {id:row.id+'-drop',sql:'DROP TRIGGER '+/^CREATE TRIGGER ([a-z_]+)/.exec(row.sql)[1]},row,
]));

/** Forward-only, three-trigger OFF revision. Preflight/readback cover all107
 * objects. The atomic frame rechecks the exact changed predecessor and OFF.
 * Any unknown mutation retains its original owner and must not be reapplied. */
export function buildClaudeReviewerStoppedReplayUpgrade(identity){
 const previous=buildClaudeReviewerRetirementUpgrade(identity);
 if(previous.schemaHash!==previousHash||previous.definitions.length!==107)throw Error('Unreviewed stopped replay schema');
 const changes=[changedTrigger(previous),...changedRetains(previous)],source=previous.source.map(r=>changes.find(c=>c.id===r.id)??r);
 const definitions=previous.definitions.map(d=>{const changed=changes.find(c=>c.sql.startsWith('CREATE TRIGGER '+d.name+' '));return changed?{...d,sql:changed.sql.trim(),restSql:d1TriggerCaseCompatibility(changed.sql).sql}:d;});
 const schemaHash=sha(JSON.stringify({source,restTriggers:source.filter(r=>/^CREATE TRIGGER /.test(r.sql)).map(r=>d1TriggerCaseCompatibility(r.sql).sql)}));
 const names=JSON.stringify(definitions.map(d=>d.name)),tables=JSON.stringify(definitions.filter(d=>d.type==='table').map(d=>d.name));
 const guard=(rows,id)=>({id,sql:`WITH expected AS(SELECT json_extract(value,'$.name') name,json_extract(value,'$.type') type,json_extract(value,'$.table') tbl_name,json_extract(value,'$.sql') canonical,json_extract(value,'$.restSql') rest FROM json_each(?)) SELECT CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND NOT EXISTS(SELECT 1 FROM expected e LEFT JOIN sqlite_schema s ON s.name=e.name WHERE s.name IS NULL OR s.type IS NOT e.type OR s.tbl_name IS NOT e.tbl_name OR(s.sql IS NOT e.canonical AND s.sql IS NOT e.rest)) AND NOT EXISTS(SELECT 1 FROM sqlite_schema s WHERE(s.name='app_review_worker_control' OR substr(s.name,1,18)='app_review_claude_' OR s.tbl_name IN(SELECT value FROM json_each(?)) AND s.sql IS NOT NULL) AND s.name NOT IN(SELECT value FROM json_each(?))) THEN 1 ELSE json('claude_stopped_replay_definition_mismatch') END accepted`,params:[JSON.stringify(rows),identity.snapshotId,identity.catalogHash,tables,names]});
 const idle=['app_correction_tool','app_review_claude_lifecycle_command','app_review_claude_acceptance_command','app_review_claude_replay_command','app_review_claude_pilot_replace_command','app_review_claude_retire_current_command'].map(t=>`NOT EXISTS(SELECT 1 FROM ${t})`).join(' AND ');
 const control={id:'claude-stopped-replay-off',sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM app_review_worker_control WHERE role='batch' AND enabled=0) AND EXISTS(SELECT 1 FROM app_review_claude_state WHERE id=1 AND active_run_id IS NULL) AND ${idle} THEN 1 ELSE json('claude_stopped_replay_upgrade_requires_off') END accepted`,params:[]};
 // The shipped predecessor uses the exact REST-compatible form. Requiring
 // that form atomically avoids duplicating its canonical text in the128KiB frame.
 const install=[guard(previous.definitions.filter(d=>changes.some(c=>c.sql.startsWith('CREATE TRIGGER '+d.name+' '))).map(({sql,...d})=>d),'claude-stopped-replay-predecessor'),control,...claudeReviewerStoppedReplaySchemaStatements.map(r=>({...r,sql:r.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(r.sql).sql:r.sql,params:[]}))];
 const readinessFrames=[];let chunk=[];
 for(const d of definitions){if(chunk.length&&wireBytes([guard([...chunk,d],'definition')])>120000){readinessFrames.push([guard(chunk,'claude-stopped-replay-definitions-'+readinessFrames.length)]);chunk=[];}chunk.push(d);}
 if(chunk.length)readinessFrames.push([guard(chunk,'claude-stopped-replay-definitions-'+readinessFrames.length)]);
 const summary={id:'claude-stopped-replay-summary',sql:`SELECT json_object('status','installed_OFF','schemaHash',?,'objectCount',?,'heldMicroUsd',held_micro_usd,'activeRunId',active_run_id) wire FROM app_review_claude_state WHERE id=1 AND active_run_id IS NULL AND EXISTS(SELECT 1 FROM app_review_worker_control WHERE role='batch' AND enabled=0) AND ${idle}`,params:[schemaHash,definitions.length]};
 readinessFrames.push([summary]);
 const preflightFrames=previous.readinessFrames.slice(0,-1);
 if(install.length!==8||[install,...preflightFrames,...readinessFrames].some(rows=>wireBytes(rows)>131072||rows.length>100))throw Error('Stopped replay frame bound');
 return freeze({previousHash,schemaHash,source,definitions,preflightFrames,install,readinessFrames});
}
