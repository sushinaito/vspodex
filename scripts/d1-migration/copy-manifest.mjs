/**
 * Pure local manifest construction; this module has no environment or network access.
 *
 * Version 6 holds no row data (version 2 plus the historical-orphan counts, plus the names of the triggers that
 * are absent while rows are imported and the hash of that import-time schema). Versions 5 and 6 differ from 4 only in
 * the target schema they pin (receipts guarded by the database, a completion record); 6 marks manifests whose pinned
 * protocol objects were compared with the generated ones when built (a version-5 target mode did not compare them).
 * Each bump makes older checkouts refuse new manifests outright and this one refuse theirs. Each source page is referenced by its hash, row
 * and byte counts and its links in the page and chunk hash chains. Those
 * references stream past a per-table running hash, so building, importing and
 * verifying a copy need memory for one page at a time, whatever the copy size.
 */
import {createHash} from 'node:crypto';
import {createContract,createExportQuery,prepareChunk} from './transfer.mjs';
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
export function copyCanonical(x){if(Array.isArray(x))return'['+x.map(copyCanonical).join(',')+']';if(object(x))return'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+copyCanonical(x[k])).join(',')+'}';const s=JSON.stringify(x);if(s===undefined||typeof x==='number'&&!Number.isFinite(x))throw Error('Invalid copy manifest value');return s;}
export const copyHash=x=>createHash('sha256').update(copyCanonical(x)).digest('hex');
export const normalizeCopyAuthManifest=value=>({...value,previousGeneration:value.previousGeneration??null,identities:[...value.identities].sort(),events:[...value.events].sort((a,b)=>a.eventId.localeCompare(b.eventId))});
export const copyBytes=x=>Buffer.byteLength(typeof x==='string'?x:copyCanonical(x));
/**
 * Historical orphans (owner decision 2026-10-01: treated as deleted). The list of
 * {authId, profileId} pairs is private: it lives in one snapshot artifact. The
 * manifest and the verification result carry only counts and this set hash.
 */
export function normalizeCopyOrphans(list,identities=[]){
 if(!Array.isArray(list)||list.length>1000)throw Error('Invalid historical orphan list');
 const confirmed=new Set(identities),auth=new Set(),profiles=new Set();
 const out=list.map(x=>{exact(x,['authId','profileId'],'historical orphan');if(!UUID.test(x.authId)||!UUID.test(x.profileId)||confirmed.has(x.authId)||auth.has(x.authId)||profiles.has(x.profileId))throw Error('Invalid historical orphan');auth.add(x.authId);profiles.add(x.profileId);return{authId:x.authId,profileId:x.profileId};});
 return out.sort((a,b)=>a.authId.localeCompare(b.authId));
}
export function copyOrphanSummary(list,identities=[]){const normalized=normalizeCopyOrphans(list,identities);return{excludedProfiles:normalized.length,tombstonedAuthIds:normalized.length,setHash:copyHash(normalized)};}
export const EMPTY_COPY_ORPHANS=Object.freeze({excludedProfiles:0,tombstonedAuthIds:0,setHash:copyHash([])});
function validateOrphanSummary(x){exact(x,['excludedProfiles','tombstonedAuthIds','setHash'],'historical orphan summary');bounded(x.excludedProfiles,1000,'excluded profiles',0);if(x.tombstonedAuthIds!==x.excludedProfiles||!HASH.test(x.setHash)||(x.excludedProfiles===0&&x.setHash!==EMPTY_COPY_ORPHANS.setHash))throw Error('Invalid historical orphan summary');return{excludedProfiles:x.excludedProfiles,tombstonedAuthIds:x.tombstonedAuthIds,setHash:x.setHash};}
const equal=(a,b)=>copyCanonical(a)===copyCanonical(b);
const exact=(x,keys,label)=>{if(!object(x)||!equal(Object.keys(x).sort(),[...keys].sort()))throw Error('Invalid '+label+' fields');};
function bounded(n,max,label,min=1){if(!Number.isSafeInteger(n)||n<min||n>max)throw Error('Invalid '+label+' bound');return n;}
/** Whole-copy bounds. Nothing is held per row or per page, so these are sanity limits, not memory limits. */
export const COPY_MANIFEST_LIMITS=Object.freeze({rows:100_000_000,sourceBytes:16*1024**3,commandBytes:64*1024**3,pages:10_000_000,tablePages:1_000_000});

export function dependencyOrder(catalog){
 const contract=createContract(catalog),keys=new Set(contract.tables.map(t=>t.key)),remaining=new Map(),external=[];
 for(const t of contract.tables){const source=catalog.tables.find(s=>s.schema+'.'+s.name===t.key),deps=new Set();for(const f of source.constraints.filter(c=>c.kind==='f')){const parent=f.refSchema+'.'+f.refTable;if(keys.has(parent))deps.add(parent);else if(parent==='auth.users')external.push({table:t.key,parent});else throw Error('Unknown external copy dependency: '+parent);}remaining.set(t.key,deps);}
 const tables=[],layers=[];while(remaining.size){const layer=[...remaining].filter(([,deps])=>deps.size===0).map(([k])=>k).sort();if(!layer.length)throw Error('Application foreign-key cycle requires an explicit import strategy');layers.push(layer);tables.push(...layer);for(const k of layer)remaining.delete(k);for(const deps of remaining.values())for(const k of layer)deps.delete(k);}
 return{tables,layers,external:external.sort((a,b)=>a.table.localeCompare(b.table))};
}
/**
 * Cloudflare keeps tables of its own inside a D1 database (hosted: `_cf_KV`; local workerd:
 * `_cf_METADATA`) and refuses application SQL that names one. They are not application schema: a
 * target schema read leaves them out, and they are never fingerprinted, pinned or counted (first
 * hosted rehearsal, 2026-10-02: they made a locally pinned schema differ from every hosted target).
 * The SQL filter is exact on purpose: substr, not LIKE, where `_` is a wildcard. Every statement
 * that reads or counts the target's schema objects uses it.
 */
export const COPY_SCHEMA_OBJECT_FILTER="name NOT LIKE 'sqlite_%' AND substr(name,1,4)<>'_cf_' AND substr(tbl_name,1,4)<>'_cf_'";
export const isProviderInternalObject=s=>s.name.startsWith('_cf_')||s.tbl_name.startsWith('_cf_');
const INTERNAL_DDL=/^\s*(?:CREATE\b[^(]*?\b(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[\w"`\[\]]+\s*\.\s*)?["`\[']?_cf_|CREATE\b[^(]*?\bON\s+["`\[']?_cf_|ALTER\s+TABLE\b[^(]*?\bRENAME\s+TO\s+["`\[']?_cf_)/i;
/** True for DDL that would create, rename to, or attach an index or trigger to a `_cf_` name (any letter case). */
export const createsProviderInternalObject=sql=>INTERNAL_DDL.test(sql);
export function schemaFingerprint(schema){
 if(!Array.isArray(schema)||schema.length>2000)throw Error('Target schema bound');
 const names=new Set();const sorted=schema.map(s=>{exact(s,['type','name','tbl_name','sql'],'target schema');if(!['table','index','view','trigger'].includes(s.type)||typeof s.name!=='string'||typeof s.tbl_name!=='string'||s.sql!==null&&typeof s.sql!=='string'||names.has(s.type+':'+s.name))throw Error('Invalid target schema');if(isProviderInternalObject(s))throw Error('Provider-internal object in the target schema; it is never fingerprinted');names.add(s.type+':'+s.name);return structuredClone(s);}).sort((a,b)=>a.type.localeCompare(b.type,'en')||a.name.localeCompare(b.name,'en'));
 if(copyBytes(sorted)>2*1024*1024)throw Error('Target schema byte bound');return{schema:sorted,hash:copyHash(sorted)};
}

/**
 * The schema a target shows while rows are imported: the pinned (final) schema without the deferred triggers,
 * which are created after the import (see copy-import-triggers.mjs). Each name must be a pinned trigger.
 */
export function importSchemaFingerprint(targetSchema,deferredTriggers){
 if(!Array.isArray(deferredTriggers)||deferredTriggers.length>500||deferredTriggers.some(n=>typeof n!=='string'||!n)||new Set(deferredTriggers).size!==deferredTriggers.length)throw Error('Invalid deferred trigger list');
 const names=[...deferredTriggers].sort((a,b)=>a.localeCompare(b,'en')),deferred=new Set(names),pinned=new Set(targetSchema.filter(s=>s.type==='trigger').map(s=>s.name));
 if(names.some(n=>!pinned.has(n)))throw Error('Deferred trigger is not in the target schema');
 return{deferredTriggers:names,hash:schemaFingerprint(targetSchema.filter(s=>!(s.type==='trigger'&&deferred.has(s.name)))).hash};
}
function validateBindings(catalog,pins,authManifest){
 const contract=createContract(catalog);
 exact(pins,['sourceId','namespace','generation','snapshotId','catalogHash','sourceSnapshot'],'copy pins');
 if(!UUID.test(pins.sourceId)||!UUID.test(pins.generation)||typeof pins.namespace!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(pins.namespace)||!/^[-a-zA-Z0-9_]{1,100}$/.test(pins.snapshotId??'')||pins.catalogHash!==contract.hash||!/^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(pins.sourceSnapshot??''))throw Error('Invalid copy source/catalog/generation binding');
 if(!object(authManifest)||Object.keys(authManifest).some(k=>!['sourceId','namespace','generation','snapshotId','catalogHash','previousGeneration','identities','events'].includes(k))||['sourceId','namespace','generation','snapshotId','catalogHash'].some(k=>authManifest[k]!==pins[k])||!Array.isArray(authManifest.identities)||!Array.isArray(authManifest.events)||authManifest.identities.length>1000||authManifest.events.length>1000||copyBytes(authManifest)>262144)throw Error('Invalid copy Auth manifest binding');
 if(authManifest.identities.some(x=>!UUID.test(x))||new Set(authManifest.identities).size!==authManifest.identities.length||authManifest.previousGeneration!=null&&(!UUID.test(authManifest.previousGeneration)||authManifest.previousGeneration===pins.generation))throw Error('Invalid copy Auth identities/generation');
 const eventIds=new Set();for(const e of authManifest.events){exact(e,['eventId','authId','createdAt'],'Auth event');if(!UUID.test(e.eventId)||!UUID.test(e.authId)||eventIds.has(e.eventId)||typeof e.createdAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(e.createdAt))throw Error('Invalid copy Auth event');eventIds.add(e.eventId);}
 return{contract,normalizedAuth:normalizeCopyAuthManifest(authManifest)};
}
function requiredAuxiliaryFor(contract,requested){
 const mandatory=[...(contract.tables.some(t=>t.key==='public.song')?['song-search']:[]),...(contract.tables.some(t=>t.key==='public.stream')?['stream-revisions','application-search']:[])];
 if(requested!==undefined&&!Array.isArray(requested))throw Error('Invalid auxiliary copy requirements');
 const required=[...new Set([...mandatory,...(requested??[])])];
 if(required.some(x=>typeof x!=='string'||!/^[-a-z0-9]{1,80}$/.test(x))||new Set(required).size!==required.length)throw Error('Invalid auxiliary copy requirements');
 return required.sort();
}

/**
 * Order of two primary keys where PostgreSQL's order is known without a
 * collation: -1/0/1, or null when a text component makes it undecidable.
 */
function compareKeys(table,a,b){
 for(const [i,name] of table.primaryKey.entries()){
  const c=table.columns.find(x=>x.name===name),x=a[i],y=b[i];
  if(x===y)continue;
  if(['smallint','integer','bigint'].includes(c.type))return BigInt(x)<BigInt(y)?-1:1;
  if(c.type==='boolean')return x==='false'?-1:1;
  if(c.enumValues)return c.enumValues.indexOf(x)<c.enumValues.indexOf(y)?-1:1;
  // Fixed-width lowercase UUIDs, ISO dates and UTC microsecond timestamps sort as bytes.
  if(['uuid','date','timestamp with time zone'].includes(c.type))return x<y?-1:1;
  return null;
 }
 return 0;
}
/** The hash that identifies one source page exactly as the snapshot returned it. */
export const copyPageHash=(table,index,page)=>copyHash({table,index,after:page.after,limit:page.limit,maxBytes:page.maxBytes,result:page.result});

/**
 * Validates one table's pages in order and yields each page's reference and
 * prepared chunk. With `expected`, every reference and the final summary must
 * equal the manifest's, so a changed, missing, extra or reordered page fails.
 */
export function createTableStream(catalog,{pins,key,maxChunkBytes=262144,expected=null}){
 const contract=createContract(catalog),table=contract.tables.find(t=>t.key===key);
 if(!table)throw Error('Unknown copy table: '+key);
 bounded(maxChunkBytes,1900000,'chunk bytes');
 const hasher=createHash('sha256');
 let index=0,after=null,previousPageHash=null,previousChunkHash=null,sequence=0,rows=0,sourceBytes=0,commandBytes=0,terminated=false;
 return{
  accept(page,reference=null){
   if(terminated)throw Error('Source page after the terminal page: '+key);
   if(index>=COPY_MANIFEST_LIMITS.tablePages)throw Error('Copy table page bound: '+key);
   exact(page,['after','limit','maxBytes','result'],'source page');exact(page.result,['rows','bytes','payload'],'source receipt');
   bounded(page.limit,1000,'source rows');bounded(page.maxBytes,1900000,'source bytes');bounded(page.result.rows,page.limit,'source result rows',0);bounded(page.result.bytes,page.maxBytes,'source result bytes');
   if(!equal(after,page.after))throw Error('Source cursor chain mismatch: '+key);
   const payload=page.result.payload;
   if(!Array.isArray(payload)||payload.length!==page.result.rows||page.result.bytes<copyBytes(payload))throw Error('Invalid/withheld source payload: '+key);
   if(page.result.rows===0&&page.result.bytes!==2)throw Error('Missing or misplaced terminal source page: '+key);
   const query=createExportQuery(contract,key,{after,limit:page.limit,maxBytes:page.maxBytes});
   let chunk=null;
   if(page.result.rows){
    chunk=prepareChunk(contract,{snapshotId:pins.snapshotId,catalogHash:pins.catalogHash,table:key,sequence,previousHash:previousChunkHash,rows:payload,maxChunkBytes});
    // Keyset pages never repeat a key: the first row lies beyond the cursor and rows ascend.
    let previous=after;
    for(const row of payload){const current=table.primaryKey.map(k=>row[k]);if(previous!==null&&compareKeys(table,previous,current)!==null&&compareKeys(table,previous,current)>=0)throw Error('Duplicate primary key across source pages: '+key);previous=current;}
    after=table.primaryKey.map(k=>payload.at(-1)[k]);
   }else terminated=true;
   const pageHash=copyPageHash(key,index,page);
   const computed={table:key,index,rows:page.result.rows,bytes:page.result.bytes,pageHash,previousPageHash,queryHash:copyHash(query),sequence:chunk?chunk.sequence:null,chunkHash:chunk?.hash??null,previousChunkHash:chunk?chunk.previousHash:null,commandBytes:chunk?.bytes??0};
   if(reference!==null&&!equal(reference,computed))throw Error('Copy manifest page reference mismatch: '+key+' page '+index);
   hasher.update(copyCanonical(computed)+'\n');
   previousPageHash=pageHash;index++;rows+=page.result.rows;sourceBytes+=page.result.bytes;
   if(chunk){previousChunkHash=chunk.hash;sequence++;commandBytes+=chunk.bytes;}
   return{reference:computed,chunk};
  },
  finish(){
   if(!terminated)throw Error('Missing or misplaced terminal source page: '+key);
   const summary={key,maxChunkBytes,pageCount:index,chunkCount:sequence,rowCount:rows,sourceBytes,commandBytes,headPageHash:previousPageHash,headChunkHash:previousChunkHash,referencesHash:hasher.digest('hex')};
   if(expected!==null&&!equal(summary,expected))throw Error('Copy manifest table summary mismatch: '+key);
   return summary;
  },
 };
}

/**
 * Build the manifest from each table's pages, in any iterable or async iterable.
 * `onReference` receives every page reference in order (for the page index file);
 * pages are never retained.
 */
export async function createCopyManifest(catalog,{pins,authManifest,targetSchema,deferredTriggers=[],tables,requiredAuxiliary,onReference,orphans=EMPTY_COPY_ORPHANS}={}){
 const {contract,normalizedAuth}=validateBindings(catalog,pins,authManifest),order=dependencyOrder(catalog),schema=schemaFingerprint(targetSchema),importSchema=importSchemaFingerprint(schema.schema,deferredTriggers),exclusions=validateOrphanSummary(orphans);
 if(!Array.isArray(tables)||tables.length!==order.tables.length)throw Error('Copy manifest must include every application table');
 const byKey=new Map();for(const t of tables){if(!object(t)||Object.keys(t).some(k=>!['key','pages','maxChunkBytes'].includes(k))||byKey.has(t.key)||!order.tables.includes(t.key))throw Error('Invalid or duplicate copy table');byKey.set(t.key,t);}
 const summaries=[],totals={rowCount:0,sourceBytes:0,commandBytes:0,pageCount:0,chunkCount:0};
 for(const key of order.tables){
  const input=byKey.get(key),stream=createTableStream(catalog,{pins,key,maxChunkBytes:input.maxChunkBytes??262144});
  if(!input.pages||typeof input.pages[Symbol.asyncIterator]!=='function'&&typeof input.pages[Symbol.iterator]!=='function')throw Error('Missing/bounded copy source pages');
  for await(const page of input.pages){const{reference}=stream.accept(page);await onReference?.(reference);}
  const summary=stream.finish();summaries.push(summary);
  for(const k of Object.keys(totals))totals[k]+=summary[k];
  if(totals.rowCount>COPY_MANIFEST_LIMITS.rows||totals.sourceBytes>COPY_MANIFEST_LIMITS.sourceBytes||totals.commandBytes>COPY_MANIFEST_LIMITS.commandBytes||totals.pageCount>COPY_MANIFEST_LIMITS.pages)throw Error('Whole-copy manifest bound');
 }
 const core={version:6,pins:structuredClone(pins),authManifest:structuredClone(normalizedAuth),authManifestHash:copyHash(normalizedAuth),orphans:exclusions,targetSchema:schema.schema,targetSchemaHash:schema.hash,deferredTriggers:importSchema.deferredTriggers,importSchemaHash:importSchema.hash,order,requiredAuxiliary:requiredAuxiliaryFor(contract,requiredAuxiliary),tables:summaries,...totals,referencesHash:copyHash(summaries.map(s=>s.referencesHash))};
 return{...core,hash:copyHash(core)};
}

/**
 * Validates the manifest document itself: bindings, schema fingerprint, table
 * order, summaries, totals and the whole-copy hash. Page content is proven by
 * streaming it through createTableStream with the table summary as `expected`.
 */
export function validateCopyManifest(catalog,manifest){
 try{
  if(!object(manifest)||manifest.version!==6||!HASH.test(manifest.hash??''))throw Error('version');
  const{hash,...core}=manifest;
  exact(core,['version','pins','authManifest','authManifestHash','orphans','targetSchema','targetSchemaHash','deferredTriggers','importSchemaHash','order','requiredAuxiliary','tables','rowCount','sourceBytes','commandBytes','pageCount','chunkCount','referencesHash'],'copy manifest');
  const{contract,normalizedAuth}=validateBindings(catalog,core.pins,core.authManifest);
  if(!equal(normalizedAuth,core.authManifest)||core.authManifestHash!==copyHash(normalizedAuth))throw Error('auth');
  if(!equal(validateOrphanSummary(core.orphans),core.orphans))throw Error('orphans');
  const schema=schemaFingerprint(core.targetSchema);if(!equal(schema.schema,core.targetSchema)||schema.hash!==core.targetSchemaHash)throw Error('schema');
  const importSchema=importSchemaFingerprint(schema.schema,core.deferredTriggers);if(!equal(importSchema.deferredTriggers,core.deferredTriggers)||importSchema.hash!==core.importSchemaHash)throw Error('import schema');
  const order=dependencyOrder(catalog);if(!equal(order,core.order))throw Error('order');
  if(!equal(requiredAuxiliaryFor(contract,core.requiredAuxiliary),core.requiredAuxiliary))throw Error('auxiliary');
  if(!Array.isArray(core.tables)||core.tables.length!==order.tables.length)throw Error('tables');
  const totals={rowCount:0,sourceBytes:0,commandBytes:0,pageCount:0,chunkCount:0};
  for(const[i,t]of core.tables.entries()){
   exact(t,['key','maxChunkBytes','pageCount','chunkCount','rowCount','sourceBytes','commandBytes','headPageHash','headChunkHash','referencesHash'],'copy table summary');
   if(t.key!==order.tables[i]||!HASH.test(t.headPageHash)||!HASH.test(t.referencesHash)||(t.chunkCount?!HASH.test(t.headChunkHash??''):t.headChunkHash!==null))throw Error('summary');
   bounded(t.maxChunkBytes,1900000,'chunk bytes');bounded(t.pageCount,COPY_MANIFEST_LIMITS.tablePages,'page count');bounded(t.chunkCount,t.pageCount-1,'chunk count',0);
   for(const k of['rowCount','sourceBytes','commandBytes'])bounded(t[k],Number.MAX_SAFE_INTEGER,k,0);
   if(t.chunkCount!==t.pageCount-1||t.rowCount<t.chunkCount)throw Error('summary counts');
   for(const k of Object.keys(totals))totals[k]+=t[k];
  }
  for(const k of Object.keys(totals))if(core[k]!==totals[k])throw Error('totals');
  if(core.referencesHash!==copyHash(core.tables.map(t=>t.referencesHash))||hash!==copyHash(core))throw Error('hash');
  return structuredClone(manifest);
 }catch(error){throw Error('Copy manifest integrity mismatch',{cause:error});}
}
