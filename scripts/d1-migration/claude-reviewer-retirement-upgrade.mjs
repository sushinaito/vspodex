import {createHash} from 'node:crypto';
import {buildClaudeReviewerV0Schema,buildClaudeReviewerV0SubsetGuard} from './claude-reviewer-v0-schema.mjs';
import {claudeReviewerRetireCurrentSchemaStatements} from './claude-reviewer-retire-current-schema.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';

const previousHash='0d8a2cf6dee977a0ec8ed7945be39ce631a63d00a1a9ab32b63c13de5b02d09f';
const sha=text=>createHash('sha256').update(text).digest('hex');
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
const wireBytes=statements=>Buffer.byteLength(JSON.stringify({mode:'batch',statements:statements.map(({sql,params=[]})=>({sql,params}))}));
const rawStatement=row=>({id:row.id,sql:row.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(row.sql).sql:row.sql,params:[]});

/** One atomic upgrade; a timeout is UNKNOWN and never permission to reapply.
 * Definition readback is separate from retirement and current acceptance. */
export function buildClaudeReviewerRetirementUpgrade(identity){
 const previous=buildClaudeReviewerV0Schema(identity);
 if(previous.schemaHash!==previousHash||previous.definitions.length!==93)throw Error('Unreviewed retirement predecessor');
 const creates=claudeReviewerRetireCurrentSchemaStatements.filter(row=>/^CREATE /.test(row.sql));
 const overrides=new Map(creates.filter(row=>previous.source.some(old=>old.id===row.id)).map(row=>[row.id,row]));
 const source=[...previous.source.map(row=>overrides.get(row.id)??row),...creates.filter(row=>!overrides.has(row.id))];
 if(new Set(source.map(row=>row.id)).size!==source.length)throw Error('Duplicate retirement source');
 const definitions=source.flatMap(row=>{
  const m=/^CREATE (TABLE|INDEX|TRIGGER) ([a-z0-9_]+)\b/.exec(row.sql);if(!m)return[];
  const type=m[1].toLowerCase(),name=m[2],table=type==='table'?name:/\bON ([a-z0-9_]+)\b/.exec(row.sql)?.[1];
  if(!table)throw Error('Unknown retirement definition');
  return[{name,type,table,sql:row.sql.trim(),restSql:type==='trigger'?d1TriggerCaseCompatibility(row.sql).sql:row.sql.trim()}];
 });
 const schemaHash=sha(JSON.stringify({source,restTriggers:source.filter(row=>/^CREATE TRIGGER /.test(row.sql)).map(row=>d1TriggerCaseCompatibility(row.sql).sql)}));
 const touched=previous.definitions.filter(d=>creates.some(row=>row.sql.startsWith('CREATE '+d.type.toUpperCase()+' '+d.name+' '))).map(d=>d.name);
 const noCommands=['app_correction_tool','app_review_claude_lifecycle_command','app_review_claude_acceptance_command','app_review_claude_replay_command','app_review_claude_pilot_replace_command'].map(name=>`NOT EXISTS(SELECT 1 FROM ${name})`).join(' AND ');
 const control={id:'claude-retirement-off',sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM app_review_worker_control WHERE role='batch' AND enabled=0) AND ${noCommands} THEN 1 ELSE json('claude_retirement_upgrade_requires_off') END accepted`,params:[]};
 const install=[buildClaudeReviewerV0SubsetGuard(identity,touched),control,...claudeReviewerRetireCurrentSchemaStatements.map(rawStatement)];
 if(install.length>100||wireBytes(install)>131072)throw Error('Retirement atomic frame bound exceeded: '+wireBytes(install));
 const names=JSON.stringify(definitions.map(d=>d.name)),tables=JSON.stringify(definitions.filter(d=>d.type==='table').map(d=>d.name));
 function guard(rows,index){
  return {id:'claude-retirement-definitions-'+index,sql:`WITH expected AS(SELECT json_extract(value,'$.name') name,json_extract(value,'$.type') type,json_extract(value,'$.table') tbl_name,json_extract(value,'$.sql') canonical,json_extract(value,'$.restSql') rest FROM json_each(?)) SELECT CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND NOT EXISTS(SELECT 1 FROM expected e LEFT JOIN sqlite_schema s ON s.name=e.name WHERE s.name IS NULL OR s.type IS NOT e.type OR s.tbl_name IS NOT e.tbl_name OR(s.sql IS NOT e.canonical AND s.sql IS NOT e.rest)) AND NOT EXISTS(SELECT 1 FROM sqlite_schema s WHERE(s.name='app_review_worker_control' OR substr(s.name,1,18)='app_review_claude_' OR s.tbl_name IN(SELECT value FROM json_each(?)) AND s.sql IS NOT NULL) AND s.name NOT IN(SELECT value FROM json_each(?))) THEN 1 ELSE json('claude_retirement_definition_mismatch') END accepted`,params:[JSON.stringify(rows),identity.snapshotId,identity.catalogHash,tables,names]};
 }
 const readinessFrames=[];let chunk=[];
 for(const definition of definitions){
  if(chunk.length&&wireBytes([guard([...chunk,definition],readinessFrames.length)])>120000){readinessFrames.push([guard(chunk,readinessFrames.length)]);chunk=[];}
  chunk.push(definition);
 }
 if(chunk.length)readinessFrames.push([guard(chunk,readinessFrames.length)]);
 const summary={id:'claude-retirement-upgrade-readback',sql:`SELECT json_object('status','installed_OFF','schemaHash',?,'objectCount',?,'retirementCount',(SELECT count(*) FROM app_review_claude_retired_current),'heldMicroUsd',(SELECT held_micro_usd FROM app_review_claude_state WHERE id=1),'activeRunId',(SELECT active_run_id FROM app_review_claude_state WHERE id=1)) wire WHERE EXISTS(SELECT 1 FROM app_review_worker_control WHERE role='batch' AND enabled=0) AND NOT EXISTS(SELECT 1 FROM app_review_claude_retire_current_command)`,params:[schemaHash,definitions.length]};
 readinessFrames.push([summary]);
 const preflight=[previous.readiness[0],control];
 if(readinessFrames.length>10||[preflight,install,...readinessFrames].some(rows=>rows.length>100||wireBytes(rows)>131072))throw Error('Retirement qualification bounds exceeded');
 return freeze({previousHash,schemaHash,source,definitions,preflight,install,readinessFrames});
}
