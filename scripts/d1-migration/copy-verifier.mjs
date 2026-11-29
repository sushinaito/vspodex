/**
 * Read-only, finite, streaming copy verification. No retries, provider
 * discovery or activation.
 *
 * Pages are read one at a time from the caller's page source, checked against
 * the manifest's page references, turned into exact-value statements and sent
 * in bounded read-only groups; their rows are released before the next page.
 * Memory is bounded by the largest page plus the pending-group budget.
 */
import {createContract,restoreRows} from './transfer.mjs';
import {copyHash,copyBytes,normalizeCopyAuthManifest,normalizeCopyOrphans,schemaFingerprint,validateCopyManifest,createTableStream,COPY_SCHEMA_OBJECT_FILTER} from './copy-manifest.mjs';
import {authIdentityChildTables} from './auth-identity-schema.mjs';
import {songSearchImportVerificationSql} from '../../packages/db/src/d1/song-search-core.mjs';
import {prepareSongSearch} from './song-search-schema.mjs';
import {prepareApplicationSearchVerification,prepareApplicationSearchTotals} from './search-verification.mjs';
import {SEARCH_FIELDS} from '../../apps/web/lib/search/native-index-maintenance.mjs';
const q=s=>'"'+s.replaceAll('"','""')+'"';
/** Defaults fit the private transport: 100 statements and 1 MiB per request, responses well under 4 MiB. */
export const COPY_VERIFY_LIMITS=Object.freeze({requestBytes:1048576,resultBytes:3*1048576,statements:100,pendingBytes:8*1048576,maxRequestBytes:4*1048576,maxResultBytes:8388608,maxStatements:1000,timeoutMs:30000,readRetries:2,retryDelayMs:1000});
const SLICE_BYTES=262144,RECEIPT_GROUP=256;
const same=(a,b)=>copyHash(a)===copyHash(b);
function receipt(result){if(result?.success!==true||!Array.isArray(result.results)||!result.meta||['rows_read','rows_written','size_after'].some(k=>!Number.isSafeInteger(result.meta[k])||result.meta[k]<0)||result.meta.rows_written!==0)throw Error('Invalid read-only copy D1 receipt; no retry');return{rowsRead:result.meta.rows_read,rowsWritten:0,sizeAfter:result.meta.size_after};}
function packed(sql,cap){return `WITH data AS MATERIALIZED(${sql}),packed AS(SELECT count(*) n,coalesce(json_group_array(json(record)),'[]') wire FROM data) SELECT n,length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=${cap} THEN wire END wire FROM packed`;}
// Application objects only: SQLite's own and the provider's internal tables (COPY_SCHEMA_OBJECT_FILTER) are left out.
const schemaSql=packed(`SELECT json_object('type',type,'name',name,'tbl_name',tbl_name,'sql',sql) record FROM sqlite_schema WHERE ${COPY_SCHEMA_OBJECT_FILTER} ORDER BY type,name LIMIT 2001`,2*1024*1024);
function unpack(result,maxRows,maxBytes){const r=result.results;if(r.length!==1||!Number.isSafeInteger(r[0]?.n)||r[0].n<0||r[0].n>maxRows||!Number.isSafeInteger(r[0]?.bytes)||r[0].bytes<2||r[0].bytes>maxBytes||typeof r[0].wire!=='string'||Buffer.byteLength(r[0].wire)!==r[0].bytes)throw Error('Invalid/oversized copy result receipt');const rows=JSON.parse(r[0].wire);if(!Array.isArray(rows)||rows.length!==r[0].n)throw Error('Invalid packed copy receipt');return rows;}
/** One bounded row: whether any target foreign key is violated, never which rows. Read-only. */
export const COPY_FOREIGN_KEY_CHECK_SQL='SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check) invalid';
/**
 * A D1 call that produced no reply: it threw (transport, timeout, database error) or met its deadline. It is not a
 * judgement about the target. The message is the cause's, so callers that match on it see no difference.
 */
export class CopyCallError extends Error{constructor(cause){super(cause instanceof Error?cause.message:String(cause),{cause});this.name='CopyCallError';this.code='COPY_D1_CALL_FAILED';}}
export const isCopyCallError=error=>error instanceof CopyCallError;
/**
 * Runs one D1 call under a deadline. A call without a reply rejects with CopyCallError; an abort rejects with the abort reason.
 * The deadline timer is referenced on purpose: an awaited path depends on it, and a call that never settles and holds no
 * handle must be reported at its deadline, not end the process (Node exits 13 on an unsettled top-level await). It is
 * always cleared in `finally`, so it never delays an exit.
 */
export async function copyDeadline(run,signal,ms){signal?.throwIfAborted();let timer,abort;try{return await Promise.race([Promise.resolve().then(()=>{signal?.throwIfAborted();return run();}).catch(error=>{throw signal?.aborted?signal.reason??error:new CopyCallError(error);}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new CopyCallError(Error('Copy D1 call deadline; outcome unknown'))),ms);if(signal){abort=()=>reject(signal.reason??Error('Copy verification aborted; no retry'));signal.addEventListener('abort',abort,{once:true});}})]);}finally{clearTimeout(timer);if(abort)signal.removeEventListener('abort',abort);}}
/** A referenced, abort-aware wait: the process stays alive for it, and an abort ends it with the abort's reason. */
function copyDelay(ms,signal){
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  let abort;const timer=setTimeout(()=>{if(abort)signal.removeEventListener('abort',abort);resolve();},ms);
  if(signal){abort=()=>{clearTimeout(timer);reject(signal.reason??Error('Copy verification aborted; no retry'));};signal.addEventListener('abort',abort,{once:true});}
 });
}
/**
 * Repeats a READ-ONLY step whose call produced no reply, a bounded number of times. Only the proof uses it: its
 * statements write nothing (every receipt must report zero rows written) and the freeze blocks other writers, so a lost
 * reply leaves no unknown commit; the never-retry rule exists for writes. A reply that arrived is never asked again,
 * whatever it says, and an abort is not repeated. `counter.readRetries` counts the repeats. Exported for its test.
 */
export async function copyReadAgain(step,{retries,delayMs,signal,counter}){
 for(let attempt=0;;attempt++){
  try{return await step();}
  catch(error){
   if(!isCopyCallError(error)||signal?.aborted||attempt>=retries)throw error;
   counter.readRetries++;
   // The wait is awaited by the caller's whole outcome path: it must keep the process alive (never unref) and end on abort.
   if(delayMs>0)await copyDelay(delayMs*(attempt+1),signal);
   signal?.throwIfAborted();
  }
 }
}
export async function readTargetSchema(db,{signal}={}){const r=await copyDeadline(()=>db.prepare(schemaSql).all(),signal,COPY_VERIFY_LIMITS.timeoutMs);signal?.throwIfAborted();const usage=receipt(r),schema=unpack(r,2000,2*1024*1024),fingerprint=schemaFingerprint(schema);return{...fingerprint,...usage,calls:1,requestBytes:copyBytes({sql:schemaSql})+4096,resultBytes:copyBytes(r)};}

/**
 * Groups read-only statements under the statement, request, result and memory
 * budgets. Atomic mode (no freeze) admits exactly one batch or refuses before
 * dispatch; frozen mode dispatches each full group and runs its checks.
 */
function createBatcher(db,{atomic,maxStatements,maxRequestBytes,maxResultBytes,maxPendingBytes,signal,again}){
 const totals={calls:0,statements:0,requestBytes:0,resultBytes:0,rowsRead:0,sizeAfter:null},BASE=Buffer.byteLength('{"batch":[]}')+4096;
 let group=[],requestBytes=BASE,resultBytes=0,pending=0;
 async function flush(){
  if(!group.length)return;
  const items=group,bytes=requestBytes;group=[];requestBytes=BASE;resultBytes=0;pending=0;
  // Only a call without a reply is repeated; the reply itself is validated and checked once, below.
  const results=await again(()=>copyDeadline(()=>db.batch(items.map(s=>db.prepare(s.sql).bind(...s.params))),signal,COPY_VERIFY_LIMITS.timeoutMs));signal?.throwIfAborted();
  if(!Array.isArray(results)||results.length!==items.length||copyBytes(results)>maxResultBytes)throw Error('Incomplete/oversized copy D1 receipt; no retry');
  totals.calls++;totals.statements+=items.length;totals.requestBytes+=bytes;totals.resultBytes+=copyBytes(results);
  const usage=results.map(receipt);for(const u of usage)totals.rowsRead+=u.rowsRead;totals.sizeAfter=usage.at(-1).sizeAfter;
  if(!Number.isSafeInteger(totals.rowsRead))throw Error('Copy verification usage overflow');
  for(let i=0;i<items.length;i++)items[i].check(results[i]);
 }
 return{
  totals,flush,
  /** `budget` is the statement's result budget; `weight` is what it keeps in memory until checked. */
  async add(sql,params,budget,check,weight=0){
   signal?.throwIfAborted();
   if(Buffer.byteLength(sql)>100000||params.length>100)throw Error('Copy SQL/parameter bound');
   const size=Buffer.byteLength(JSON.stringify({sql,params}))+1,result=budget+1024;
   if(BASE+size>maxRequestBytes||result>maxResultBytes)throw Error('Single copy statement bound exceeded');
   if(group.length+1>maxStatements||requestBytes+size>maxRequestBytes||resultBytes+result>maxResultBytes||pending+weight>maxPendingBytes){
    if(atomic)throw Error('Atomic copy verification bound exceeded; persistent target write fence required');
    await flush();
   }
   group.push({sql,params,check});requestBytes+=size;resultBytes+=result;pending+=weight;
  },
 };
}
/** Build statements over row slices, halving a slice whose statement is over `limit` bytes. `build` returns null when a slice is too large to build. */
function* prepared(rows,build,limit){
 if(!rows.length)return;
 const built=build(rows);
 if(built!==null&&(rows.length===1||built.bytes<=limit)){yield built;return;}
 if(rows.length===1)throw Error('Copy verification statement bound for one row');
 const middle=Math.ceil(rows.length/2);yield* prepared(rows.slice(0,middle),build,limit);yield* prepared(rows.slice(middle),build,limit);
}

/*
 * The shared page check proves each expected term with a count over the
 * fts5vocab instance table. That table can only filter by term, so every lookup
 * scans all instances of the term in the whole corpus: the cost grows with the
 * square of the corpus (measured: 52.8 million rows read for 3,400 searchable
 * rows, 5.26 billion for a 264 MB copy). The same proof through the index:
 * a MATCH restricted to the document's rowid. Each expected term is distinct
 * within its document and the posting texts are compared exactly, so "present"
 * equals "exactly one instance"; a duplicated instance anywhere still fails
 * the global instance totals checked at the end.
 */
const INSTANCE_COUNT="EXISTS(SELECT 1 FROM json_each(e.terms)t WHERE(SELECT count(*)FROM app_search_instances i WHERE i.term=t.value AND i.doc=d.id)<>1)";
const INDEXED_PRESENCE="EXISTS(SELECT 1 FROM json_each(e.terms)t WHERE NOT EXISTS(SELECT 1 FROM app_search_posting WHERE app_search_posting MATCH('\"'||t.value||'\"') AND rowid=d.id))";
function applicationSearchCheck(key,rows){
 const built=prepareApplicationSearchVerification(key,rows);
 if(built.sql.split(INSTANCE_COUNT).length!==2)throw Error('Application search verification SQL changed; review the indexed page check in copy-verifier.mjs');
 const sql=built.sql.replace(INSTANCE_COUNT,INDEXED_PRESENCE),requestBytes=Buffer.byteLength(JSON.stringify({sql,params:built.params}));
 return{...built,sql,requestBytes};
}

/**
 * `pages(key)` yields `{page, reference}` for the table in order: the source page
 * (`{after, limit, maxBytes, result}`) and its manifest page reference.
 */
export async function verifyCopy(db,catalog,input,{pages,maxRequestBytes=COPY_VERIFY_LIMITS.requestBytes,maxResultBytes=COPY_VERIFY_LIMITS.resultBytes,maxStatements=COPY_VERIFY_LIMITS.statements,maxPendingBytes=COPY_VERIFY_LIMITS.pendingBytes,signal,freeze,orphans,readRetries=COPY_VERIFY_LIMITS.readRetries,retryDelayMs=COPY_VERIFY_LIMITS.retryDelayMs}={}){
 signal?.throwIfAborted();
 for(const[n,max]of[[maxRequestBytes,COPY_VERIFY_LIMITS.maxRequestBytes],[maxResultBytes,COPY_VERIFY_LIMITS.maxResultBytes],[maxStatements,COPY_VERIFY_LIMITS.maxStatements],[maxPendingBytes,64*1048576]])if(!Number.isSafeInteger(n)||n<1||n>max)throw Error('Invalid copy verification bound');
 if(!Number.isSafeInteger(readRetries)||readRetries<0||readRetries>COPY_VERIFY_LIMITS.readRetries||!Number.isSafeInteger(retryDelayMs)||retryDelayMs<0||retryDelayMs>10000)throw Error('Invalid copy verification retry bound');
 // Every call below is read-only: a call without a reply may be repeated, a reply is judged once.
 const counter={readRetries:0},again=step=>copyReadAgain(step,{retries:readRetries,delayMs:retryDelayMs,signal,counter});
 if(typeof pages!=='function')throw Error('Copy verification needs the exported page source');
 const manifest=validateCopyManifest(catalog,input),contract=createContract(catalog),pins=manifest.pins,pending=[];
 let freezeModule,freezePlan,firstFreeze;
 if(freeze){freezeModule=await import('./copy-freeze.mjs');freezePlan=freezeModule.copyFreezePlan(catalog,manifest,{operationId:freeze.operationId});}
 const batch=createBatcher(db,{atomic:!freeze,maxStatements,maxRequestBytes,maxResultBytes,maxPendingBytes,signal,again});
 if(freeze){firstFreeze=await again(()=>freezeModule.inspectCopyFreeze(db,catalog,manifest,{operationId:freeze.operationId,signal}));if(firstFreeze.status!=='frozen')throw Error('Copy freeze is not active');}

 await batch.add(schemaSql,[],2*copyBytes(freezePlan?.frozenSchema.schema??manifest.targetSchema)+4096,r=>{if(schemaFingerprint(unpack(r,2000,2*1024*1024)).hash!==(freezePlan?.frozenSchema.hash??manifest.targetSchemaHash))throw Error('Target schema fingerprint mismatch');});
 const controlSql=packed(`SELECT json_object('sourceId',source_id,'namespace',namespace,'generation',generation,'snapshotId',snapshot_id,'catalogHash',catalog_hash,'manifest',manifest,'phase',phase) record FROM app_auth_sync_control WHERE id=1`,524288);
 await batch.add(controlSql,[],2*copyBytes(manifest.authManifest)+4096,r=>{const rows=unpack(r,1,524288),c=rows[0];if(!c||['sourceId','namespace','generation','snapshotId','catalogHash'].some(k=>c[k]!==pins[k])||c.phase!=='identity-ready'||typeof c.manifest!=='string'||copyHash(normalizeCopyAuthManifest(JSON.parse(c.manifest)))!==manifest.authManifestHash)throw Error('Target Auth generation/seed prerequisite mismatch; identity-ready alone is not copy proof');});
 // The identity must be bound to this manifest's import-time schema: rows of an import that ran under another schema
 // (an older tool version, every trigger present) are not provable, whatever their values are.
 await batch.add('SELECT snapshot_id,catalog_hash,import_schema_hash,completed_at FROM _d1_import_state WHERE id=1',[],512,r=>{if(r.results.length!==1||r.results[0].snapshot_id!==pins.snapshotId||r.results[0].catalog_hash!==pins.catalogHash||r.results[0].import_schema_hash!==manifest.importSchemaHash||typeof r.results[0].completed_at!=='string')throw Error('Target import identity mismatch');});
 // Every receipt must carry the binding too: one written by another importer (without it) is not this import's.
 await batch.add('SELECT (SELECT count(*) FROM(SELECT 1 FROM _d1_import_chunk LIMIT '+(manifest.chunkCount+1)+')) n,(SELECT count(*) FROM _d1_import_chunk WHERE import_schema_hash IS NOT ?) unbound',[manifest.importSchemaHash],128,r=>{if(r.results.length!==1||r.results[0].n!==manifest.chunkCount)throw Error('Extra/missing import receipts');if(r.results[0].unbound!==0)throw Error('Target import receipts without this import binding');});
 // Historical orphans (owner decision 2026-10-01): the private list must be the one the manifest counted
 // and hashed; each Auth UUID carries a terminal barrier, and neither it nor its profile or any account row
 // exists in the target. Checked before the row counts so this failure is the one reported.
 const exclusions=manifest.orphans;
 if(exclusions.excludedProfiles&&orphans===undefined)throw Error('Copy verification needs the private historical-orphan list');
 const orphanList=normalizeCopyOrphans(orphans??[],manifest.authManifest.identities);
 if(orphanList.length!==exclusions.excludedProfiles||copyHash(orphanList)!==exclusions.setHash)throw Error('Historical orphan list does not match the manifest');
 if(orphanList.length){
  const authIds=JSON.stringify(orphanList.map(x=>x.authId)),profileIds=JSON.stringify(orphanList.map(x=>x.profileId)),present=(table,column)=>`(SELECT count(*) FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM ${table} x WHERE x.${column}=j.value))`;
  const sql=`SELECT ${present('app_auth_identity_tombstone','auth_id')} tombstones,${present('app_auth_identity','id')} identities,${present('public__user_profile','supabase_user_id')} profiles_by_auth,${present('public__user_profile','id')} profiles,${authIdentityChildTables.map(t=>present('public__'+t,'user_id')).join('+')} account_rows`;
  await batch.add(sql,[authIds,authIds,authIds,profileIds,...authIdentityChildTables.map(()=>profileIds)],256,r=>{const row=r.results[0];if(r.results.length!==1||row.tombstones!==orphanList.length)throw Error('Historical orphan Auth UUID without its terminal barrier in the target');if(row.identities!==0||row.profiles_by_auth!==0||row.profiles!==0||row.account_rows!==0)throw Error('Historical orphan account is present in the target (identity, profile or account rows)');});
 }

 const searchTables=new Set(SEARCH_FIELDS.map(f=>'public.'+f.table)),search={documents:0,literalTokens:0,trigramTokens:0,counts:new Map()};
 const wantSong=manifest.requiredAuxiliary.includes('song-search')&&contract.tables.some(t=>t.key==='public.song'),wantSearch=manifest.requiredAuxiliary.includes('application-search');
 let songTokens=0;
 for(const summary of manifest.tables){
  const table=contract.tables.find(t=>t.key===summary.key),key=summary.key;
  await batch.add(`SELECT count(*) n FROM(SELECT 1 FROM ${q(table.target)} LIMIT ${summary.rowCount+1})`,[],128,r=>{if(r.results.length!==1||r.results[0].n!==summary.rowCount)throw Error('Target row count mismatch: '+key);});
  await batch.add('SELECT count(*) n FROM(SELECT 1 FROM _d1_import_chunk WHERE table_name=? LIMIT '+(summary.chunkCount+1)+')',[key],128,r=>{if(r.results.length!==1||r.results[0].n!==summary.chunkCount)throw Error('Target chunk receipt count mismatch: '+key);});
  const stream=createTableStream(catalog,{pins,key,maxChunkBytes:summary.maxChunkBytes,expected:summary});
  let receipts=[];
  const flushReceipts=async()=>{
   if(!receipts.length)return;
   const expected=receipts,cap=Math.max(expected.length*320+128,1024);receipts=[];
   const sql=packed("SELECT json_object('sequence',sequence,'chunk_hash',chunk_hash,'previous_hash',previous_hash,'row_count',row_count,'admitted',admitted) record FROM _d1_import_chunk WHERE table_name=? AND sequence BETWEEN ? AND ? ORDER BY sequence LIMIT "+(expected.length+1),cap);
   await batch.add(sql,[key,expected[0].sequence,expected.at(-1).sequence],cap,r=>{if(!same(unpack(r,expected.length,cap),expected))throw Error('Target chunk receipt chain mismatch: '+key);},copyBytes(expected));
  };
  for await(const item of pages(key)){
   const{chunk}=stream.accept(item.page,item.reference);
   if(!chunk)continue;
   receipts.push({sequence:chunk.sequence,chunk_hash:chunk.hash,previous_hash:chunk.previousHash,row_count:chunk.rowCount,admitted:1});
   if(receipts.length>=RECEIPT_GROUP)await flushReceipts();
   // Exact typed values, one bounded key slice per statement; the expected rows are dropped once checked.
   const primary=table.primaryKey.map(k=>table.columns.findIndex(c=>c.name===k));
   const match=table.primaryKey.map((k,i)=>{const c=table.columns.find(x=>x.name===k),rhs=`json_extract(w.value,'$[${i}]')`;return`t.${q(k)}=${c.type==='bigint'?`CAST(${rhs} AS INTEGER)`:rhs}`;}).join(' AND ');
   const projection=table.columns.map(c=>c.type==='bigint'?`CAST(t.${q(c.name)} AS TEXT)`:`t.${q(c.name)}`).join(',');
   for(const slice of prepared(chunk.rows,rows=>({rows,bytes:copyBytes(rows)}),SLICE_BYTES)){
    const rows=slice.rows,cap=Math.min(1900000,Math.max(slice.bytes*2+4096,8192)),keys=rows.map(row=>primary.map(i=>row[i]));
    const sql=packed(`SELECT json_array(${projection}) record FROM json_each(?) w JOIN ${q(table.target)} t ON ${match} ORDER BY CAST(w.key AS INTEGER)`,cap);
    await batch.add(sql,[JSON.stringify(keys)],cap,r=>{const actual=unpack(r,rows.length,cap);if(!same(restoreRows(contract,key,actual),restoreRows(contract,key,rows)))throw Error('Exact target values mismatch: '+key+' chunk '+chunk.sequence);},slice.bytes);
   }
   if(wantSong&&key==='public.song'){
    const ids=table.columns.findIndex(c=>c.name==='id'),titles=table.columns.findIndex(c=>c.name==='canonical_title');
    for(const song of prepared(chunk.rows,rows=>{const built=prepareSongSearch(rows.map(row=>({id:row[ids],title:row[titles]})));return{...built,bytes:Buffer.byteLength(built.payload)};},SLICE_BYTES)){
     songTokens+=song.tokenCount;
     await batch.add(songSearchImportVerificationSql,[song.payload],128,r=>{if(r.results.length!==1||r.results[0].verified!==1)throw Error('Song derived index mismatch');},song.bytes);
    }
   }
   if(wantSearch&&searchTables.has(key)){
    const columns=contract.tables.find(t=>t.key===key).columns;
    const objects=restoreRows(contract,key,chunk.rows).map(row=>Object.fromEntries(Object.entries(row).map(([name,value])=>[name,columns.find(c=>c.name===name).type.endsWith('[]')&&value!==null?JSON.parse(value).items:value])));
    const build=rows=>{try{const built=applicationSearchCheck(key,rows);return{...built,bytes:built.requestBytes};}catch(error){if(rows.length>1&&/exceeds/.test(error.message))return null;throw error;}};
    for(const check of prepared(objects,build,2*SLICE_BYTES)){
     for(const k of['documents','literalTokens','trigramTokens'])search[k]+=check[k];
     for(const c of check.counts){const id=c.kind+':'+c.trigramCount;search.counts.set(id,{...c,n:(search.counts.get(id)?.n??0)+c.n});}
     await batch.add(check.sql,check.params,128,r=>{if(r.results.length!==1||r.results[0].verified!==1)throw Error('Application search derived index mismatch: '+key);},check.requestBytes);
    }
   }
  }
  await flushReceipts();
  stream.finish();
 }
 for(const kind of manifest.requiredAuxiliary){
  if(kind==='song-search'&&wantSong){
   const songs=manifest.tables.find(t=>t.key==='public.song'),tokens=songTokens;
   await batch.add('SELECT (SELECT count(*) FROM app_song_search_document) documents,(SELECT count(*) FROM app_song_search_trigram) tokens',[],128,r=>{if(r.results.length!==1||r.results[0].documents!==songs.rowCount||r.results[0].tokens!==tokens)throw Error('Extra/missing song derived rows');});
  }else if(kind==='stream-revisions'&&contract.tables.some(t=>t.key==='public.stream')){
   const n=manifest.tables.find(t=>t.key==='public.stream').rowCount;
   await batch.add(`SELECT (SELECT count(*) FROM public__stream s LEFT JOIN app_reverse_text r ON r.stream_id=s.id LEFT JOIN app_correction_revision c ON c.stream_id=s.id WHERE r.revision IS NULL OR length(r.revision)<>36 OR c.host_revision IS NULL OR length(c.host_revision)<>32) missing,(SELECT count(*) FROM app_reverse_text) reverse_count,(SELECT count(*) FROM app_correction_revision) correction_count`,[],128,r=>{const row=r.results[0];if(r.results.length!==1||row.missing!==0||row.reverse_count!==n||row.correction_count!==n)throw Error('Stream derived revision mismatch');});
  }else if(kind==='application-search'){
   const expected={documents:search.documents,literalTokens:search.literalTokens,trigramTokens:search.trigramTokens,counts:[...search.counts.values()].sort((a,b)=>a.kind-b.kind||a.trigramCount-b.trigramCount)},total=prepareApplicationSearchTotals(expected);
   await batch.add(total.sql,total.params,2*copyBytes(expected.counts)+4096,r=>{const row=r.results[0];if(r.results.length!==1||row.clean!==1||row.documents!==expected.documents||row.postings!==expected.documents||row.literalTokens!==expected.literalTokens||row.trigramTokens!==expected.trigramTokens||typeof row.counts!=='string'||!same(JSON.parse(row.counts),expected.counts))throw Error('Application search global derived totals mismatch');});
  }else pending.push('auxiliary:'+kind);
 }
 await batch.add(COPY_FOREIGN_KEY_CHECK_SQL,[],128,r=>{if(r.results.length!==1||r.results[0].invalid!==0)throw Error('Target foreign-key violation');});
 await batch.flush();

 // Whatever was repeated on the way, the freeze is proven again here: a proof under a changed or released freeze fails.
 const lastFreeze=freeze?await again(()=>freezeModule.inspectCopyFreeze(db,catalog,manifest,{operationId:freeze.operationId,signal})):null;
 if(lastFreeze&&lastFreeze.status!=='frozen')throw Error('Copy freeze released during verification');
 const t=batch.totals,rowsRead=t.rowsRead+(firstFreeze?.rowsRead??0)+(lastFreeze?.rowsRead??0);if(!Number.isSafeInteger(rowsRead))throw Error('Copy verification usage overflow');
 const core={version:2,status:pending.length?'incomplete':'application-copy-verified',manifestHash:manifest.hash,catalogHash:pins.catalogHash,snapshotId:pins.snapshotId,generation:pins.generation,authManifestHash:manifest.authManifestHash,targetSchemaHash:manifest.targetSchemaHash,applicationRows:manifest.rowCount,applicationTables:manifest.tables.length,pagesVerified:manifest.pageCount,excludedProfiles:exclusions.excludedProfiles,tombstonedAuthIds:exclusions.tombstonedAuthIds,consistency:freeze?'persistent-write-freeze':'atomic-read-batch',...(freeze?{freezeOperationId:freeze.operationId}:{}),identityReadyIsCopyProof:false,activationAuthorized:false,pending,readRetries:counter.readRetries,calls:t.calls+(firstFreeze?.calls??0)+(lastFreeze?.calls??0),statements:t.statements,requestBytes:t.requestBytes+(firstFreeze?.requestBytes??0)+(lastFreeze?.requestBytes??0),resultBytes:t.resultBytes+(firstFreeze?.resultBytes??0)+(lastFreeze?.resultBytes??0),rowsRead,rowsWritten:0,sizeAfter:lastFreeze?.sizeAfter??t.sizeAfter};
 return{...core,hash:copyHash(core)};
}
