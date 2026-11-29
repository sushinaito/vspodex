import {createHash} from 'node:crypto';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
import {claudeReviewerLifecycleSchemaStatements} from './claude-reviewer-lifecycle-schema.mjs';
import {buildClaudeReviewerBudgetSchema} from './claude-reviewer-budget-schema.mjs';
import {claudeReviewerHealthSchemaStatements} from './claude-reviewer-health-schema.mjs';
import {correctionToolSchemaStatements,claudeCorrectionAuthoritySchemaStatements,claudeCorrectionInitialStaleGuard} from './correction-tools-schema.mjs';
import {claudeReviewerReplaySchemaStatements,deriveClaudeReplayRetainedBudgetSchema} from './claude-reviewer-replay-schema.mjs';
import {claudeReviewerAcceptanceSchemaStatements} from './claude-reviewer-acceptance-schema.mjs';
import {claudeReviewerPilotHistorySchemaStatements,deriveClaudePilotHistoryRetainedBudgetSchema} from './claude-reviewer-pilot-history-schema.mjs';

const correction=correctionToolSchemaStatements.find(row=>row.id==='correction-tool-apply');
if(!correction)throw Error('Fixed correction trigger missing');
const legacyGuard=" WHEN lower(json_extract(request,'$.value.external_streamer_id')) IS NOT NULL AND json_extract(request,'$.value.review_status')<>'approved' THEN 'external_removal_requires_operator'";
const correctionBaseline=correction.sql.replace(`WHEN ${claudeCorrectionInitialStaleGuard} THEN 'stale' `,'').replace(correction.sql.split('\n').find(line=>line.endsWith("THEN 'external_removal_requires_operator'")),legacyGuard);
if(createHash('sha256').update(correctionBaseline).digest('hex')!=='cebd199ab109e86e1949d91f15323caddc741f78615d8e54fdd0877cc954f7e4')throw Error('Unreviewed correction baseline');
const acceptanceFinalBaseline={id:'claude-acceptance-command-final',sql:"CREATE TRIGGER app_review_claude_acceptance_command_final BEFORE DELETE ON app_review_claude_acceptance_command BEGIN SELECT CASE WHEN OLD.wire IS NULL OR CAST(unixepoch('subsec') * 1000 AS INTEGER)<OLD.started_ms OR CAST(unixepoch('subsec') * 1000 AS INTEGER)>=OLD.started_ms+5000 THEN RAISE(ABORT,'claude_acceptance_final_denied')END;END"};
if(createHash('sha256').update(acceptanceFinalBaseline.sql).digest('hex')!=='3a9872092f2fef8243add5ab71b173e5465c9e5a2159f6420cb5603d7f80e369')throw Error('Unreviewed acceptance final baseline');
const oldBudget=buildClaudeReviewerBudgetSchema('lifecycle-v0'),replay=claudeReviewerReplaySchemaStatements.filter(row=>!/^DROP /.test(row.sql)),acceptance=claudeReviewerAcceptanceSchemaStatements.filter(row=>!/^DROP /.test(row.sql)),replacements=new Map([...replay,...acceptance].filter(row=>/^claude-lifecycle-capture-/.test(row.id)).map(row=>[row.id,row]));
const oldSource=[...claudeReviewerLifecycleSchemaStatements,...oldBudget,...claudeReviewerHealthSchemaStatements,...claudeCorrectionAuthoritySchemaStatements,correction,acceptanceFinalBaseline];
const retainedBudget=deriveClaudeReplayRetainedBudgetSchema(oldBudget);
const reviewedSource=Object.freeze([...claudeReviewerLifecycleSchemaStatements.map(row=>replacements.get(row.id)??row),...retainedBudget,...claudeReviewerHealthSchemaStatements,...claudeCorrectionAuthoritySchemaStatements,correction,...replay.filter(row=>!replacements.has(row.id)),...acceptance.filter(row=>!replacements.has(row.id))].map(row=>Object.freeze({...row})));
if(createHash('sha256').update(JSON.stringify(reviewedSource)).digest('hex')!=='0e8e1bfca75de15d8575c43eb394cc0e4fc681e39ffe27617f9de7d8ab9aa0f7')throw Error('Unreviewed previous v0 schema');
const history=claudeReviewerPilotHistorySchemaStatements.filter(row=>!/^DROP /.test(row.sql)),historyOverrides=new Map(history.filter(row=>reviewedSource.some(old=>old.id===row.id)).map(row=>[row.id,row]));
const historyRetainedBudget=deriveClaudePilotHistoryRetainedBudgetSchema(retainedBudget),historyBudgetById=new Map(historyRetainedBudget.map(row=>[row.id,row]));
const source=Object.freeze([...reviewedSource.map(row=>historyOverrides.get(row.id)??historyBudgetById.get(row.id)??row),...history.filter(row=>!historyOverrides.has(row.id))].map(row=>Object.freeze({...row})));
if(new Set(source.map(row=>row.id)).size!==source.length)throw Error('Duplicate v0 schema source');
const sourceHash=createHash('sha256').update(JSON.stringify({source,restTriggers:source.filter(row=>/^CREATE TRIGGER /.test(row.sql)).map(row=>d1TriggerCaseCompatibility(row.sql).sql)})).digest('hex');
const definitions=Object.freeze(source.flatMap(row=>{
 const m=/^CREATE (TABLE|INDEX|TRIGGER) ([a-z0-9_]+)\b/.exec(row.sql);if(!m)return[];
 const type=m[1].toLowerCase(),name=m[2],table=type==='table'?name:/\bON ([a-z0-9_]+)\b/.exec(row.sql)?.[1];if(!table)throw Error('Unrecognized fixed v0 schema');
 const sql=row.sql.trim(),baseline=name==='app_correction_tool_apply'?correctionBaseline:oldSource.find(old=>old.id===row.id)?.sql.trim();
 const legacy=baseline,previous=reviewedSource.find(old=>old.id===row.id)?.sql.trim(),primary=previous&&previous!==sql?previous:legacy;
 const delta=target=>{let start=0,end=0;while(start<sql.length&&start<target.length&&sql[start]===target[start])start++;while(end<sql.length-start&&end<target.length-start&&sql[sql.length-1-end]===target[target.length-1-end])end++;const from=sql.slice(start,sql.length-end),to=target.slice(start,target.length-end);if(!from||sql.split(from).length!==2||sql.replace(from,to)!==target)throw Error('Ambiguous known schema baseline');return{from,to};};
 let compact={};if(primary&&primary!==sql){if(name==='app_correction_tool_apply'){
  const from=`WHEN ${claudeCorrectionInitialStaleGuard} THEN 'stale' `,from2=sql.split('\n').find(line=>line.endsWith("THEN 'external_removal_requires_operator'"));
  if(!from2||sql.split(from).length!==2||sql.split(from2).length!==2||sql.replace(from,'').replace(from2,legacyGuard)!==primary)throw Error('Ambiguous known correction baseline');compact={baselineFrom:from,baselineTo:'',baselineFrom2:from2,baselineTo2:legacyGuard};
 }else{const d=delta(primary);compact={baselineFrom:d.from,baselineTo:d.to};}}
 if(legacy&&legacy!==sql&&legacy!==primary){const d=delta(legacy);compact={...compact,legacyBaselineFrom:d.from,legacyBaselineTo:d.to};}
 return[Object.freeze({name,type,table,sql,...(type==='trigger'?{restSql:d1TriggerCaseCompatibility(sql).sql}:{}),...compact})];
}));
if(new Set(definitions.map(row=>row.name)).size!==definitions.length)throw Error('Duplicate v0 schema object');
const tableNames=JSON.stringify(definitions.filter(x=>x.type==='table').map(x=>x.name)),knownNames=JSON.stringify(definitions.map(x=>x.name));
// Positional metadata avoids repeating property names/table names in every
// definition; the immutable public definition inventory stays descriptive.
// Fixed reversible dictionary encoding bounds metadata without changing the
// native sqlite_schema comparison. Both reviewed and original legacy baselines
// decode to exact source bytes; no caller-defined token or SQL is accepted.
const encodedClock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const codec=Object.freeze([encodedClock,...['CHECK(', 'INTEGER', 'NOT NULL', 'PRIMARY KEY', 'CREATE TRIGGER ', ' BEFORE INSERT ON ', ' BEFORE UPDATE ON ', ' BEFORE DELETE ON ', 'SELECT CASE WHEN ', ' THEN RAISE(ABORT,', 'NEW.retirement_hash', 'app_correction_tool', ' BEFORE ', "json_extract(NEW.request_json,'$.previousCurrent.context.", "json_extract(NEW.request_json,'$.previousCurrent.", "json_extract(NEW.request_json,'$.previousContext.", "json_extract(NEW.request_json,'$.context.", "json_extract(NEW.request,'$.original.", "json_extract(NEW.request,'$.", "json_extract(request,'$.", "json_extract(NEW.request_json,'$.", "json_extract(j.value,'$.", "json_extract(q.value,'$.", "json_extract(value,'$.", "app_review_claude_lifecycle_", "app_review_claude_acceptance_", "app_review_claude_replay_", "app_review_claude_pilot_", "app_review_claude_", "json_extract(NEW.request_json,", "json_extract(", "json_object(", "NOT EXISTS(SELECT 1 FROM ", "EXISTS(SELECT 1 FROM ", "external_streamer_id", "host_revision", "source_hash", "json_type(", "json_array_length(", "NEW.request_json", "logical_run_id", "kernel_run_id", "reserved_micro_usd", "profile_hash", "catalog_hash", "process_nonce", "seal_receipt_hash", "retirement_hash", "deadline_ms", "started_ms", "worker_id", "owner_id", "snapshot_id", "intent_hash", "cohort_hash", "manifest_hash", "attempt_id", "lease_until", "stream_id", "phase_advanced", "record_json", "source_json", "run_id", "generation", "app_review_worker_control", "WHERE id=1", "THEN RAISE(ABORT,", "SELECT CASE WHEN ", "SELECT count(*)FROM ", "matched_channel_id", "review_status", "IS NOT NULL", "length(CAST(", "logicalRunId", " AS BLOB))", "state='known'", "sourceHash", "catalogHash", "IS NULL", "kernelRunId", "profileHash", "snapshotId", "workerId", "qualification_hash", "current-header", "replay-header", "current-scope", "replay-case", "sealReceiptHash", "processNonce"]].map((value,i)=>Object.freeze([value,'~'+i.toString(36)+'~'])));
const rawTexts=d=>[d.sql,d.baselineFrom,d.baselineTo,d.baselineFrom2,d.baselineTo2,d.legacyBaselineFrom,d.legacyBaselineTo,d.type==='trigger'?JSON.stringify(d1TriggerCaseCompatibility(d.sql).insertions):null];
if(definitions.some(d=>rawTexts(d).some(text=>typeof text==='string'&&codec.some(([,marker])=>text.includes(marker)))))throw Error('Ambiguous schema metadata encoding');
const encode=text=>typeof text==='string'?codec.reduce((s,[value,marker])=>s.replaceAll(value,marker),text):null;
const literal=text=>"'"+text.replaceAll("'","''")+"'";
const decode=(expression,entries=codec)=>[...entries].reverse().reduce((s,[value,marker])=>`replace(${s},${literal(marker)},${literal(value)})`,expression);
const encodedDefinitions=rows=>JSON.stringify(rows.map(d=>[d.name,d.type,d.table===d.name?null:d.table,encode(JSON.stringify(rawTexts(d).map(value=>value??null)))]));
// Materialize the two decoder halves to stay below D1's expression depth 100.
// Signed ASCII offsets insert only parentheses; NULL appends the original tail.
const rawColumns=['sql','f1','t1','f2','t2','lf','lt','segments'];
const decodedMetadata=`WITH packed_partial AS MATERIALIZED(SELECT value metadata,${decode("json_extract(value,'$[3]')",codec.slice(48))}texts FROM json_each(?)),packed_expected AS(SELECT json_extract(metadata,'$[0]')name,json_extract(metadata,'$[1]')type,coalesce(json_extract(metadata,'$[2]'),json_extract(metadata,'$[0]'))tbl_name,${decode('texts',codec.slice(0,48))}texts FROM packed_partial),raw_expected AS(SELECT name,type,tbl_name,${rawColumns.map((name,i)=>`json_extract(texts,'$[${i}]') ${name}`).join(',')} FROM packed_expected),expected AS(SELECT name,type,tbl_name,sql,CASE WHEN segments IS NULL THEN sql ELSE(SELECT group_concat(piece,'')FROM(SELECT substr(r.sql,previous+1,coalesce(abs(position),length(r.sql))-previous)||CASE WHEN position<0 THEN '(' WHEN position>0 THEN ')' ELSE '' END piece FROM(SELECT value position,coalesce(abs(lag(value)OVER(ORDER BY key)),0)previous,key FROM json_each(r.segments))ORDER BY key))END rest_sql,CASE WHEN f1 IS NOT NULL THEN CASE WHEN f2 IS NOT NULL THEN replace(replace(sql,f1,t1),f2,t2)ELSE replace(sql,f1,t1)END END baseline_sql,CASE WHEN lf IS NOT NULL THEN replace(sql,lf,lt)END legacy_sql FROM raw_expected r),owned_tables AS(SELECT value name FROM json_each(?)),known_objects AS(SELECT value name FROM json_each(?)) `;
const fullMetadata=decodedMetadata.replace('owned_tables AS(SELECT value name FROM json_each(?)),known_objects AS(SELECT value name FROM json_each(?))',"owned_tables AS(SELECT name FROM expected WHERE type='table'),known_objects AS(SELECT name FROM expected)");
const identity=`EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?)`;
const mismatched=allowBaseline=>`EXISTS(SELECT 1 FROM expected e JOIN sqlite_schema s ON s.name=e.name WHERE s.type<>e.type OR s.tbl_name<>e.tbl_name OR(s.sql IS NOT e.sql AND s.sql IS NOT e.rest_sql${allowBaseline?' AND NOT(e.baseline_sql IS NOT NULL AND s.sql IS e.baseline_sql)AND NOT(e.legacy_sql IS NOT NULL AND s.sql IS e.legacy_sql)':''}))`;
const correctionPresent="EXISTS(SELECT 1 FROM expected e JOIN sqlite_schema s ON s.name=e.name WHERE e.name='app_correction_tool_apply' AND s.type=e.type AND s.tbl_name=e.tbl_name AND(s.sql IS e.sql OR s.sql IS e.rest_sql OR s.sql IS e.baseline_sql))";
const unexpected=`EXISTS(SELECT 1 FROM sqlite_schema s WHERE(s.name='app_review_worker_control' OR substr(s.name,1,18)='app_review_claude_' OR s.tbl_name IN(SELECT name FROM owned_tables)AND s.sql IS NOT NULL)AND NOT EXISTS(SELECT 1 FROM known_objects e WHERE e.name=s.name))`;
const missing=`EXISTS(SELECT 1 FROM expected e WHERE NOT EXISTS(SELECT 1 FROM sqlite_schema s WHERE s.name=e.name))`;
const copy=value=>{try{if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return;const keys=Reflect.ownKeys(value),descriptors=Object.getOwnPropertyDescriptors(value);if(keys.some(k=>typeof k!=='string'||!descriptors[k]?.enumerable||!Object.hasOwn(descriptors[k],'value')))return;return Object.fromEntries(keys.map(k=>[k,descriptors[k].value]));}catch{return;}};
const exact=(value,keys)=>Object.keys(value).sort().join(',')===[...keys].sort().join(',');
const statement=(id,sql,params=[])=>Object.freeze({id,sql:/^CREATE TRIGGER /.test(sql)?d1TriggerCaseCompatibility(sql).sql:sql,params:Object.freeze(params)});
const guard=(id,provided,complete=false,selected=definitions)=>statement(id,(selected===definitions?fullMetadata:decodedMetadata)+`SELECT CASE WHEN ${identity}AND ${correctionPresent}AND NOT ${mismatched(!complete)}AND NOT ${unexpected}${complete?`AND NOT ${missing}`:''}THEN 1 ELSE json('claude_v0_schema_guard_refused')END accepted`,[encodedDefinitions(selected),...(selected===definitions?[]:[tableNames,knownNames]),provided.snapshotId,provided.catalogHash]);

/** Fixed additive v0 schema only. These three phases require independent ACKs;
 * no atomicity across calls, live installation or unknown-replay certificate is
 * implied. Reapply preserves all existing control/authority/accounting rows. */
export function buildClaudeReviewerV0Schema(input){
 const provided=copy(input);if(!provided||!exact(provided,['snapshotId','catalogHash'])||typeof provided.snapshotId!=='string'||Buffer.byteLength(provided.snapshotId)<1||Buffer.byteLength(provided.snapshotId)>128||typeof provided.catalogHash!=='string'||!/^[0-9a-f]{64}$/.test(provided.catalogHash))throw Error('Invalid v0 import identity');
 const preflight=[guard('claude-v0-preflight',provided)];
 const special=new Set([...claudeCorrectionAuthoritySchemaStatements.map(row=>row.id),'correction-tool-apply']);
 const tables=source.filter(row=>/^CREATE (TABLE|INDEX) /.test(row.sql)).map(row=>[statement(row.id,row.sql.replace(/^CREATE (TABLE|INDEX) /,'CREATE $1 IF NOT EXISTS '))]);
 const seeds=source.filter(row=>!/^CREATE /.test(row.sql)).map(row=>[statement(row.id,row.sql+' ON CONFLICT DO NOTHING')]);
 const triggerUnits=source.filter(row=>/^CREATE TRIGGER /.test(row.sql)&&!special.has(row.id)).map(row=>{
  const definition=definitions.find(x=>x.sql===row.sql.trim());
  return definition.baselineFrom?[statement(row.id+'-known-drop','DROP TRIGGER IF EXISTS '+definition.name),statement(row.id,row.sql)]:[statement(row.id,row.sql.replace(/^CREATE TRIGGER /,'CREATE TRIGGER IF NOT EXISTS '))];
 });
 const wireBytes=items=>Buffer.byteLength(JSON.stringify({mode:'batch',statements:items.map(({sql,params})=>({sql,params}))}));
 const installGuard=(id,items)=>{const touched=new Set(['app_correction_tool_apply']);for(const item of items){const match=/^(?:CREATE (?:TABLE|INDEX|TRIGGER)(?: IF NOT EXISTS)?|DROP TRIGGER(?: IF EXISTS)?|INSERT INTO) ([a-z0-9_]+)/.exec(item.sql);if(match)touched.add(match[1]);}return guard(id,provided,false,definitions.filter(d=>touched.has(d.name)));};
 const guarded=(items,id='claude-v0-install-identity')=>[installGuard(id,items),...items];
 const chunks=[];let chunk=[];
 for(const unit of [...tables,...seeds,...triggerUnits]){if(guarded([...chunk,...unit]).length>100||wireBytes(guarded([...chunk,...unit]))>131072){if(!chunk.length)throw Error('V0 schema unit bound exceeded');chunks.push(guarded(chunk));chunk=[];}if(wireBytes(guarded([...chunk,...unit]))>131072)throw Error('V0 schema unit bound exceeded');chunk.push(...unit);}if(chunk.length)chunks.push(guarded(chunk));
 const install=chunks[0];
 // Every phase verifies its touched definitions, import and known namespace.
 // Full definition preflight and final readiness surround all physical calls.
 // Known replacement DROP+CREATE pairs stay in one transaction; no atomicity
 // across physical calls is claimed. Replay tables precede all their fences.
 const installCorrections=guarded([...claudeCorrectionAuthoritySchemaStatements.map(row=>statement(row.id,row.sql.replace(/^CREATE TRIGGER /,'CREATE TRIGGER IF NOT EXISTS '))),statement('claude-v0-correction-trigger-drop','DROP TRIGGER app_correction_tool_apply'),statement('correction-tool-apply',correction.sql)],'claude-v0-correction-install-identity');
 const installFrames=Object.freeze([...chunks.map((statements,index)=>({id:index?'install-'+(index+1):'install',statements:Object.freeze(statements)})),{id:'install-corrections',statements:Object.freeze(installCorrections)}].map(Object.freeze));
 if(installFrames.length>8)throw Error('Fixed v0 installation frame count exceeded');
 const heldRuns="(SELECT count(*)FROM app_review_claude_lifecycle_runs WHERE state<>'known')",unknownRuns="(SELECT count(*)FROM app_review_claude_lifecycle_runs WHERE state='unknown')",activeCases="(SELECT count(*)FROM app_review_claude_lifecycle_cases WHERE state='active')",unknownCases="(SELECT count(*)FROM app_review_claude_lifecycle_cases WHERE state='unknown')",overflow='(SELECT overflow FROM app_review_claude_lifecycle_state WHERE id=1)',controlOff="(SELECT enabled=0 FROM app_review_worker_control WHERE role='batch')",budgetIdle='(SELECT active_run_id IS NULL FROM app_review_claude_state WHERE id=1)';
 const historyReady="NOT EXISTS(SELECT 1 FROM app_review_claude_pilot_replace_command)AND(SELECT count(*)FROM app_review_claude_pilot_history WHERE kind IN('current-header','replay-header'))<=8 AND(SELECT count(*)FROM app_review_claude_pilot_history)<=1288 AND NOT EXISTS(SELECT retirement_hash FROM app_review_claude_pilot_history GROUP BY retirement_hash HAVING sum(kind IN('current-header','replay-header'))NOT IN(1,2)OR sum(kind='current-header')>1 OR sum(kind='replay-header')>1 OR count(*)>CASE WHEN sum(kind='current-header')=1 AND sum(kind='replay-header')=1 THEN 180 WHEN sum(kind='current-header')=1 THEN 19 ELSE 161 END OR sum(length(CAST(body_json AS BLOB))+coalesce(length(CAST(source_json AS BLOB)),0)+coalesce(length(CAST(record_json AS BLOB)),0))>CASE WHEN sum(kind='current-header')=1 AND sum(kind='replay-header')=1 THEN 6389760 WHEN sum(kind='current-header')=1 THEN 98304 ELSE 6291456 END)";
 const readiness=[guard('claude-v0-definition-readback',provided,true),statement('claude-v0-install-readiness',`SELECT json_object('status',CASE WHEN ${controlOff}AND ${budgetIdle}AND ${heldRuns}=0 AND ${activeCases}=0 AND ${unknownCases}=0 AND ${overflow}=0 AND ${historyReady} THEN 'ready'ELSE 'held'END,'schema_hash',?,'object_count',?,'control_off',json(CASE WHEN ${controlOff}THEN 'true'ELSE 'false'END),'budget_idle',json(CASE WHEN ${budgetIdle}THEN 'true'ELSE 'false'END),'held_runs',${heldRuns},'unknown_runs',${unknownRuns},'active_cases',${activeCases},'unknown_cases',${unknownCases},'overflow',${overflow})wire`,[sourceHash,definitions.length])];
 for(const [index,phase]of[preflight,...installFrames.map(x=>x.statements),readiness].entries())if(phase.length>100||wireBytes(phase)>131072)throw Error('V0 schema phase bound exceeded: '+index+':'+wireBytes(phase));
 return Object.freeze({schemaHash:sourceHash,definitions,source,preflight:Object.freeze(preflight),install:Object.freeze(install),installCorrections:Object.freeze(installCorrections),installFrames,readiness:Object.freeze(readiness)});
}
export function validateClaudeReviewerV0Readiness(plan,input){
 const r=copy(input);return !!r&&Buffer.byteLength(JSON.stringify(r))<=1024&&exact(r,['status','schema_hash','object_count','control_off','budget_idle','held_runs','unknown_runs','active_cases','unknown_cases','overflow'])&&r.status==='ready'&&r.schema_hash===plan?.schemaHash&&r.object_count===definitions.length&&r.control_off===true&&r.budget_idle===true&&['held_runs','unknown_runs','active_cases','unknown_cases','overflow'].every(k=>r[k]===0);
}

/** Exact predecessor check for a bounded additive upgrade. No schema mutation. */
export function buildClaudeReviewerV0SubsetGuard(input,names){
 const plan=buildClaudeReviewerV0Schema(input);
 if(!Array.isArray(names)||names.length<1||new Set(names).size!==names.length||names.some(name=>typeof name!=='string'||!plan.definitions.some(d=>d.name===name)))throw Error('Invalid v0 definition selection');
 const selected=new Set([...names,'app_correction_tool_apply']);
 return guard('claude-v0-upgrade-predecessors',input,true,definitions.filter(d=>selected.has(d.name)));
}
