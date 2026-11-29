import {createHash} from 'node:crypto';
import {buildClaudeReviewerStoppedReplayUpgrade} from './claude-reviewer-stopped-replay-upgrade.mjs';
import {claudeReviewerFinalTransitionSchemaStatements} from './claude-reviewer-final-transition.mjs';
import {claudeReviewerReleaseAccountingSchemaStatements} from './claude-reviewer-release-accounting.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex'),freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
export const claudeFinalWireBytes=rows=>Buffer.byteLength(JSON.stringify({mode:'batch',statements:rows.map(({sql,params=[]})=>({sql,params}))}));
const raw=r=>({...r,sql:r.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(r.sql).sql:r.sql,params:[]});
/** One atomic forward schema mutation. Production may retain an expired held
 * original while OFF; clearing it is a separate, closure-bound operation. */
export function buildClaudeReviewerFinalUpgrade(identity){
 const previous=buildClaudeReviewerStoppedReplayUpgrade(identity);if(previous.schemaHash!=='bd493e99bc3e27209a840077a072e4ed04c627418c19ff3e50d54149924e3189')throw Error('Final upgrade predecessor');
 const ddl=[...claudeReviewerFinalTransitionSchemaStatements,...claudeReviewerReleaseAccountingSchemaStatements],creates=ddl.filter(r=>r.sql.startsWith('CREATE '));
 const overrides=new Map(creates.filter(r=>previous.source.some(x=>x.id===r.id)).map(r=>[r.id,r]));
 const source=[...previous.source.map(r=>overrides.get(r.id)??r),...creates.filter(r=>!overrides.has(r.id))];if(new Set(source.map(r=>r.id)).size!==source.length)throw Error('Final source IDs');
 const definitions=source.flatMap(r=>{const m=/^CREATE (TABLE|INDEX|TRIGGER) ([a-z0-9_]+)\b/.exec(r.sql);if(!m)return[];const type=m[1].toLowerCase(),name=m[2],table=type==='table'?name:/\bON ([a-z0-9_]+)\b/.exec(r.sql)?.[1];if(!table)throw Error('Final definition');return[{name,type,table,sql:r.sql.trim(),restSql:type==='trigger'?d1TriggerCaseCompatibility(r.sql).sql:r.sql.trim()}];});
 const schemaHash=hash(JSON.stringify({source,restTriggers:source.filter(r=>r.sql.startsWith('CREATE TRIGGER ')).map(r=>d1TriggerCaseCompatibility(r.sql).sql)}));
 function guard(rows,universe,id){const names=JSON.stringify(universe.map(d=>d.name)),tables=JSON.stringify(universe.filter(d=>d.type==='table').map(d=>d.name));return{id,sql:`WITH expected AS(SELECT json_extract(value,'$.name') name,json_extract(value,'$.type') type,json_extract(value,'$.table') tbl_name,json_extract(value,'$.restSql') rest FROM json_each(?))SELECT CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?)AND NOT EXISTS(SELECT 1 FROM expected e LEFT JOIN sqlite_schema s ON s.name=e.name WHERE s.name IS NULL OR s.type IS NOT e.type OR s.tbl_name IS NOT e.tbl_name OR s.sql IS NOT e.rest)AND NOT EXISTS(SELECT 1 FROM sqlite_schema s WHERE(s.name='app_review_worker_control' OR substr(s.name,1,18)='app_review_claude_' OR s.tbl_name IN(SELECT value FROM json_each(?)) AND s.sql IS NOT NULL)AND s.name NOT IN(SELECT value FROM json_each(?)))THEN 1 ELSE json('claude_final_definition_mismatch')END accepted`,params:[JSON.stringify(rows.map(({sql,...d})=>d)),identity.snapshotId,identity.catalogHash,tables,names]};}
 function frames(rows,prefix){const out=[];let chunk=[];for(const d of rows){if(chunk.length&&claudeFinalWireBytes([guard([...chunk,d],rows,prefix)])>120000){out.push([guard(chunk,rows,prefix+'-'+out.length)]);chunk=[];}chunk.push(d);}if(chunk.length)out.push([guard(chunk,rows,prefix+'-'+out.length)]);return out;}
 const busy=['app_correction_tool','app_review_claude_lifecycle_command','app_review_claude_acceptance_command','app_review_claude_replay_command','app_review_claude_pilot_replace_command','app_review_claude_retire_current_command'];
 const off=names=>`EXISTS(SELECT 1 FROM app_review_worker_control WHERE role='batch' AND enabled=0) AND ${names.map(t=>`NOT EXISTS(SELECT 1 FROM ${t})`).join(' AND ')}`;
 const control={id:'final-upgrade-off',sql:`SELECT CASE WHEN ${off(busy)} THEN 1 ELSE json('claude_final_upgrade_requires_off')END accepted`,params:[]};
 const touched=previous.definitions.filter(d=>creates.some(r=>r.sql.startsWith('CREATE '+d.type.toUpperCase()+' '+d.name+' ')));
 const install=[guard(touched,previous.definitions,'final-upgrade-original'),control,...ddl.map(raw)];
 const preflightFrames=frames(previous.definitions,'final-preflight'),readinessFrames=frames(definitions,'final-definitions');
 readinessFrames.push([{id:'final-upgrade-summary',sql:`SELECT json_object('status','installed_OFF','schemaHash',?,'objectCount',?,'heldMicroUsd',held_micro_usd,'activeRunId',active_run_id)wire FROM app_review_claude_state WHERE id=1 AND ${off([...busy,'app_review_claude_final_transition_command','app_review_claude_release_classify'])}`,params:[schemaHash,definitions.length]}]);
 const all=[...preflightFrames,install,...readinessFrames];if(all.some(f=>f.length>100||claudeFinalWireBytes(f)>131072)||all.reduce((n,f)=>n+claudeFinalWireBytes(f),0)>1048576)throw Error('Final upgrade finite bound: '+JSON.stringify(all.map(f=>[f.length,claudeFinalWireBytes(f)])));
 return freeze({previousHash:previous.schemaHash,schemaHash,source,definitions,preflightFrames,install,readinessFrames});
}
