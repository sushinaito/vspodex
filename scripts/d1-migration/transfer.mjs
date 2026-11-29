import { createHash } from 'node:crypto';
import {prepareSongSearch} from './song-search-schema.mjs';
import {songSearchImportVerificationSql,SONG_SEARCH_COMMAND_BYTES} from '../../packages/db/src/d1/song-search-core.mjs';
import {authIdentityChildTables} from './auth-identity-schema.mjs';

const TYPES = new Map([
  ['uuid','TEXT'],['text','TEXT'],['timestamp with time zone','TEXT'],['date','TEXT'],
  ['boolean','INTEGER'],['smallint','INTEGER'],['integer','INTEGER'],['bigint','INTEGER'],
  ['real','REAL'],['jsonb','TEXT'],['text[]','TEXT'],['uuid[]','TEXT'],
]);
const HARD = { rows:1000, chunkBytes:1_900_000, rowBytes:1_900_000, sqlBytes:100000, params:100 };
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const INT = /^-?(?:0|[1-9][0-9]*)$/;
const plain = x => x !== null && typeof x==='object' && !Array.isArray(x);
function fail(message) { throw new Error(message); }
/**
 * A source value the contract cannot hold losslessly. `table`, `column` and the
 * hashed key are safe to print; `primaryKey` is row data for private records only.
 */
export class TransferValueError extends Error {
  constructor(message,{table=null,column=null,keySha256=null,primaryKey=null}={}) {
    super(message);this.name='TransferValueError';this.table=table;this.column=column;this.keySha256=keySha256;
    Object.defineProperty(this,'primaryKey',{value:primaryKey,enumerable:false});
  }
}
/** What the source projection emits instead of a timestamp/date it cannot represent exactly. */
export const UNREPRESENTABLE='!unrepresentable';
const TIMESTAMP_RANGE=`>= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND %s < TIMESTAMPTZ '10000-01-01 00:00:00+00'`;
function canonical(x) {
  if(Array.isArray(x)) return '['+x.map(canonical).join(',')+']';
  if(plain(x)) return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
  const result=JSON.stringify(x);if(result===undefined) fail('Undefined value in contract');return result;
}
const digest = x => createHash('sha256').update(canonical(x)).digest('hex');
const bytes = x => Buffer.byteLength(typeof x==='string'?x:canonical(x));
function text(value,label) {
  if(typeof value!=='string' || !value.isWellFormed() || value.includes('\0')) fail(`Invalid UTF-8/text: ${label}`);
  return value;
}
function ident(value) { text(value,'identifier');if(!value || bytes(value)>63) fail('Invalid identifier');return '"'+value.replaceAll('"','""')+'"'; }
function bounded(value,max,label) { if(!Number.isSafeInteger(value)||value<1||value>max) fail(`Invalid ${label} limit`);return value; }
function tableOf(contract,key) { return contract.tables.find(t=>t.key===key) ?? fail(`Unknown table: ${key}`); }
function jsonText(value,label) {
  text(value,label);let parsed;try{parsed=JSON.parse(value);}catch{fail(`Malformed JSON: ${label}`);}
  // Validate decoded strings, but retain the original JSON numeric lexemes.
  const visit=x=>{if(typeof x==='string') text(x,label);else if(Array.isArray(x)) x.forEach(visit);
    else if(plain(x)) for(const [k,v] of Object.entries(x)){text(k,label);visit(v);}};
  visit(parsed);return parsed;
}
function date(value) {
  if(value===UNREPRESENTABLE) fail('Unrepresentable date (infinite, BC or beyond year 9999)');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) fail('Invalid date');
  const parsed=new Date(value+'T00:00:00.000Z');
  if(!Number.isFinite(parsed.valueOf())||parsed.toISOString().slice(0,10)!==value) fail('Invalid date');
  return value;
}
function valueFor(column,value) {
  try {return convert(column,value);}
  catch(error) {throw error instanceof TransferValueError?error:new TransferValueError(error.message,{column:column.name});}
}
function convert(column,value) {
  if(value===null) {if(!column.nullable) fail(`NULL in ${column.name}`);return null;}
  text(value,column.name);
  switch(column.type) {
    case 'text':return value;
    case 'uuid':if(!UUID.test(value)) fail('Invalid UUID');return value;
    case 'date':return date(value);
    case 'timestamp with time zone': {
      if(value===UNREPRESENTABLE) fail('Unrepresentable timestamp (infinite, BC or beyond year 9999)');
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) fail('Invalid UTC timestamp');
      date(value.slice(0,10));
      if(Number(value.slice(11,13))>23||Number(value.slice(14,16))>59||Number(value.slice(17,19))>59) fail('Invalid UTC timestamp');
      return value;
    }
    case 'smallint':case 'integer':case 'bigint': {
      if(!INT.test(value)||value==='-0') fail('Invalid integer');
      const v=BigInt(value), bits=column.type==='smallint'?16n:column.type==='integer'?32n:64n;
      if(v<-(1n<<(bits-1n))||v>=(1n<<(bits-1n))) fail('Integer out of range');
      return column.type==='bigint'?value:Number(value);
    }
    case 'boolean':if(value!=='true'&&value!=='false') fail('Invalid boolean');return value==='true'?1:0;
    case 'real': {
      if(!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) fail('Invalid real');
      const n=Number(value), f32=Math.fround(n);
      if(!Number.isFinite(n)||!Number.isFinite(f32)||Object.is(n,-0)||(n===0&&/[1-9]/.test(value.split(/[eE]/)[0]))||(n!==0&&f32===0)) fail('Lossy or invalid real');
      return n;
    }
    case 'jsonb':jsonText(value,column.name);return value;
    case 'text[]':case 'uuid[]': {
      const parsed=jsonText(value,column.name);
      if(!plain(parsed)||Object.keys(parsed).sort().join(',')!=='dimensions,items'||!Array.isArray(parsed.items)) fail('Invalid array envelope');
      const dims=parsed.items.length?`[1:${parsed.items.length}]`:null;
      if(parsed.dimensions!==dims) fail('Unsupported array dimensions/lower bounds');
      for(const item of parsed.items) if(item!==null) {
        text(item,column.name);if(column.type==='uuid[]'&&!UUID.test(item)) fail('Invalid UUID array');
      }
      return JSON.stringify(parsed.items);
    }
    default:if(!column.enumValues?.includes(value)) fail(`Unsupported enum value: ${column.name}`);return value;
  }
}

export function createContract(catalog) {
  if(!plain(catalog)||catalog.version!==1||!Array.isArray(catalog.tables)||!Array.isArray(catalog.functions)||!Array.isArray(catalog.enums)) fail('Invalid source catalog');
  const tables=[],views=[],pending=[],targets=new Set();
  for(const source of catalog.tables) {
    if(!['public','cursor_review','subtitle_runner_api'].includes(source.schema)) fail('Unexpected application schema');
    ident(source.schema);ident(source.name);
    if(source.kind==='v'){views.push(source);pending.push({kind:'view',table:source.schema+'.'+source.name});continue;}
    if(source.kind!=='r') fail(`Unsupported relation kind: ${source.kind}`);
    const key=source.schema+'.'+source.name,target=source.schema+'__'+source.name;
    ident(target);if(targets.has(target.toLowerCase())) fail('Target name collision');targets.add(target.toLowerCase());
    if(!source.columns.length||source.columns.length>100) fail('Invalid column count');
    const names=new Set();
    const columns=source.columns.map(c=>{
      ident(c.name);if(names.has(c.name.toLowerCase())) fail('Duplicate column');names.add(c.name.toLowerCase());
      if(c.generated||c.identity||(c.collation && c.collation!=='default')) fail(`Unsupported column behavior: ${key}.${c.name}`);
      const enumeration=catalog.enums.find(e=>e.name===c.typeName&&e.schema===c.typeSchema);
      const storage=TYPES.get(c.type)??(enumeration?'TEXT':fail(`Unsupported type: ${key}.${c.name} ${c.type}`));
      if(c.default!==null) pending.push({kind:'default',table:key,column:c.name,source:c.default});
      return {...c,storage,...(enumeration?{enumValues:enumeration.labels}:{})};
    });
    const pks=source.constraints.filter(c=>c.kind==='p');
    if(pks.length!==1||!pks[0].columns?.length) fail(`Missing primary key: ${key}`);
    for(const pk of pks[0].columns) if(!columns.some(c=>c.name===pk&&!c.nullable)) fail(`Invalid primary key column: ${key}`);
    tables.push({key,target,columns,primaryKey:pks[0].columns});
    for(const x of source.constraints) if(x.kind!=='p') pending.push({table:key,...x,sourceKind:x.kind,kind:x.kind==='f'&&x.refSchema==='auth'?'auth-foreign-key':'constraint'});
    for(const x of source.indexes) if(!x.primary) pending.push({table:key,...x,kind:'index'});
    for(const x of source.triggers) pending.push({table:key,...x,kind:'trigger'});
    for(const x of source.policies) pending.push({table:key,...x,kind:'policy'});
    pending.push({kind:'permissions',table:key,rls:source.rls,forceRls:source.forceRls,acl:source.acl??null});
  }
  for(const f of catalog.functions) pending.push({...f,kind:'function'});
  return {version:1,hash:digest(catalog),tables,views,functions:catalog.functions,pending,runtimeReady:false};
}

function sourceValue(c) {
  const q=ident(c.name);
  // to_char() returns NULL for infinity and drops the BC era: anything outside
  // years 0001-9999 becomes an explicit marker that prepareChunk refuses.
  if(c.type==='timestamp with time zone') return `CASE WHEN ${q} IS NULL THEN NULL WHEN isfinite(${q}) AND ${q} ${TIMESTAMP_RANGE.replace('%s',q)} THEN to_char(${q} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE '${UNREPRESENTABLE}' END`;
  if(c.type==='date') return `CASE WHEN ${q} IS NULL THEN NULL WHEN isfinite(${q}) AND ${q} >= DATE '0001-01-01' AND ${q} <= DATE '9999-12-31' THEN to_char(${q},'YYYY-MM-DD') ELSE '${UNREPRESENTABLE}' END`;
  if(c.type.endsWith('[]')) return `CASE WHEN ${q} IS NULL THEN NULL ELSE json_build_object('dimensions',array_dims(${q}),'items',${q})::text END`;
  return q+'::text';
}
/**
 * A confirmed, live Supabase Auth user. Must stay identical to the predicate in
 * source-auth-seed.sql, which admits exactly these users as D1 identities.
 */
export const CONFIRMED_AUTH_USER='u.deleted_at IS NULL AND (u.email_confirmed_at IS NOT NULL OR u.phone_confirmed_at IS NOT NULL)';
/**
 * Historical orphans (owner decision 2026-10-01, treated as deleted): a profile
 * whose Auth user is not a confirmed, live identity, and every row that belongs
 * to it through the account-data foreign keys, are never exported. The family
 * list is the one assertAuthIdentityCatalog pins (a new family is refused by
 * buildSchema). Rows whose profile does not exist at all are not this case:
 * they stay in the export and fail the target's foreign key, closed.
 * Returns the predicate for the table, or null for every other table.
 */
export function accountExportFilter(contract,key) {
  if(!contract.tables.some(t=>t.key==='public.user_profile')) return null;
  const self=column=>`"public".${ident(key.slice('public.'.length))}.${ident(column)}`;
  const orphanProfile=`NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p.supabase_user_id AND ${CONFIRMED_AUTH_USER})`;
  if(key==='public.user_profile') return `EXISTS(SELECT 1 FROM auth.users u WHERE u.id=${self('supabase_user_id')} AND ${CONFIRMED_AUTH_USER})`;
  if(key==='public.user_playlist_item') return `NOT EXISTS(SELECT 1 FROM "public"."user_playlist" l JOIN "public"."user_profile" p ON p.id=l.user_id WHERE l.id=${self('playlist_id')} AND ${orphanProfile})`;
  if(key.startsWith('public.')&&authIdentityChildTables.includes(key.slice('public.'.length))) return `NOT EXISTS(SELECT 1 FROM "public"."user_profile" p WHERE p.id=${self('user_id')} AND ${orphanProfile})`;
  return null;
}
export function createExportQuery(contract,key,{after=null,limit=100,maxBytes=262144}={}) {
  const table=tableOf(contract,key);bounded(limit,HARD.rows,'row');bounded(maxBytes,HARD.chunkBytes,'byte');
  const params=[],filter=accountExportFilter(contract,key),conditions=filter?[filter]:[];
  if(after!==null) {
    if(!Array.isArray(after)||after.length!==table.primaryKey.length) fail('Invalid keyset cursor');
    const casts=table.primaryKey.map((name,i)=>{
      const c=table.columns.find(x=>x.name===name);if(after[i]===null) fail('NULL primary key');valueFor(c,after[i]);params.push(after[i]);
      return `$${params.length}::text::${c.enumValues?ident(c.typeSchema)+'.'+ident(c.typeName):c.type}`;
    });
    conditions.unshift((casts.length===1?ident(table.primaryKey[0]):'('+table.primaryKey.map(ident).join(',')+')')+' > '+(casts.length===1?casts[0]:'('+casts.join(',')+')'));
  }
  const where=conditions.length?'WHERE '+conditions.join(' AND '):'';
  params.push(limit);const limitParam='$'+params.length;params.push(maxBytes);const bytesParam='$'+params.length;
  const order=table.primaryKey.map(ident).join(',');
  // jsonb_build_object is variadic (Postgres has a 100-argument limit). Concatenate
  // one-field objects so even a 100-column table has a bounded-arity projection.
  const objects=table.columns.map(c=>`jsonb_build_object('${c.name.replaceAll("'","''")}',${sourceValue(c)})`).join(' || ');
  const [schema,name]=[key.slice(0,key.indexOf('.')),key.slice(key.indexOf('.')+1)];
  const sql=`WITH page AS MATERIALIZED (SELECT row_number() OVER(ORDER BY ${order}) AS ordinal, ${objects} AS record FROM ${ident(schema)}.${ident(name)} ${where} ORDER BY ${order} LIMIT ${limitParam}), packed AS (SELECT count(*)::integer AS rows, COALESCE(jsonb_agg(record ORDER BY ordinal),'[]'::jsonb) AS payload FROM page) SELECT rows,octet_length(payload::text) AS bytes,CASE WHEN octet_length(payload::text)<=${bytesParam} THEN payload ELSE NULL END AS payload FROM packed`;
  if(bytes(sql)>HARD.sqlBytes) fail('Source SQL byte limit');
  return {sql,params};
}

export function restoreRows(contract,key,rows) {
  const table=tableOf(contract,key);
  return rows.map(row=>{
    if(!Array.isArray(row)||row.length!==table.columns.length) fail('Invalid stored column count');
    return Object.fromEntries(table.columns.map((c,i)=>{
      let value=row[i];
      if(value!==null) {
        if(c.type==='bigint' && typeof value!=='string') fail('Bigint read must CAST AS TEXT');
        if(c.type==='boolean'){if(value!==0&&value!==1) fail('Invalid stored boolean');value=value===1?'true':'false';}
        else if(c.type.endsWith('[]')) {const items=jsonText(value,c.name);if(!Array.isArray(items)) fail('Invalid stored array');value=JSON.stringify({dimensions:items.length?`[1:${items.length}]`:null,items});}
        else value=String(value);
        valueFor(c,value);
      } else if(!c.nullable) fail('NULL in stored nonnull column');
      return [c.name,value];
    }));
  });
}

export function prepareChunk(contract,{snapshotId,catalogHash,table:key,sequence,previousHash,rows,maxRows=1000,maxChunkBytes=262144}) {
  const table=tableOf(contract,key);
  if(catalogHash!==contract.hash) fail('Catalog hash mismatch');
  if(typeof snapshotId!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(snapshotId)) fail('Invalid snapshot identity');
  if(!Number.isSafeInteger(sequence)||sequence<0) fail('Invalid chunk sequence');
  if(sequence===0?previousHash!==null:!HASH.test(previousHash??'')) fail('Invalid previous hash');
  bounded(maxRows,HARD.rows,'row');bounded(maxChunkBytes,HARD.chunkBytes,'byte');
  if(!Array.isArray(rows)||!rows.length||rows.length>maxRows) fail('Row count limit');
  const keys=new Set();
  const values=rows.map(row=>{
    if(!plain(row)||Object.keys(row).length!==table.columns.length||table.columns.some(c=>!Object.hasOwn(row,c.name))) fail('Source column mismatch');
    const converted=table.columns.map(c=>{
      try {return valueFor(c,row[c.name]);}
      catch(error) {
        const primaryKey=table.primaryKey.map(k=>row[k]??null);
        throw new TransferValueError(error.message,{table:key,column:c.name,keySha256:digest(primaryKey),primaryKey});
      }
    });
    if(bytes(converted)>HARD.rowBytes) fail('Row byte size limit; explicit payload externalization required');
    const pk=canonical(table.primaryKey.map(n=>converted[table.columns.findIndex(c=>c.name===n)]));
    if(keys.has(pk)) fail('Duplicate primary key in chunk');keys.add(pk);return converted;
  });
  const core={version:1,snapshotId,catalogHash,table:key,sequence,previousHash,rows:values};
  if(bytes(core)>maxChunkBytes) fail('Chunk byte size limit');
  const hash=digest(core),statements=[];
  const columns=table.columns.map(c=>ident(c.name)).join(',');
  const pattern='('+table.columns.map(c=>c.type==='bigint'?'CAST(? AS INTEGER)':'?').join(',')+')';
  const width=Math.floor(HARD.params/table.columns.length);
  for(let offset=0;offset<values.length;offset+=width) {
    const page=values.slice(offset,offset+width);
    const sql=`INSERT INTO ${ident(table.target)} (${columns}) VALUES ${page.map(()=>pattern).join(',')}`;
    if(bytes(sql)>HARD.sqlBytes) fail('D1 SQL byte size limit');
    statements.push({sql,params:page.flat()});
  }
  if(key==='public.song') {
    const titleIndex=table.columns.findIndex(c=>c.name==='canonical_title'),idIndex=table.columns.findIndex(c=>c.name==='id');
    const search=prepareSongSearch(values.map(row=>({id:row[idIndex],title:row[titleIndex]})));
    search.statements[search.statements.length-1]={sql:songSearchImportVerificationSql,params:[search.payload]};
    const songSearchRequestBytes=bytes(search.statements);
    if(songSearchRequestBytes>SONG_SEARCH_COMMAND_BYTES)fail('Song search maintenance command byte bound');
    statements.push(...search.statements);
  }
  const result={...core,hash,rowCount:values.length,sourceBytes:bytes(core),statements};
  if(key==='public.song') {
    const titleIndex=table.columns.findIndex(c=>c.name==='canonical_title'),idIndex=table.columns.findIndex(c=>c.name==='id');
    const search=prepareSongSearch(values.map(row=>({id:row[idIndex],title:row[titleIndex]})));
    result.songSearch={tokens:search.tokenCount,documents:search.documents,requestBytes:bytes(search.statements.map((s,i)=>i===search.statements.length-1?{sql:songSearchImportVerificationSql,params:[search.payload]}:s))};
  }
  // Every table reserves the exact SQL/parameter batch, including its receipt,
  // plus a conservative transport/setup wrapper allowance. The saved artifact
  // is independently bounded by callers; source/core bytes are not wire bytes.
  result.bytes=Buffer.byteLength(JSON.stringify({batch:importBatchFor(result)}))+4096;
  if(result.bytes>maxChunkBytes)fail('Augmented import command byte bound');
  return result;
}

/**
 * The protocol binding of a copy import. `importSchemaHash` is the hash of the schema the rows are imported on (the
 * target schema without the triggers that wait for the import); `absentTriggers` names those triggers.
 *
 * With a guard, the import identity records both, and every receipt row carries the hash. The receipt schema's own
 * guard triggers (below) enforce the protocol in the database, whoever writes: for a bound identity, an identity or
 * receipt is refused while a trigger of that list exists (names compared as SQLite compares identifiers, without
 * case), and a receipt is refused unless it carries exactly the identity's hash. So a writer that does not know the
 * protocol (the receipt statement of an older tool version omits the column) cannot add to a bound import. The check
 * is made once per receipt, in the database: the statement this tool sends carries the binding, not a second check.
 */
function importGuard(guard) {
  if(guard===undefined||guard===null)return null;
  if(!plain(guard)||!HASH.test(guard.importSchemaHash??'')||!Array.isArray(guard.absentTriggers)||guard.absentTriggers.length>500||guard.absentTriggers.some(name=>typeof name!=='string'||!name||bytes(name)>200)) fail('Invalid import guard');
  return {importSchemaHash:guard.importSchemaHash,triggers:JSON.stringify(guard.absentTriggers)};
}
export function importBatchFor(chunk,guard) {
  const bound=importGuard(guard);
  // The receipt is admitted (CHECK admitted=1, which aborts the whole batch otherwise) only for this snapshot and catalog
  // and in chain order; with a guard it carries the binding, which the receipt guard trigger checks with the trigger list.
  const receipt={sql:`INSERT INTO _d1_import_chunk(table_name,sequence,chunk_hash,previous_hash,row_count,admitted${bound?',import_schema_hash':''}) VALUES(?,?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND ((?=0 AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=?)) OR EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence=? AND chunk_hash=?)) AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence>=?) THEN 1 ELSE 0 END${bound?',?':''})`,
    params:[chunk.table,chunk.sequence,chunk.hash,chunk.previousHash,chunk.rowCount,chunk.snapshotId,chunk.catalogHash,chunk.sequence,chunk.table,chunk.table,chunk.sequence-1,chunk.previousHash,chunk.table,chunk.sequence,...(bound?[bound.importSchemaHash]:[])]};
  return [receipt,...chunk.statements];
}

/** Text of the guards' refusals; a caller may treat an error carrying one of them as proof that nothing was written. */
export const IMPORT_REFUSALS=Object.freeze({binding:'copy import refused: receipt without this import binding',trigger:'copy import refused: a post-import trigger exists',list:'copy import refused: invalid list of post-import triggers',complete:'copy import refused: identity already marked complete'});
const LISTED_TRIGGER_EXISTS=list=>`EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name COLLATE NOCASE IN(SELECT value FROM json_each(${list})))`;
export const receiptSchema = [
  'CREATE TABLE _d1_copy_freeze_history(operation_id TEXT PRIMARY KEY,manifest_hash TEXT NOT NULL,generation TEXT NOT NULL) STRICT',
  "CREATE TRIGGER _d1_copy_freeze_history_update BEFORE UPDATE ON _d1_copy_freeze_history BEGIN SELECT RAISE(ABORT,'copy freeze history is immutable'); END",
  "CREATE TRIGGER _d1_copy_freeze_history_delete BEFORE DELETE ON _d1_copy_freeze_history BEGIN SELECT RAISE(ABORT,'copy freeze history is immutable'); END",
  // import_schema_hash and absent_triggers: the binding this import began under (see importGuard); NULL for an import
  // without a guard. completed_at: written once, by completeImport, when every receipt of the import is present.
  'CREATE TABLE _d1_import_state (id INTEGER PRIMARY KEY CHECK(id=1), snapshot_id TEXT NOT NULL, catalog_hash TEXT NOT NULL, import_schema_hash TEXT, absent_triggers TEXT, completed_at TEXT)',
  'CREATE TABLE _d1_import_chunk (table_name TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>=0), chunk_hash TEXT NOT NULL, previous_hash TEXT, row_count INTEGER NOT NULL CHECK(row_count>0), admitted INTEGER NOT NULL CHECK(admitted=1), import_schema_hash TEXT, PRIMARY KEY(table_name,sequence))',
  // NEW carries column defaults in a BEFORE INSERT trigger, so a completion marker set by a DEFAULT is refused as well.
  `CREATE TRIGGER _d1_import_state_guard BEFORE INSERT ON _d1_import_state WHEN NEW.import_schema_hash IS NOT NULL BEGIN SELECT CASE WHEN NEW.absent_triggers IS NULL OR NOT json_valid(NEW.absent_triggers) OR json_type(NEW.absent_triggers)<>'array' THEN RAISE(ABORT,'${'copy import refused: invalid list of post-import triggers'}') WHEN NEW.completed_at IS NOT NULL THEN RAISE(ABORT,'${'copy import refused: identity already marked complete'}') WHEN ${LISTED_TRIGGER_EXISTS('NEW.absent_triggers')} THEN RAISE(ABORT,'${'copy import refused: a post-import trigger exists'}') END; END`,
  `CREATE TRIGGER _d1_import_chunk_guard BEFORE INSERT ON _d1_import_chunk BEGIN SELECT CASE WHEN NEW.import_schema_hash IS NOT (SELECT import_schema_hash FROM _d1_import_state WHERE id=1) THEN RAISE(ABORT,'${'copy import refused: receipt without this import binding'}') WHEN NEW.import_schema_hash IS NOT NULL AND ${LISTED_TRIGGER_EXISTS('(SELECT absent_triggers FROM _d1_import_state WHERE id=1)')} THEN RAISE(ABORT,'${'copy import refused: a post-import trigger exists'}') END; END`,
];
function measure(result) {
  if(result?.success!==true||!result.meta||!Number.isSafeInteger(result.meta.rows_read)||result.meta.rows_read<0||!Number.isSafeInteger(result.meta.rows_written)||result.meta.rows_written<0||!Number.isSafeInteger(result.meta.size_after)||result.meta.size_after<0) fail('Missing or invalid D1 receipt; reconcile before another write');
  return {rowsRead:result.meta.rows_read,rowsWritten:result.meta.rows_written,sizeAfter:result.meta.size_after};
}
export async function beginImport(db,{snapshotId,catalogHash,importSchemaHash,absentTriggers}) {
  if(!/^[-a-zA-Z0-9_]{1,100}$/.test(snapshotId??'')||!HASH.test(catalogHash??'')) fail('Invalid import identity');
  const bound=importGuard(importSchemaHash===undefined&&absentTriggers===undefined?null:{importSchemaHash,absentTriggers});
  const existing=await db.prepare('SELECT snapshot_id,catalog_hash,import_schema_hash FROM _d1_import_state WHERE id=1').all();if(measure(existing).rowsWritten!==0)fail('Invalid import initialization read receipt');
  if(existing.results.length) {
    if(existing.results[0].snapshot_id!==snapshotId||existing.results[0].catalog_hash!==catalogHash) fail('Import snapshot/catalog conflict');
    // An identity keeps the binding it began with: it is never rebound, and a bound one is not adopted without it.
    if(existing.results[0].import_schema_hash!==(bound?.importSchemaHash??null)) fail('Import protocol binding conflict');
    return {status:'already-initialized',...measure(existing)};
  }
  // With a guard the identity guard trigger refuses the row while a listed trigger exists; the statement then writes nothing.
  // completed_at is named as NULL, so no DEFAULT of a target's table can mark the identity complete when it is written.
  const result=bound
    ?await db.prepare('INSERT INTO _d1_import_state(id,snapshot_id,catalog_hash,import_schema_hash,absent_triggers,completed_at) VALUES(1,?,?,?,?,NULL)').bind(snapshotId,catalogHash,bound.importSchemaHash,bound.triggers).run()
    :await db.prepare('INSERT INTO _d1_import_state(id,snapshot_id,catalog_hash) VALUES(1,?,?)').bind(snapshotId,catalogHash).run();
  return {status:'initialized',...measure(result)};
}
export async function applyChunk(db,contract,chunk,guard) {
  const bound=importGuard(guard);
  // A saved request is data, never trusted SQL: regenerate the entire request.
  const restored=restoreRows(contract,chunk.table,chunk.rows);
  const expected=prepareChunk(contract,{...chunk,rows:restored,maxChunkBytes:HARD.chunkBytes});
  if(canonical(expected)!==canonical(chunk)) fail('Chunk integrity mismatch');
  const prior=await db.prepare(`SELECT c.chunk_hash,s.snapshot_id,s.catalog_hash${bound?',s.import_schema_hash,c.import_schema_hash AS receipt_binding':''} FROM _d1_import_state s LEFT JOIN _d1_import_chunk c ON c.table_name=? AND c.sequence=? WHERE s.id=1`).bind(chunk.table,chunk.sequence).all();
  const read=measure(prior);
  if(read.rowsWritten!==0)fail('Invalid import read receipt; reconcile before another call');
  if(prior.results.length!==1||prior.results[0].snapshot_id!==chunk.snapshotId||prior.results[0].catalog_hash!==chunk.catalogHash) fail('Import snapshot/catalog identity mismatch');
  if(bound&&prior.results[0].import_schema_hash!==bound.importSchemaHash) fail('Import protocol binding mismatch');
  if(prior.results[0].chunk_hash!==null) {
    if(prior.results[0].chunk_hash!==chunk.hash) fail('Chunk receipt conflict');
    // A receipt written without this binding (an older importer) is never adopted as applied.
    if(bound&&prior.results[0].receipt_binding!==bound.importSchemaHash) fail('Import receipt without this import binding: written by another importer');
    if(chunk.table==='public.song') {
      const verification=expected.statements.at(-1);
      let result;
      try {result=await db.prepare(verification.sql).bind(...verification.params).all();}
      catch(error){throw new Error('Song derived index verification failed; do not retry import',{cause:error});}
      const usage=measure(result);
      if(usage.rowsWritten!==0)fail('Invalid song derived index read receipt');
      if(result.results.length!==1||result.results[0].verified!==1)fail('Invalid song derived index verification receipt');
      return {status:'already-applied',rowsRead:read.rowsRead+usage.rowsRead,rowsWritten:0,sizeAfter:usage.sizeAfter};
    }
    return {status:'already-applied',...read};
  }
  const results=await db.batch(importBatchFor(expected,guard).map(s=>db.prepare(s.sql).bind(...s.params)));
  if(!Array.isArray(results)||results.length!==expected.statements.length+1) fail('Incomplete D1 batch receipt; reconcile before another write');
  const usage=results.map(measure).reduce((a,b)=>({rowsRead:a.rowsRead+b.rowsRead,rowsWritten:a.rowsWritten+b.rowsWritten,sizeAfter:b.sizeAfter}),read);
  if(!Number.isSafeInteger(usage.rowsRead)||!Number.isSafeInteger(usage.rowsWritten))fail('D1 usage receipt overflow');
  return {status:'applied',...usage};
}

/**
 * Application completion of a bound import, recorded on the target. One statement checks that the identity has this
 * snapshot, catalog and binding, that the receipts number exactly `chunkCount`, that every receipt carries the binding
 * and that each table's head receipt is the expected one (`heads`: [table, sequence, chunk hash] for every table with
 * chunks), and only then writes `completed_at`, once (a later call keeps the first value but checks again). Anything
 * else raises (json() of a non-JSON text) and writes nothing.
 */
export function importCompletionStatement({snapshotId,catalogHash,importSchemaHash,chunkCount,heads}) {
  if(!/^[-a-zA-Z0-9_]{1,100}$/.test(snapshotId??'')||!HASH.test(catalogHash??'')||!HASH.test(importSchemaHash??'')||!Number.isSafeInteger(chunkCount)||chunkCount<0||!Array.isArray(heads)||heads.length>2000||heads.some(head=>!Array.isArray(head)||head.length!==3||typeof head[0]!=='string'||!Number.isSafeInteger(head[1])||!HASH.test(head[2])))fail('Invalid import completion');
  const list=JSON.stringify(heads);if(bytes(list)>90000)fail('Import completion head list bound');
  return {sql:`UPDATE _d1_import_state SET completed_at=CASE WHEN snapshot_id=? AND catalog_hash=? AND import_schema_hash=? AND (SELECT count(*) FROM _d1_import_chunk)=? AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE import_schema_hash IS NOT ?) AND (SELECT count(*) FROM json_each(?) e JOIN _d1_import_chunk c ON c.table_name=json_extract(e.value,'$[0]') AND c.sequence=json_extract(e.value,'$[1]') AND c.chunk_hash=json_extract(e.value,'$[2]'))=? THEN coalesce(completed_at,?) ELSE json('import completion refused') END WHERE id=1`,
    params:[snapshotId,catalogHash,importSchemaHash,chunkCount,importSchemaHash,list,heads.length,new Date().toISOString()]};
}
/** Records completion (see importCompletionStatement): {status:'completed'|'already-completed', completedAt}. */
export async function completeImport(db,input) {
  const statement=importCompletionStatement(input),read='SELECT completed_at FROM _d1_import_state WHERE id=1';
  let results;
  try {results=await db.batch([db.prepare(read),db.prepare(statement.sql).bind(...statement.params),db.prepare(read)]);}
  catch(error) {
    // A refusal by the statement itself proves that nothing was written; any other failure is an unknown outcome.
    if(/malformed JSON/i.test(String(error?.message??''))) throw new Error('import completion refused: the target does not hold every receipt of this import under its binding',{cause:error});
    throw error;
  }
  if(!Array.isArray(results)||results.length!==3)fail('Incomplete import completion receipt');
  results.forEach(measure);
  const before=results[0].results?.[0]?.completed_at??null,after=results[2].results?.[0]?.completed_at??null;
  if(results[2].results?.length!==1)throw new Error('import completion refused: the target has no import identity');
  if(typeof after!=='string')fail('Import completion not recorded');
  return {status:before===null?'completed':'already-completed',completedAt:after};
}

// Local storage codec fixture ONLY. Business checks, FKs, policies, triggers,
// defaults and indexes must be ported before there is a deployable schema.
export function createStorageFixture(contract,key) {
  const table=tableOf(contract,key);
  const columns=table.columns.map(c=>{
    const q=ident(c.name),checks=[];
    if(c.type==='boolean') checks.push(`${q} IN (0,1)`);
    if(c.type==='jsonb') checks.push(`json_valid(${q})`);
    if(c.type.endsWith('[]')) checks.push(`json_valid(${q}) AND json_type(${q})='array'`);
    if(c.enumValues) checks.push(`${q} IN (${c.enumValues.map(s=>"'"+s.replaceAll("'","''")+"'").join(',')})`);
    return q+' '+c.storage+(c.nullable?'':' NOT NULL')+checks.map(x=>` CHECK(${q} IS NULL OR (${x}))`).join('');
  });
  return `CREATE TABLE ${ident(table.target)} (${columns.join(',')},PRIMARY KEY(${table.primaryKey.map(ident).join(',')})) STRICT`;
}
