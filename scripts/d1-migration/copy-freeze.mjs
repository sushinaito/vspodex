/** Temporary operator fence. Install after import; explicit release removes every guard. */
import {copyCanonical,copyHash,copyBytes,validateCopyManifest,schemaFingerprint,COPY_SCHEMA_OBJECT_FILTER} from './copy-manifest.mjs';
import {readTargetSchema,copyDeadline} from './copy-verifier.mjs';
import {tokenizeSqlite} from './d1-hosted-limits.mjs';
const q=s=>'"'+s.replaceAll('"','""')+'"';
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const name='app_copy_freeze';
const controlSql='CREATE TABLE app_copy_freeze(id INTEGER PRIMARY KEY CHECK(id=1),operation_id TEXT NOT NULL,manifest_hash TEXT NOT NULL,generation TEXT NOT NULL,source_id TEXT NOT NULL,namespace TEXT NOT NULL,snapshot_id TEXT NOT NULL,catalog_hash TEXT NOT NULL,auth_manifest_hash TEXT NOT NULL,schema_hash TEXT NOT NULL,verified INTEGER NOT NULL CHECK(verified=1)) STRICT';
function measure(results,count,{readOnly=false}={}){if(!Array.isArray(results)||results.length!==count||copyBytes(results)>2*1024*1024)throw Error('Invalid copy freeze receipt; inspect exact operation, no retry');let rowsRead=0,rowsWritten=0;for(const r of results){if(r?.success!==true||!Array.isArray(r.results)||!r.meta||['rows_read','rows_written','size_after'].some(k=>!Number.isSafeInteger(r.meta[k])||r.meta[k]<0)||readOnly&&r.meta.rows_written!==0)throw Error('Invalid copy freeze receipt; inspect exact operation, no retry');rowsRead+=r.meta.rows_read;rowsWritten+=r.meta.rows_written;if(!Number.isSafeInteger(rowsRead)||!Number.isSafeInteger(rowsWritten))throw Error('Copy freeze usage overflow');}return{rowsRead,rowsWritten,sizeAfter:results.at(-1).meta.size_after,resultBytes:copyBytes(results)};}
export function copyFreezePlan(catalog,input,{operationId}={}){
 const m=validateCopyManifest(catalog,input);if(!UUID.test(operationId??''))throw Error('Invalid copy freeze operation ID');
 if(!m.targetSchema.some(s=>s.name==='_d1_copy_freeze_history'&&s.type==='table'))throw Error('Copy freeze history schema missing');
 if(m.targetSchema.some(s=>s.name===name||s.name.startsWith('app_copy_guard_')))throw Error('Copy baseline already contains freeze state');
 const virtual=m.targetSchema.filter(s=>s.type==='table'&&/^CREATE VIRTUAL TABLE\b/i.test(s.sql??'')),shadows=new Set();
 for(const s of virtual){if(!/\bUSING fts5(?:vocab)?\s*\(/i.test(s.sql??''))throw Error('Unsupported virtual-table copy freeze');if(!/^app_search_/.test(s.name))throw Error('Unverified virtual-table mutation path');if(/\bUSING fts5\s*\(/i.test(s.sql))for(const suffix of['_data','_idx','_content','_docsize','_config'])shadows.add(s.name+suffix);}
 // Application FTS5 writes are exclusively ordinary source/build/document/length
 // triggers; guard all of those. SQLite forbids triggers on virtual/shadow tables.
 // A validated manifest pins application objects only (no provider-internal table), so every pinned table is guarded.
 const tables=m.targetSchema.filter(s=>s.type==='table'&&!virtual.includes(s)&&!shadows.has(s.name)).map(s=>s.name).concat(name).sort();
 const guards=tables.flatMap(table=>['INSERT','UPDATE','DELETE'].map(event=>{const trigger='app_copy_guard_'+copyHash({table,event}).slice(0,32);return{type:'trigger',name:trigger,tbl_name:table,sql:`CREATE TRIGGER ${q(trigger)} BEFORE ${event} ON ${q(table)} BEGIN SELECT RAISE(ABORT,'application copy frozen'); END`};}));
 const control={type:'table',name,tbl_name:name,sql:controlSql},frozenSchema=schemaFingerprint([...m.targetSchema,control,...guards]);
 const values=[operationId,m.hash,m.pins.generation,m.pins.sourceId,m.pins.namespace,m.pins.snapshotId,m.pins.catalogHash,m.authManifestHash,m.targetSchemaHash];
 return{manifest:m,operationId,guards,control,frozenSchema,values,guardedTables:tables,virtualTables:virtual.map(s=>s.name)};
}
export async function freezeCopy(db,catalog,input,options={}){
 options.signal?.throwIfAborted();const p=copyFreezePlan(catalog,input,options),m=p.manifest;
 // The pinned schema is sent once (it is most of the request) and read twice through the one-row subquery `e`.
 const matches=`(SELECT count(*) FROM sqlite_schema WHERE ${COPY_SCHEMA_OBJECT_FILTER} AND name<>'app_copy_freeze')=json_array_length(e.v) AND NOT EXISTS(SELECT 1 FROM json_each(e.v) x WHERE NOT EXISTS(SELECT 1 FROM sqlite_schema s WHERE s.type=json_extract(x.value,'$.type') AND s.name=json_extract(x.value,'$.name') AND s.tbl_name=json_extract(x.value,'$.tbl_name') AND s.sql IS json_extract(x.value,'$.sql')))`;
 const sql=`INSERT INTO app_copy_freeze SELECT 1,?,?,?,?,?,?,?,?,?,CASE WHEN ${matches} AND EXISTS(SELECT 1 FROM app_auth_sync_control WHERE id=1 AND source_id=? AND namespace=? AND generation=? AND snapshot_id=? AND catalog_hash=? AND phase='identity-ready') AND EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=? AND import_schema_hash=? AND completed_at IS NOT NULL) THEN 1 ELSE 0 END FROM (SELECT ? AS v) e`;
 const schema=JSON.stringify(m.targetSchema),statements=[{sql:'INSERT INTO _d1_copy_freeze_history(operation_id,manifest_hash,generation)VALUES(?,?,?)',params:[p.operationId,m.hash,m.pins.generation]},{sql:controlSql,params:[]},{sql,params:[...p.values,m.pins.sourceId,m.pins.namespace,m.pins.generation,m.pins.snapshotId,m.pins.catalogHash,m.pins.snapshotId,m.pins.catalogHash,m.importSchemaHash,schema]},...p.guards.map(s=>({sql:s.sql,params:[]}))];
 const requestBytes=Buffer.byteLength(JSON.stringify({batch:statements}))+4096;if(statements.length>1000||requestBytes>1900000)throw Error('Copy freeze request bound');
 const result=await copyDeadline(()=>db.batch(statements.map(s=>db.prepare(s.sql).bind(...s.params))),options.signal,30000);options.signal?.throwIfAborted();const usage=measure(result,statements.length);
 const core={status:'frozen',operationId:p.operationId,manifestHash:m.hash,generation:m.pins.generation,frozenSchemaHash:p.frozenSchema.hash,guardedTables:p.guardedTables.length,guards:p.guards.length,virtualTables:p.virtualTables,requestBytes,calls:1,...usage};return{...core,hash:copyHash(core)};
}
export async function inspectCopyFreeze(db,catalog,input,options={}){
 options.signal?.throwIfAborted();const p=copyFreezePlan(catalog,input,options),schema=await readTargetSchema(db,{signal:options.signal});
 if(schema.hash===p.manifest.targetSchemaHash){
  const result=await copyDeadline(()=>db.prepare('SELECT manifest_hash,generation FROM _d1_copy_freeze_history WHERE operation_id=?').bind(p.operationId).all(),options.signal,30000);options.signal?.throwIfAborted();const usage=measure([result],1,{readOnly:true}),row=result.results[0];
  if(result.results.length>1||row&&(row.manifest_hash!==p.manifest.hash||row.generation!==p.manifest.pins.generation))throw Error('Copy freeze history binding mismatch');
  return{status:row?'released':'absent',operationId:p.operationId,manifestHash:p.manifest.hash,generation:p.manifest.pins.generation,quiesceRequired:!row,calls:2,requestBytes:schema.requestBytes+4608,resultBytes:schema.resultBytes+usage.resultBytes,rowsRead:schema.rowsRead+usage.rowsRead,rowsWritten:0,sizeAfter:usage.sizeAfter};
 }
 if(schema.hash!==p.frozenSchema.hash)throw Error('Copy freeze missing, released, replaced or schema changed');
 const result=await copyDeadline(()=>db.prepare('SELECT operation_id,manifest_hash,generation,source_id,namespace,snapshot_id,catalog_hash,auth_manifest_hash,schema_hash,verified FROM app_copy_freeze WHERE id=1').all(),options.signal,30000);options.signal?.throwIfAborted();const usage=measure([result],1,{readOnly:true}),r=result.results[0];
 if(result.results.length!==1||r.verified!==1||copyCanonical([r.operation_id,r.manifest_hash,r.generation,r.source_id,r.namespace,r.snapshot_id,r.catalog_hash,r.auth_manifest_hash,r.schema_hash])!==copyCanonical(p.values))throw Error('Copy freeze operation/generation binding mismatch');
 return{status:'frozen',operationId:p.operationId,manifestHash:p.manifest.hash,generation:p.manifest.pins.generation,frozenSchemaHash:p.frozenSchema.hash,calls:2,requestBytes:schema.requestBytes+4608,resultBytes:schema.resultBytes+usage.resultBytes,rowsRead:schema.rowsRead+usage.rowsRead,rowsWritten:0,sizeAfter:usage.sizeAfter};
}
export async function releaseCopyFreeze(db,catalog,input,options={}){
 options.signal?.throwIfAborted();const p=copyFreezePlan(catalog,input,options);
 const gate=`SELECT CASE WHEN EXISTS(SELECT 1 FROM app_copy_freeze WHERE id=1 AND operation_id=? AND manifest_hash=? AND generation=?) THEN 1 ELSE json('invalid copy freeze release') END released`;
 const statements=[{sql:gate,params:[p.operationId,p.manifest.hash,p.manifest.pins.generation]},...p.guards.map(s=>({sql:'DROP TRIGGER '+q(s.name),params:[]})),{sql:'DROP TABLE app_copy_freeze',params:[]}];
 const requestBytes=Buffer.byteLength(JSON.stringify({batch:statements}))+4096;if(statements.length>1000||requestBytes>1900000)throw Error('Copy release request bound');
 const results=await copyDeadline(()=>db.batch(statements.map(s=>db.prepare(s.sql).bind(...s.params))),options.signal,30000);options.signal?.throwIfAborted();const usage=measure(results,statements.length);if(results[0].results[0]?.released!==1)throw Error('Invalid copy release receipt; inspect exact operation, no retry');
 return{status:'released',operationId:p.operationId,manifestHash:p.manifest.hash,calls:1,requestBytes,...usage,activationAuthorized:false};
}

/*
 * Operator-applied freeze and release. The private transport accepts neither DDL
 * nor more than 100 statements per request, deliberately, so the fence is written
 * as ordered SQL files that the operator applies with the provider's CLI, exactly
 * like the schema files. Verification then proves, read-only through the
 * transport, that exactly this freeze is installed before and after the proof:
 * the control table's stored text must equal `controlSql`, which the file format
 * below guarantees however the provider splits the file.
 */
export const COPY_FREEZE_FILE_BYTES=90000;
const STATEMENT_END=';\n-- copy-run:end-statement\n';
/**
 * One statement as an operator file (schema, freeze, release) holds it: the statement, its ";"
 * directly after it, then a marker line.
 *
 * Nothing may stand between the statement and its ";". SQLite stores the text of CREATE INDEX, and
 * of CREATE TABLE with table options (STRICT), up to the terminating ";" token, so whatever a file
 * puts before the terminator is stored by a provider that lets SQLite read the statement (a hosted
 * import) and not by one that trims each statement first (wrangler's local --file). Written this
 * way both store exactly `sql`, which is what the expected schema and the frozen-schema fingerprint
 * hold. (First hosted rehearsal, 2026-10-02: a newline before the ";" made 266 schema objects and
 * the freeze control table differ from their fingerprints.)
 *
 * Refused here, not on the target: a statement that could swallow its terminator (it ends inside a
 * comment or quoted text), one that is empty, already terminated or not exactly its trimmed self,
 * and one that holds the separator.
 */
export function copySqlFileStatement(sql){
 const tokens=typeof sql==='string'?tokenizeSqlite(sql+';'):[],end=tokens.at(-1);
 if(tokens.length<2||end.type!==';'||end.start!==sql.length||tokens.at(-2).type===';'||sql!==sql.trim()||sql.includes(STATEMENT_END))throw Error('Invalid operator file statement: its terminator cannot follow it directly');
 return sql+STATEMENT_END;
}
/** Split one operator file back into its statements; its header lines start with "-- copy-run ". */
export function parseCopySqlFile(text){
 const lines=text.split('\n');let start=0;while(start<lines.length&&lines[start].startsWith('-- copy-run '))start++;
 const statements=lines.slice(start).join('\n').split(STATEMENT_END);
 if(statements.pop()!=='')throw Error('Operator file does not end with a complete statement');
 return statements;
}
const literal=value=>{if(typeof value!=='string'||value.includes('\0'))throw Error('Invalid copy freeze literal');return"'"+value.replaceAll("'","''")+"'";};
/** Pack statements into files under `maxFileBytes`; files after the first open with the `gate` statements (when given). */
function packFiles(kind,statements,{gate=[],maxFileBytes,headline}){
 const render=copySqlFileStatement,files=[];let current=null;
 const open=()=>{current={statements:files.length?[...gate]:[],body:files.length?gate.map(render).join(''):''};files.push(current);};
 open();
 for(const sql of statements){
  const text=render(sql);
  if(Buffer.byteLength(text)+400>maxFileBytes)throw Error('Copy '+kind+' statement exceeds the file bound');
  if(current.statements.length&&Buffer.byteLength(current.body+text)+400>maxFileBytes)open();
  current.statements.push(sql);current.body+=text;
 }
 return files.map((file,i)=>{
  const header=[`-- copy-run ${kind} file ${i+1} of ${files.length}: ${headline}`,'-- copy-run Apply the files in order, each exactly once, with the provider CLI.',''].join('\n');
  const text=header+file.body;
  if(Buffer.byteLength(text)>maxFileBytes)throw Error('Copy '+kind+' file bound');
  return{name:String(i+1).padStart(4,'0')+'.sql',text,statements:file.statements.length,bytes:Buffer.byteLength(text)};
 });
}
/**
 * Ordered freeze files: the same control table, row and guard triggers as freezeCopy. The control row is admitted only
 * for an import identity bound to the manifest's import-time schema and carrying its completion record, so an import
 * made without that binding (an older tool version, every trigger present) or not completed cannot be frozen, and so
 * cannot be proven.
 */
export function copyFreezeSqlFiles(catalog,input,{operationId,maxFileBytes=COPY_FREEZE_FILE_BYTES}={}){
 const p=copyFreezePlan(catalog,input,{operationId}),m=p.manifest,[op,mh,gen,src,ns,snap,cat]=[p.operationId,m.hash,m.pins.generation,m.pins.sourceId,m.pins.namespace,m.pins.snapshotId,m.pins.catalogHash].map(literal);
 // No bound parameters on this path: the full-schema comparison is replaced by an
 // object count here and by the exact read-only schema proof before verification.
 const ready=`EXISTS(SELECT 1 FROM app_auth_sync_control WHERE id=1 AND source_id=${src} AND namespace=${ns} AND generation=${gen} AND snapshot_id=${snap} AND catalog_hash=${cat} AND phase='identity-ready') AND EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=${snap} AND catalog_hash=${cat} AND import_schema_hash=${literal(m.importSchemaHash)} AND completed_at IS NOT NULL) AND (SELECT count(*) FROM sqlite_schema WHERE ${COPY_SCHEMA_OBJECT_FILTER} AND name<>'app_copy_freeze')=${m.targetSchema.length}`;
 const statements=[
  `INSERT INTO _d1_copy_freeze_history(operation_id,manifest_hash,generation) VALUES(${op},${mh},${gen})`,
  controlSql,
  `INSERT INTO app_copy_freeze VALUES(1,${op},${mh},${gen},${src},${ns},${snap},${cat},${literal(m.authManifestHash)},${literal(m.targetSchemaHash)},CASE WHEN ${ready} THEN 1 ELSE 0 END)`,
  ...p.guards.map(g=>g.sql),
 ];
 const gate=`SELECT CASE WHEN EXISTS(SELECT 1 FROM app_copy_freeze WHERE id=1 AND operation_id=${op} AND manifest_hash=${mh} AND verified=1) THEN 1 ELSE json('copy freeze files applied out of order') END AS gate`;
 const files=packFiles('freeze',statements,{gate:[gate],maxFileBytes,headline:`operation ${p.operationId}, manifest ${m.hash}`});
 return{operationId:p.operationId,manifestHash:m.hash,frozenSchemaHash:p.frozenSchema.hash,guards:p.guards.length,guardedTables:p.guardedTables.length,files};
}
/**
 * Ordered release files. Idempotent drops, so a released or partly applied freeze
 * of this operation is removed too, but never another operation's freeze.
 *
 * Guard trigger names derive from table and event only, so every freeze reuses
 * them: knowing the operation (permanent history) is not enough, or an old release
 * file applied during a newer freeze would drop it. Every file therefore opens,
 * before any drop, with a guard that refuses while a control row of a different
 * operation exists. The control table is absent after a release (or was never
 * created), so it is first created empty if missing, to be readable; the file's
 * final DROP removes it again. The provider CLI applies a file atomically (local:
 * one D1 batch; remote: the import API restores the database when a file fails),
 * and because the guard precedes every drop a refusal also changes nothing when
 * statements are applied one at a time.
 */
export function copyReleaseSqlFiles(catalog,input,{operationId,maxFileBytes=COPY_FREEZE_FILE_BYTES}={}){
 const p=copyFreezePlan(catalog,input,{operationId}),m=p.manifest,[op,mh,gen]=[p.operationId,m.hash,m.pins.generation].map(literal);
 const guard=[
  `SELECT CASE WHEN EXISTS(SELECT 1 FROM _d1_copy_freeze_history WHERE operation_id=${op} AND manifest_hash=${mh} AND generation=${gen}) THEN 1 ELSE json('copy freeze release refused: unknown operation') END AS released`,
  controlSql.replace(/^CREATE TABLE /,'CREATE TABLE IF NOT EXISTS '),
  `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_copy_freeze WHERE operation_id<>${op} OR manifest_hash<>${mh} OR generation<>${gen}) THEN 1 ELSE json('copy freeze release refused: another operation is active') END AS released`,
 ];
 const statements=[...guard,...p.guards.map(g=>'DROP TRIGGER IF EXISTS '+q(g.name)),'DROP TABLE IF EXISTS app_copy_freeze'];
 const files=packFiles('release',statements,{gate:guard,maxFileBytes,headline:`operation ${p.operationId}, manifest ${m.hash}`});
 return{operationId:p.operationId,manifestHash:m.hash,baselineSchemaHash:m.targetSchemaHash,files};
}
