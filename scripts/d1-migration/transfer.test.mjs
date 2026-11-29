import test from 'node:test';
import {songSearchSchemaStatements,prepareSongSearch} from './song-search-schema.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createContract, createExportQuery, prepareChunk, restoreRows, receiptSchema,
  beginImport, applyChunk, createStorageFixture, importBatchFor, TransferValueError } from './transfer.mjs';
import * as transfer from './transfer.mjs';
import { copyHash } from './copy-manifest.mjs';

const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const full = createContract(catalog);
const miniCatalog = structuredClone(catalog);
const col = (name, type, nullable=false) => ({ name, type, typeSchema:'pg_catalog',
  typeName:type, nullable, position:1, default:null, identity:'', generated:'', collation:null });
miniCatalog.tables = [{ schema:'public', name:'fixture', kind:'r', rls:true, forceRls:false,
  columns:[col('id','uuid'), col('name','text'), col('at','timestamp with time zone'), col('day','date'),
    col('count','bigint'), col('active','boolean'), col('score','real'), col('payload','jsonb'), col('aliases','text[]'), col('optional','text',true)],
  constraints:[{name:'fixture_pkey',kind:'p',columns:['id']}], indexes:[], triggers:[], policies:[] }];
miniCatalog.functions=[]; miniCatalog.enums=[];
const small = createContract(miniCatalog);
const table = 'public.fixture';
const row = (i, extra={}) => ({ id:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`,
  name:'夢野あかり 🎵', at:'2026-09-27T11:31:16.833123Z', day:'2024-02-29',
  count:'9223372036854775807', active:'true', score:'0.5',
  payload:'{"large": 9007199254740993, "nested": [null, "日本語"]}',
  aliases:'{"dimensions":"[1:3]","items":["Akari",null,"あかり"]}',optional:null,...extra });
const chunk = (rows=[row(1)], extra={}) => prepareChunk(small, { snapshotId:'snapshot-1', catalogHash:small.hash,
  table, sequence:0, previousHash:null, rows, ...extra });

// Expected failures and quota boundaries are documented before implementation in README.md.
test('every target application table has a lossless transfer contract; runtime gaps stay visible', () => {
  // Counts come from the fixture: other work extends it, and every relation must still get a contract.
  const relations=catalog.tables.filter(t=>t.kind==='r');
  assert.ok(relations.length>=77);
  assert.equal(full.tables.length,relations.length);
  assert.equal(full.tables.reduce((n,t)=>n+t.columns.length,0),relations.reduce((n,t)=>n+t.columns.length,0));
  assert.equal(full.views.length,catalog.tables.filter(t=>t.kind==='v').length);
  assert.equal(full.functions.length,catalog.functions.length);
  assert.equal(full.runtimeReady,false);
  assert.ok(full.pending.some(x=>x.kind==='auth-foreign-key'));
  assert.ok(full.pending.some(x=>x.kind==='trigger'));
  assert.ok(full.pending.some(x=>x.kind==='index' && x.method==='gin'));
  assert.equal(new Set(full.tables.map(t=>t.target)).size,relations.length);
  assert.match(full.hash,/^[a-f0-9]{64}$/);
  const reordered=JSON.parse(JSON.stringify(catalog,(k,v)=>v && !Array.isArray(v) && typeof v==='object'
    ? Object.fromEntries(Object.entries(v).reverse()) : v));
  assert.equal(createContract(reordered).hash,full.hash);
  const changed=structuredClone(catalog); changed.tables[0].columns[0].default='NULL';
  assert.notEqual(createContract(changed).hash,full.hash);
});

test('source projection stays bounded, preserves microseconds/array dimensions, and never queries itself', () => {
  const q=createExportQuery(small,table,{after:null,limit:25,maxBytes:131072});
  assert.match(q.sql,/LIMIT \$/);
  assert.match(q.sql,/octet_length/);
  assert.match(q.sql,/array_dims/);
  assert.match(q.sql,/HH24:MI:SS.US/);
  assert.equal(q.params.at(-1),131072);
  const q2=createExportQuery(small,table,{after:[row(1).id],limit:25,maxBytes:131072});
  assert.ok(q2.sql.includes('"id" >'));
  assert.equal(q2.params[0],row(1).id);
  assert.throws(()=>createExportQuery(small,table,{limit:1001,maxBytes:131072}),/limit/i);
  assert.throws(()=>createExportQuery(small,'public.unknown',{limit:1,maxBytes:100}),/table/i);
});

test('column values bind without interpolation; integer and JSON precision and UTC microseconds survive', () => {
  const x=chunk([row(1,{name:"日本語'); DROP TABLE fixture;--"})]);
  assert.equal(x.rowCount,1);
  assert.equal(x.rows[0][4],'9223372036854775807');
  assert.equal(x.rows[0][5],1);
  assert.ok(x.statements.every(s=>s.params.length<=100 && Buffer.byteLength(s.sql)<=100000));
  assert.ok(!x.statements.some(s=>s.sql.includes('DROP TABLE')));
  assert.ok(x.statements.some(s=>s.sql.includes('CAST(? AS INTEGER)')));
  assert.deepEqual(restoreRows(small,table,x.rows),[row(1,{name:"日本語'); DROP TABLE fixture;--"})]);
});

test('preparation rejects lossy, invalid, incomplete or oversized data before any D1 dispatch', () => {
  for(const extra of [{id:'bad'},{count:'9223372036854775808'},{count:9007199254740992},
    {active:'yes'},{score:'Infinity'},{score:'1e-400'},{score:'-0'},{at:'2026-02-30T00:00:00.000000Z'},{day:'2023-02-29'},
    {payload:'{"a":'},{payload:'"\\ud800"'},{name:'\ud800'}, {name:'x\0y'},
    {aliases:'{"dimensions":"[0:0]","items":["a"]}'},
    {aliases:'{"dimensions":"[1:1][1:1]","items":[["a"]]}'},
    {aliases:'{"dimensions":"[1:1]","items":[1]}'}]) assert.throws(()=>chunk([row(1,extra)]));
  const missing=row(1); delete missing.optional;
  assert.throws(()=>chunk([missing]),/column/i);
  assert.throws(()=>chunk([row(1,{extra:'hidden'})]),/column/i);
  assert.throws(()=>chunk([row(1,{name:null})]),/null/i);
  assert.throws(()=>chunk([row(1)],{catalogHash:'a'.repeat(64)}),/catalog/i);
  assert.throws(()=>chunk([row(1)],{sequence:1,previousHash:null}),/previous/i);
  assert.throws(()=>chunk([row(1),row(1)]),/duplicate/i);
  assert.throws(()=>chunk([row(1,{name:'あ'.repeat(700000)})]),/byte|size/i);
  assert.throws(()=>chunk([row(1)],{maxChunkBytes:10}),/byte|size/i);
  const unknown=structuredClone(miniCatalog);unknown.tables[0].columns[0].type='numeric';
  assert.throws(()=>createContract(unknown),/unsupported/i);
});

test('bounded chunk holds no more than the admitted rows or SQL parameters', () => {
  const rows=Array.from({length:35},(_,i)=>row(i+1));const x=chunk(rows);
  assert.equal(x.rowCount,35);
  assert.ok(x.statements.length>=4);
  assert.ok(x.statements.every(s=>s.params.length<=100));
  assert.throws(()=>chunk(rows,{maxRows:30}),/row/i);
});

test('bound import: the identity and every chunk are refused, atomically, while a named trigger exists; receipts need the binding', async t => {
  // Failure modes recorded before the fix (external review round 1, finding 3). (a) The copy tool checked the
  // import-time schema once, before its chunk loop: a deferred trigger installed while the import ran was not noticed, and
  // rows were written with it present. (b) Nothing on the target said under which schema an import had run, so receipts
  // written with every trigger present could be adopted by a rebuilt manifest.
  // Expected: the import identity records the import-time schema hash it began under; the identity INSERT and every chunk
  // batch carry, in their own SQL, the condition that none of the named triggers exists and that the identity has this
  // binding. The condition is part of the write, so there is no window between a check and the write.
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-transfer-bound',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'bound-import',UNBOUND:'unbound-import'}}]}),telemetry:{enabled:false}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'),identity={snapshotId:'snapshot-1',catalogHash:small.hash},guard={importSchemaHash:'a'.repeat(64),absentTriggers:['waits_for_import','also_waits']};
  for(const sql of [...receiptSchema,createStorageFixture(small,table)]) await db.prepare(sql).run();
  const waiting='CREATE TRIGGER waits_for_import AFTER INSERT ON public__fixture BEGIN SELECT 1; END';
  const counts=async()=>db.prepare('SELECT (SELECT count(*) FROM _d1_import_state) identities,(SELECT count(*) FROM public__fixture) rows,(SELECT count(*) FROM _d1_import_chunk) receipts').first();
  // The identity is not written while a named trigger exists.
  await db.prepare(waiting).run();
  await assert.rejects(beginImport(db,{...identity,...guard}),/copy import refused/);
  assert.deepEqual(await counts(),{identities:0,rows:0,receipts:0});
  await db.prepare('DROP TRIGGER waits_for_import').run();
  assert.equal((await beginImport(db,{...identity,...guard})).status,'initialized');
  assert.equal(await db.prepare('SELECT import_schema_hash FROM _d1_import_state WHERE id=1').first('import_schema_hash'),guard.importSchemaHash);
  assert.equal((await beginImport(db,{...identity,...guard})).status,'already-initialized');
  await assert.rejects(beginImport(db,{...identity,...guard,importSchemaHash:'b'.repeat(64)}),/binding/i,'an identity is never rebound');
  await assert.rejects(beginImport(db,identity),/binding/i,'nor adopted without its binding');
  // Chunks under the binding.
  const first=chunk();
  assert.equal((await applyChunk(db,small,first,guard)).status,'applied');
  const second=chunk([row(2)],{sequence:1,previousHash:first.hash});
  // A trigger installed after the tool's last read and before its batch: the batch itself refuses and writes nothing.
  let batches=0;const racing={prepare:db.prepare.bind(db),async batch(list){batches++;await db.prepare(waiting).run();return db.batch(list);}};
  await assert.rejects(applyChunk(racing,small,second,guard),/copy import refused/);
  assert.equal(batches,1);assert.deepEqual(await counts(),{identities:1,rows:1,receipts:1});
  await assert.rejects(applyChunk(db,small,second,guard),/copy import refused/,'and stays refused while the trigger exists');
  assert.deepEqual(await counts(),{identities:1,rows:1,receipts:1});
  await db.prepare('DROP TRIGGER waits_for_import').run();
  // Another binding is not this import.
  await assert.rejects(applyChunk(db,small,second,{...guard,importSchemaHash:'b'.repeat(64)}),/binding/i);
  assert.equal((await applyChunk(db,small,second,guard)).status,'applied');
  assert.equal((await applyChunk(db,small,second,guard)).status,'already-applied');
  assert.deepEqual(await counts(),{identities:1,rows:2,receipts:2});
  // The binding travels in the receipt statement of the same batch, within the hosted bounds; no statement is added.
  const batch=importBatchFor(second,guard);
  assert.equal(batch.length,importBatchFor(second).length);
  assert.ok(batch[0].params.length<=100&&Buffer.byteLength(batch[0].sql)<2000&&batch[0].params.includes(guard.importSchemaHash)&&!/\bLIKE\b/i.test(batch[0].sql));
  for(const bad of [{importSchemaHash:'x',absentTriggers:[]},{importSchemaHash:'a'.repeat(64)},{importSchemaHash:'a'.repeat(64),absentTriggers:['']},{absentTriggers:[]}])assert.throws(()=>importBatchFor(second,bad),/guard/i,JSON.stringify(bad));
  // An identity without a binding (an import begun without one): a bound chunk is refused before and by the write.
  const unbound=await mf.getD1Database('UNBOUND');
  for(const sql of [...receiptSchema,createStorageFixture(small,table)]) await unbound.prepare(sql).run();
  assert.equal((await beginImport(unbound,identity)).status,'initialized');
  await assert.rejects(applyChunk(unbound,small,first,guard),/binding/i);
  await assert.rejects(unbound.batch(importBatchFor(first,guard).map(statement=>unbound.prepare(statement.sql).bind(...statement.params))),/copy import refused/);
  assert.equal(await unbound.prepare('SELECT count(*) AS n FROM public__fixture').first('n'),0);
  assert.equal((await applyChunk(unbound,small,first)).status,'applied','the unbound library path is unchanged');
});

// The receipt statement of the tool version before 2026-10-02 (`git show 246911f5:scripts/d1-migration/transfer.mjs`),
// verbatim: the statement an older importer would send to resume an import.
const OLDER_RECEIPT_SQL='INSERT INTO _d1_import_chunk(table_name,sequence,chunk_hash,previous_hash,row_count,admitted) VALUES(?,?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND ((?=0 AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=?)) OR EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence=? AND chunk_hash=?)) AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence>=?) THEN 1 ELSE 0 END)';
const olderBatch=chunk=>[{sql:OLDER_RECEIPT_SQL,params:[chunk.table,chunk.sequence,chunk.hash,chunk.previousHash,chunk.rowCount,chunk.snapshotId,chunk.catalogHash,chunk.sequence,chunk.table,chunk.table,chunk.sequence-1,chunk.previousHash,chunk.table,chunk.sequence]},...chunk.statements];

test('the database refuses a receipt without this binding or while a waiting trigger exists in any letter case; completion is recorded only for a complete bound chain', async t => {
  // Failure modes recorded before the fix (external review round 2). (1) The binding lived only on the import identity and
  // the trigger condition only in SQL the new tool sends: an older importer resuming a bound import wrote receipts with its
  // own statement, with a waiting trigger present, and the identity kept lending them its binding. (2) Trigger names were
  // compared case-sensitively; SQLite identifiers are not, so APP_... escaped the condition. (3) Nothing recorded on the
  // target that every chunk had arrived; the post-import gate trusted the Auth phase alone.
  // Expected: each receipt row carries the binding, and guard triggers of the receipt schema itself (one check, in the
  // database) refuse any receipt whose binding is not the identity's and, for a bound identity, any receipt or identity
  // while a trigger named in the identity's list exists, compared without case. Completion is one statement that checks
  // the bound receipt count and every table head and records itself once.
  const {completeImport,importCompletionStatement}=transfer;
  assert.equal(typeof completeImport,'function');assert.equal(typeof importCompletionStatement,'function');
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-transfer-guarded',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'guarded-import',OTHER:'other-import'}}]}),telemetry:{enabled:false}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'),identity={snapshotId:'snapshot-1',catalogHash:small.hash},guard={importSchemaHash:'a'.repeat(64),absentTriggers:['waits_for_import','also_waits']};
  const guards=receiptSchema.filter(sql=>/^CREATE TRIGGER _d1_import_(state|chunk)_guard BEFORE INSERT ON _d1_import_(state|chunk) /.test(sql));
  assert.equal(guards.length,2,'the receipt schema carries its own guards');
  for(const sql of guards){assert.match(sql,/COLLATE NOCASE/);assert.doesNotMatch(sql,/\bLIKE\b/i);}
  for(const sql of [...receiptSchema,createStorageFixture(small,table)]) await db.prepare(sql).run();
  const counts=async()=>db.prepare('SELECT (SELECT count(*) FROM public__fixture) rows,(SELECT count(*) FROM _d1_import_chunk) receipts').first();
  const send=(target,list)=>target.batch(list.map(statement=>target.prepare(statement.sql).bind(...statement.params)));
  // The statement an unguarded caller sends is exactly the older one; the guarded one adds only the binding column.
  assert.equal(importBatchFor(chunk())[0].sql,OLDER_RECEIPT_SQL);
  const guarded=importBatchFor(chunk(),guard)[0];
  assert.doesNotMatch(guarded.sql,/sqlite_schema/,'one trigger check per receipt, in the database, not a second one in the statement');
  assert.equal(guarded.params.length,importBatchFor(chunk())[0].params.length+1);
  // A waiting trigger in another letter case keeps the identity from being written.
  await db.prepare('CREATE TRIGGER Also_Waits AFTER INSERT ON public__fixture BEGIN SELECT 1; END').run();
  await assert.rejects(beginImport(db,{...identity,...guard}),/copy import refused: a post-import trigger exists/);
  await db.prepare('DROP TRIGGER also_waits').run();
  assert.equal((await beginImport(db,{...identity,...guard})).status,'initialized');
  assert.deepEqual(await db.prepare('SELECT import_schema_hash h,absent_triggers a FROM _d1_import_state').first(),{h:guard.importSchemaHash,a:JSON.stringify(guard.absentTriggers)});
  const first=chunk(),second=chunk([row(2)],{sequence:1,previousHash:first.hash}),third=chunk([row(3)],{sequence:2,previousHash:second.hash});
  assert.equal((await applyChunk(db,small,first,guard)).status,'applied');
  assert.equal(await db.prepare('SELECT import_schema_hash FROM _d1_import_chunk').first('import_schema_hash'),guard.importSchemaHash,'the receipt row carries the binding');
  // (1) An older importer resuming this import: its receipt carries no binding, and the database refuses it, with and without a waiting trigger.
  await assert.rejects(send(db,olderBatch(second)),/copy import refused: receipt without this import binding/);
  await assert.rejects(applyChunk(db,small,second),/copy import refused/,'the unguarded library call is refused on a bound identity');
  await db.prepare('CREATE TRIGGER waits_for_import AFTER INSERT ON public__fixture BEGIN SELECT 1; END').run();
  await assert.rejects(send(db,olderBatch(second)),/copy import refused/);
  await db.prepare('DROP TRIGGER waits_for_import').run();
  await assert.rejects(send(db,importBatchFor(second,{...guard,importSchemaHash:'b'.repeat(64)})),/copy import refused: receipt without this import binding/);
  assert.deepEqual(await counts(),{rows:1,receipts:1});
  // (2) The same trigger name in another letter case is the same trigger to SQLite, and to the guard.
  await db.prepare('CREATE TRIGGER WAITS_FOR_IMPORT AFTER INSERT ON public__fixture BEGIN SELECT 1; END').run();
  await assert.rejects(applyChunk(db,small,second,guard),/copy import refused: a post-import trigger exists/);
  await db.prepare('DROP TRIGGER waits_for_import').run();
  assert.equal((await applyChunk(db,small,second,guard)).status,'applied');
  assert.deepEqual(await counts(),{rows:2,receipts:2});
  // An unbound identity (the library without a guard, or an older importer from the start) is not checked, as before;
  // a bound receipt is refused there, and a bound call never adopts it.
  const other=await mf.getD1Database('OTHER');
  for(const sql of [...receiptSchema,createStorageFixture(small,table)]) await other.prepare(sql).run();
  assert.equal((await beginImport(other,identity)).status,'initialized');
  await other.prepare('CREATE TRIGGER waits_for_import AFTER INSERT ON public__fixture BEGIN SELECT 1; END').run();
  assert.equal((await applyChunk(other,small,first)).status,'applied');
  await assert.rejects(send(other,importBatchFor(second,guard)),/copy import refused: receipt without this import binding/);
  await assert.rejects(applyChunk(other,small,second,guard),/binding/i);
  // (3) Completion: one statement that checks the bound receipt count and every table head, and records itself once.
  const heads=[[table,1,second.hash]],complete=extra=>completeImport(db,{...identity,importSchemaHash:guard.importSchemaHash,chunkCount:2,heads,...extra});
  await assert.rejects(complete({chunkCount:3}),/import completion refused/);
  await assert.rejects(complete({heads:[[table,1,first.hash]]}),/import completion refused/);
  await assert.rejects(complete({importSchemaHash:'b'.repeat(64)}),/import completion refused/);
  assert.equal(await db.prepare('SELECT completed_at FROM _d1_import_state').first('completed_at'),null,'a refused completion records nothing');
  const done=await complete();
  assert.equal(done.status,'completed');assert.match(done.completedAt,/^\d{4}-\d\d-\d\dT/);
  const again=await complete();
  assert.deepEqual([again.status,again.completedAt],['already-completed',done.completedAt],'written once');
  // The record never stands in for the check: once the chain changes, completion is refused.
  assert.equal((await applyChunk(db,small,third,guard)).status,'applied');
  await assert.rejects(complete(),/import completion refused/);
  // Receipts without the binding (written while the guard was dropped) never complete a bound import, and are not adopted.
  await db.prepare('DROP TRIGGER _d1_import_chunk_guard').run();
  const fourth=chunk([row(4)],{sequence:3,previousHash:third.hash});
  await send(db,olderBatch(fourth));
  await db.prepare(guards.find(sql=>sql.includes('_d1_import_chunk_guard'))).run();
  await assert.rejects(complete({chunkCount:4,heads:[[table,3,fourth.hash]]}),/import completion refused/);
  await assert.rejects(applyChunk(db,small,fourth,guard),/binding/i,'a receipt without the binding is not adopted as already applied');
  await assert.rejects(completeImport(other,{...identity,importSchemaHash:guard.importSchemaHash,chunkCount:1,heads:[[table,0,first.hash]]}),/import completion refused/,'an unbound identity never completes a bound import');
  // Bounds: one completion statement, within the hosted limits.
  const statement=importCompletionStatement({...identity,importSchemaHash:guard.importSchemaHash,chunkCount:2,heads});
  assert.ok(statement.params.length<=100&&Buffer.byteLength(statement.sql)<4000&&!/\bLIKE\b/i.test(statement.sql));
});

test('an identity that starts out marked complete is refused by the database; this tool always starts it uncompleted', async t => {
  // Failure mode recorded before the fix (external review round 3, finding 1). A target whose _d1_import_state gave
  // completed_at a DEFAULT (CURRENT_TIMESTAMP) got the completion marker when the identity was written, before any chunk;
  // the guard did not look at it. After a restore to that point the post-import gate and the freeze accepted an empty
  // import. Expected: the identity INSERT names completed_at as NULL, and the identity guard refuses a bound identity
  // whose marker is set at insert, whether by an explicit value or by a DEFAULT (NEW carries defaults in a BEFORE trigger).
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-transfer-marker',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'marker-default'}}]}),telemetry:{enabled:false}});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB'),identity={snapshotId:'snapshot-1',catalogHash:small.hash},guard={importSchemaHash:'a'.repeat(64),absentTriggers:['waits_for_import']};
  const altered=receiptSchema.map(sql=>sql.startsWith('CREATE TABLE _d1_import_state ')?sql.replace('completed_at TEXT','completed_at TEXT DEFAULT CURRENT_TIMESTAMP'):sql);
  assert.notDeepEqual(altered,receiptSchema);
  for(const sql of [...altered,createStorageFixture(small,table)]) await db.prepare(sql).run();
  const insert=(columns,values)=>db.prepare(`INSERT INTO _d1_import_state(id,snapshot_id,catalog_hash,import_schema_hash,absent_triggers${columns}) VALUES(1,?,?,?,?${values})`).bind(identity.snapshotId,identity.catalogHash,guard.importSchemaHash,JSON.stringify(guard.absentTriggers)).run();
  // A writer that omits the column gets the DEFAULT, and the guard sees it; so does one that sets it.
  await assert.rejects(insert('',''),/copy import refused: identity already marked complete/);
  await assert.rejects(insert(',completed_at',",'2026-10-02T00:00:00Z'"),/copy import refused: identity already marked complete/);
  assert.equal(await db.prepare('SELECT count(*) n FROM _d1_import_state').first('n'),0);
  // This tool names the column as NULL, so a DEFAULT never applies to its identity.
  assert.equal((await beginImport(db,{...identity,...guard})).status,'initialized');
  assert.equal(await db.prepare('SELECT completed_at FROM _d1_import_state').first('completed_at'),null);
});

test('real D1 import: exact readback, restart/replay, constraint rollback and conflicting receipts', async t => {
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const wranglerRequire=createRequire(require.resolve('wrangler/package.json'));
  const {Miniflare,convertV4MiniflareOptions}=wranglerRequire('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-transfer-test',
    modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',
    d1Databases:{DB:'offline-migration'}}]}),telemetry:{enabled:false}});
  try {
    const db=await mf.getD1Database('DB');
    for(const sql of [...receiptSchema,createStorageFixture(small,table)]) await db.prepare(sql).run();
    await beginImport(db,{snapshotId:'snapshot-1',catalogHash:small.hash});
    const first=chunk();
    await t.test('first import/readback uses actual D1 INTEGER and JSON storage',async()=>{
      const result=await applyChunk(db,small,first);assert.equal(result.status,'applied');
      const stored=await db.prepare('SELECT id,name,at,day,CAST(count AS TEXT) AS count,active,score,payload,aliases,optional FROM public__fixture').raw();
      assert.deepEqual(restoreRows(small,table,stored),[row(1)]);
    });
    await t.test('same chunk after process restart only reads its receipt',async()=>{
      const copy=JSON.parse(JSON.stringify(first));const result=await applyChunk(db,small,copy);
      assert.equal(result.status,'already-applied');assert.equal(result.rowsWritten,0);
    });
    await t.test('same sequence with different values is rejected without mutation',async()=>{
      await assert.rejects(applyChunk(db,small,chunk([row(1,{name:'conflict'})])),/conflict/i);
      assert.equal(await db.prepare('SELECT name FROM public__fixture').first('name'),row(1).name);
    });
    await t.test('failure anywhere in a batch rolls back earlier rows and receipt',async()=>{
      const x=chunk([row(2),row(1)],{sequence:1,previousHash:first.hash});
      await assert.rejects(applyChunk(db,small,x),/constraint|unique/i);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM public__fixture').first('n'),1);
      assert.equal(await db.prepare('SELECT count(*) AS n FROM _d1_import_chunk').first('n'),1);
    });
    await t.test('wrong chain/snapshot and modified saved statements are rejected',async()=>{
      const wrong=chunk([row(2)],{sequence:1,previousHash:'f'.repeat(64)});
      await assert.rejects(applyChunk(db,small,wrong),/constraint|chain/i);
      const wrongSnapshot=chunk([row(2)],{snapshotId:'other',sequence:1,previousHash:first.hash});
      await assert.rejects(applyChunk(db,small,wrongSnapshot),/snapshot|constraint/i);
      const altered=structuredClone(first);altered.statements[0].sql='DELETE FROM public__fixture';
      await assert.rejects(applyChunk(db,small,altered),/integrity/i);
    });
    await t.test('ambiguous response requires receipt reconciliation, never an automatic second write',async()=>{
      const second=chunk([row(2)],{sequence:1,previousHash:first.hash});let batches=0;
      const uncertain={prepare:db.prepare.bind(db),async batch(stmts){batches++;await db.batch(stmts);throw new Error('network outcome unknown');}};
      await assert.rejects(applyChunk(uncertain,small,second),/network outcome unknown/);
      assert.equal(batches,1);
      assert.equal((await applyChunk(db,small,second)).status,'already-applied');
      assert.equal(await db.prepare('SELECT count(*) AS n FROM public__fixture').first('n'),2);
    });
    await t.test('replay also verifies the live import identity',async()=>{
      await db.prepare("UPDATE _d1_import_state SET snapshot_id='unexpected' WHERE id=1").run();
      try {await assert.rejects(applyChunk(db,small,first),/snapshot|identity/i);}
      finally {await db.prepare("UPDATE _d1_import_state SET snapshot_id='snapshot-1' WHERE id=1").run();}
    });
    await t.test('every catalog storage shape compiles on real D1',async()=>{
      for(const t of full.tables) {
        await db.prepare(createStorageFixture(full,t.key)).run();
        if(t.key==='public.song')for(const statement of songSearchSchemaStatements)await db.prepare(statement.sql).run();
        const values=Object.fromEntries(t.columns.map(c=>[c.name,c.enumValues?.[0] ?? ({
          uuid:row(1).id,text:'日本語 🎵',date:'2024-02-29','timestamp with time zone':row(1).at,
          boolean:'true',smallint:'32767',integer:'2147483647',bigint:'9223372036854775807',real:'0.5',
          jsonb:row(1).payload,'text[]':row(1).aliases,'uuid[]':JSON.stringify({dimensions:'[1:1]',items:[row(1).id]})
        })[c.type]]));
        const prepared=prepareChunk(full,{snapshotId:'full-fixture',catalogHash:full.hash,table:t.key,sequence:0,previousHash:null,rows:[values]});
        await db.batch(prepared.statements.map(s=>db.prepare(s.sql).bind(...s.params)));
        const projection=t.columns.map(c=>c.type==='bigint'?`CAST("${c.name}" AS TEXT)`:`"${c.name}"`).join(',');
        const read=await db.prepare(`SELECT ${projection} FROM "${t.target}"`).raw();
        assert.deepEqual(restoreRows(full,t.key,read),[values],t.key);
      }
    });
    await t.test('an existing database cannot silently accept a different snapshot',async()=>{
      await assert.rejects(beginImport(db,{snapshotId:'other',catalogHash:small.hash}),/snapshot|conflict/i);
    });
  } finally {await mf.dispose();}
});

test('song import replay rejects missing expected songs without writing or retrying',async()=>{
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const wranglerRequire=createRequire(require.resolve('wrangler/package.json'));
  const {Miniflare,convertV4MiniflareOptions}=wranglerRequire('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'song-replay-completeness',
    modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',
    d1Databases:{DB:'offline-song-replay'}}]}),telemetry:{enabled:false}});
  try {
    const db=await mf.getD1Database('DB'),songTable=full.tables.find(t=>t.key==='public.song');
    for(const sql of [...receiptSchema,createStorageFixture(full,songTable.key),...songSearchSchemaStatements.map(s=>s.sql)])await db.prepare(sql).run();
    const rows=[1,2].map(i=>Object.fromEntries(songTable.columns.map(c=>[c.name,c.name==='id'?row(i).id:c.nullable?null:c.enumValues?.[0]??({text:'Replay song '+i,boolean:'false',jsonb:'{}','timestamp with time zone':row(i).at})[c.type]])));
    const prepared=prepareChunk(full,{snapshotId:'song-replay',catalogHash:full.hash,table:songTable.key,sequence:0,previousHash:null,rows});
    await beginImport(db,{snapshotId:'song-replay',catalogHash:full.hash});
    let writes=0;
    const metered={prepare:db.prepare.bind(db),batch:statements=>{writes++;return db.batch(statements);}};
    assert.equal((await applyChunk(metered,full,prepared)).status,'applied');
    const replay=await applyChunk(metered,full,prepared);
    assert.equal(replay.status,'already-applied');assert.equal(replay.rowsWritten,0);assert.equal(writes,1);
    // Delete one, then every expected song. FK cascades remove derived rows too.
    for(const source of rows) {
      await db.prepare('DELETE FROM public__song WHERE id=?').bind(source.id).run();
      await assert.rejects(applyChunk(metered,full,prepared),/derived|index|verification/i);
      assert.equal(writes,1,'replay failure must not recreate data or retry writes');
      assert.equal(await db.prepare('SELECT count(*) n FROM public__song WHERE id=?').bind(source.id).first('n'),0);
    }
    assert.equal(await db.prepare('SELECT count(*) n FROM app_song_search_document').first('n'),0);
    assert.equal(await db.prepare('SELECT count(*) n FROM app_song_search_trigram').first('n'),0);
    assert.equal(await db.prepare('SELECT count(*) n FROM _d1_import_chunk').first('n'),1);
    // Conditional moderation may legitimately plan an ID it did not create.
    const conditional=prepareSongSearch([{id:rows[0].id,title:rows[0].canonical_title}]);
    const result=await db.batch(conditional.statements.map(s=>db.prepare(s.sql).bind(...s.params)));
    assert.equal(result.at(-1).results[0].verified,1);
    assert.equal(result.reduce((n,r)=>n+r.meta.rows_written,0),0);
  }finally{await mf.dispose();}
});

test('a timestamp or date the wire cannot carry is refused naming table and column, never altered',async()=>{
  // Failure mode: to_char() returned NULL for infinity and dropped the BC era, so a
  // nullable column lost its value silently and the copy proof then accepted it.
  const require=createRequire(new URL('../../packages/db/package.json',import.meta.url));
  const {PGlite}=require('@electric-sql/pglite');const pg=new PGlite();
  try {
    await pg.exec('CREATE TABLE fixture(id uuid PRIMARY KEY,name text NOT NULL,at timestamptz NOT NULL,day date NOT NULL,count bigint NOT NULL,active boolean NOT NULL,score real NOT NULL,payload jsonb NOT NULL,aliases text[] NOT NULL,optional text)');
    const cases=[['at',"'infinity'"],['at',"'-infinity'"],['at',"'0044-03-15 12:00:00+00 BC'"],['at',"'12345-01-01 00:00:00+00'"],['day',"'infinity'"],['day',"'0044-03-15 BC'"],['day',"'10000-01-01'"]];
    for(const [i,[column,value]] of cases.entries()) {
      const r=row(i+1),at=column==='at'?value:`'${r.at}'`,day=column==='day'?value:`'${r.day}'`;
      await pg.query(`INSERT INTO fixture VALUES($1,$2,${at},${day},$3,true,$4,$5,'{a}',NULL)`,[r.id,r.name,r.count,r.score,r.payload]);
    }
    const q=createExportQuery(small,table,{limit:100,maxBytes:131072}),page=(await pg.query(q.sql,q.params)).rows[0];
    assert.equal(page.rows,cases.length);
    for(const [i,[column]] of cases.entries()) {
      const source=page.payload[i];
      assert.notEqual(source[column],null,'never exported as NULL');
      assert.doesNotMatch(String(source[column]),/^\d{4}-\d\d-\d\d/,'never exported as a different in-range value');
      let error;
      try {prepareChunk(small,{snapshotId:'snapshot-1',catalogHash:small.hash,table,sequence:0,previousHash:null,rows:[source]});} catch(e) {error=e;}
      assert.ok(error instanceof TransferValueError,'refused explicitly');
      assert.deepEqual([error.table,error.column],[table,column]);
      assert.match(error.message,/unrepresentable/i);
      assert.equal(error.keySha256,copyHash([source.id]));
      assert.deepEqual(error.primaryKey,[source.id]);
      assert.ok(!error.message.includes(source.id),'the key is hashed, not named');
    }
    // The ordinary boundaries still pass unchanged.
    await pg.query("INSERT INTO fixture VALUES('00000000-0000-4000-8000-000000000099','edge','0001-01-01 00:00:00+00','9999-12-31',1,true,0.5,'{}','{a}',NULL)");
    const after=createExportQuery(small,table,{after:[row(cases.length).id],limit:1,maxBytes:131072}),edge=(await pg.query(after.sql,after.params)).rows[0].payload[0];
    assert.deepEqual([edge.at,edge.day],['0001-01-01T00:00:00.000000Z','9999-12-31']);
    assert.equal(chunk([edge]).rowCount,1);
  } finally {await pg.close();}
});

test('real PostgreSQL source projection: repeatable keyset pages and byte withholding',async()=>{
  const require=createRequire(new URL('../../packages/db/package.json',import.meta.url));
  const {PGlite}=require('@electric-sql/pglite');const pg=new PGlite();
  try {
    await pg.exec('CREATE TABLE fixture(id uuid PRIMARY KEY,name text NOT NULL,at timestamptz NOT NULL,day date NOT NULL,count bigint NOT NULL,active boolean NOT NULL,score real NOT NULL,payload jsonb NOT NULL,aliases text[] NOT NULL,optional text)');
    for(const i of [1,2]) {const r=row(i);await pg.query('INSERT INTO fixture VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[r.id,r.name,r.at,r.day,r.count,true,r.score,r.payload,'{Akari,NULL,あかり}',null]);}
    const q=createExportQuery(small,table,{limit:1,maxBytes:131072});
    const page=(await pg.query(q.sql,q.params)).rows[0];assert.equal(page.rows,1);assert.equal(page.payload[0].id,row(1).id);
    const prepared=chunk(page.payload);assert.deepEqual(restoreRows(small,table,prepared.rows),[row(1,{payload:page.payload[0].payload})]);
    const next=createExportQuery(small,table,{after:[row(1).id],limit:1,maxBytes:131072});
    assert.equal((await pg.query(next.sql,next.params)).rows[0].payload[0].id,row(2).id);
    const capped=createExportQuery(small,table,{limit:1,maxBytes:100});
    const blocked=(await pg.query(capped.sql,capped.params)).rows[0];assert.equal(blocked.payload,null);assert.ok(blocked.bytes>100);
  } finally {await pg.close();}
});

test('every import reserves the actual serialized batch plus wrapper, including receipt and auxiliary SQL',()=>{
 const x=chunk([row(1)]);assert.ok(x.bytes>x.sourceBytes,'ordinary tables must reserve repeated bindings and receipt, not source core only');
 assert.equal(x.bytes,Buffer.byteLength(JSON.stringify({batch:importBatchFor(x)}))+4096);
 assert.throws(()=>chunk([row(1)],{maxChunkBytes:x.bytes-1}),/command.*byte|byte.*bound/i);
 assert.equal(importBatchFor(x).length,x.statements.length+1);
});

test('transfer requires size_after on every receipt before another operation',async()=>{
 let calls=0;const db={prepare(){return{all:async()=>{calls++;return{success:true,meta:{rows_read:0,rows_written:0},results:[]}}}}};
 await assert.rejects(beginImport(db,{snapshotId:'snapshot-1',catalogHash:small.hash}),/receipt/i);assert.equal(calls,1);
});

test('source keyset binds lossless wire strings as text before boolean/date/integer casts',()=>{
 const boolean=createExportQuery(full,'cursor_review.config',{after:['true'],limit:1});assert.match(boolean.sql,/\$1::text::boolean/);assert.equal(boolean.params[0],'true');
 const uuid=createExportQuery(small,table,{after:[row(1).id],limit:1});assert.match(uuid.sql,/\$1::text::uuid/);
});

test('import initialization refuses a nonzero write read-receipt before any follow-up',async()=>{
 let calls=0;const db={prepare(){return{all:async()=>{calls++;return{success:true,meta:{rows_read:0,rows_written:1,size_after:0},results:[]}}}}};
 await assert.rejects(beginImport(db,{snapshotId:'snapshot-1',catalogHash:small.hash}),/read receipt/i);assert.equal(calls,1);
});
