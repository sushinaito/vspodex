import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createContract,createStorageFixture,receiptSchema,beginImport,applyChunk,prepareChunk,completeImport} from './transfer.mjs';
import {createCopyManifest,dependencyOrder,copyHash,createTableStream,validateCopyManifest,schemaFingerprint,createsProviderInternalObject} from './copy-manifest.mjs';
import {readTargetSchema,verifyCopy} from './copy-verifier.mjs';
import * as verifier from './copy-verifier.mjs';
import {freezeCopy,inspectCopyFreeze,releaseCopyFreeze,copyFreezeSqlFiles,copyReleaseSqlFiles} from './copy-freeze.mjs';
import * as operatorFiles from './copy-freeze.mjs';

const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const column=(name,type,nullable=false)=>({name,type,typeSchema:'pg_catalog',typeName:type,nullable,position:1,default:null,identity:'',generated:'',collation:null});
const relation=(name,columns,primaryKey,foreign=[])=>({schema:'public',name,kind:'r',rls:true,forceRls:false,columns,constraints:[{kind:'p',name:name+'_pkey',columns:primaryKey},...foreign],indexes:[],triggers:[],policies:[]});
const small={version:1,functions:[],enums:[],tables:[relation('child',[column('name','text'),column('parent','uuid'),column('big','bigint'),column('at','timestamp with time zone'),column('value','text',true)],['parent','name'],[{kind:'f',columns:['parent'],refSchema:'public',refTable:'parent',refColumns:['id']}]),relation('empty',[column('id','uuid')],['id']),relation('parent',[column('id','uuid')],['id'])]},contract=createContract(small);
const pins={sourceId:id(1),namespace:'copy-local',generation:id(2),snapshotId:'copy-local-1',catalogHash:contract.hash,sourceSnapshot:'123:456:'};
const auth={sourceId:pins.sourceId,namespace:pins.namespace,generation:pins.generation,snapshotId:pins.snapshotId,catalogHash:pins.catalogHash,identities:[],events:[]};
const sourceRow={name:'日本語 雪 🎶',parent:id(3),big:'9223372036854775807',at:'2026-09-29T00:00:00.000001Z',value:null};
const page=(rows,after=null)=>({after,limit:100,maxBytes:262144,result:{rows:rows.length,bytes:rows.length?Buffer.byteLength(JSON.stringify(rows))+20:2,payload:rows}});
const inputs=()=>[{key:'public.child',pages:[page([sourceRow]),page([],[id(3),sourceRow.name])]},{key:'public.empty',pages:[page([])]},{key:'public.parent',pages:[page([{id:id(3)}]),page([],[id(3)])]}];
/** Manifest plus the page references its builder emitted (what the page index file holds). */
async function make(targetSchema=[],extra={}) {
 const references=new Map();
 const manifest=await createCopyManifest(small,{pins,authManifest:auth,targetSchema,tables:inputs(),onReference:r=>{references.set(r.table,[...(references.get(r.table)??[]),r]);},...extra});
 return Object.assign(manifest,{[REFS]:references});
}
const REFS=Symbol('references');
/** Page source for verification: one page at a time, each with its manifest reference. */
const pagesOf=(manifest,tables=inputs())=>async function*(key){const list=tables.find(t=>t.key===key).pages,refs=manifest[REFS].get(key);for(let i=0;i<Math.max(list.length,refs.length);i++)yield{page:list[i],reference:refs[i]??null};};
const clean=manifest=>{const{[REFS]:_,...plain}=manifest;return plain;};
async function target(t) {
 const req=createRequire(new URL('../../apps/web/package.json',import.meta.url)),wr=createRequire(req.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=wr('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-proof-test',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'copy-proof'}}]}),telemetry:{enabled:false}});t.after(()=>mf.dispose());
 const db=await mf.getD1Database('DB');
 for(const sql of [...receiptSchema,...contract.tables.map(x=>createStorageFixture(contract,x.key)),`CREATE TABLE app_auth_sync_control(id INTEGER PRIMARY KEY,source_id TEXT,namespace TEXT,generation TEXT,snapshot_id TEXT,catalog_hash TEXT,manifest TEXT,phase TEXT)`])await db.prepare(sql).run();
 await db.prepare('INSERT INTO app_auth_sync_control VALUES(1,?,?,?,?,?,?,?)').bind(pins.sourceId,pins.namespace,pins.generation,pins.snapshotId,pins.catalogHash,JSON.stringify(auth),'identity-ready').run();
 // The import identity is bound to the schema the rows are imported on (here the final one: nothing is deferred).
 const manifest=await make((await readTargetSchema(db)).schema),guard={importSchemaHash:manifest.importSchemaHash,absentTriggers:manifest.deferredTriggers};await beginImport(db,{...pins,...guard});
 for(const table of inputs()){const stream=createTableStream(small,{pins,key:table.key});for(const p of table.pages){const{chunk}=stream.accept(p);if(chunk)await applyChunk(db,contract,chunk,guard);}}
 await completeImport(db,{snapshotId:pins.snapshotId,catalogHash:pins.catalogHash,importSchemaHash:manifest.importSchemaHash,chunkCount:manifest.chunkCount,heads:manifest.tables.filter(x=>x.chunkCount).map(x=>[x.key,x.chunkCount-1,x.headChunkHash])});
 return{db,manifest,pages:pagesOf(manifest)};
}
const statementsOf=file=>operatorFiles.parseCopySqlFile(file.text);
/** Statement by statement, stopping at the first error: the least atomic way an operator could apply a file. */
const applyFiles=async(db,files)=>{for(const file of files)for(const sql of statementsOf(file))await db.prepare(sql).run();};
/** One file, one D1 batch: how wrangler 4.141 `d1 execute --local --file` applies it (the remote import restores the database when a file fails). */
const applyFilesAtomic=async(db,files)=>{for(const file of files)await db.batch(statementsOf(file).map(sql=>db.prepare(sql)));};

test('every application table, including empties, has a deterministic FK order with external Auth prerequisite',()=>{
 const order=dependencyOrder(catalog);assert.equal(order.tables.length,catalog.tables.filter(x=>x.kind==='r').length);assert.ok(order.external.some(x=>x.parent==='auth.users'));
 const rank=new Map(order.tables.map((x,i)=>[x,i]));for(const t of catalog.tables.filter(x=>x.kind==='r'))for(const f of t.constraints.filter(x=>x.kind==='f'&&x.refSchema!=='auth'))assert.ok(rank.get(f.refSchema+'.'+f.refTable)<rank.get(t.schema+'.'+t.name));
 assert.deepEqual(dependencyOrder(small).tables,['public.empty','public.parent','public.child']);
 const cycle=structuredClone(small);cycle.tables[2].constraints.push({kind:'f',columns:['id'],refSchema:'public',refTable:'child',refColumns:['parent']});assert.throws(()=>dependencyOrder(cycle),/cycle/i);
});

test('manifest rejects missing table/EOF/cursor, duplicate PK, withheld bytes and binding drift; it holds no row data',async()=>{
 const m=await make();assert.match(m.hash,/^[a-f0-9]{64}$/);assert.equal(m.rowCount,2);assert.equal(m.tables[0].key,'public.empty');assert.equal(m.tables[0].chunkCount,0);
 assert.equal(JSON.stringify(clean(m)).includes(sourceRow.name),false,'no row value is held by the manifest');
 assert.deepEqual(Object.keys(m[REFS].get('public.child')[0]).sort(),['bytes','chunkHash','commandBytes','index','pageHash','previousChunkHash','previousPageHash','queryHash','rows','sequence','table']);
 for(const mutate of [x=>x.tables.pop(),x=>x.tables[0].pages.pop(),x=>x.tables[0].pages[1].after.reverse(),x=>x.tables[0].pages[0].result.payload=null,x=>x.tables[0].pages[0].result.rows=2,x=>x.tables[0].pages[0].result.bytes=1,x=>x.authManifest.generation=id(9),x=>x.pins.catalogHash='f'.repeat(64)]){const x={pins:structuredClone(pins),authManifest:structuredClone(auth),targetSchema:[],tables:inputs()};mutate(x);await assert.rejects(createCopyManifest(small,x));}
 const duplicate=inputs();duplicate[0].pages.splice(1,0,page([sourceRow],[id(3),sourceRow.name]));await assert.rejects(make([],{tables:duplicate}),/duplicate/i);
 const reordered=await make([],{tables:inputs().reverse()});assert.equal(m.hash,reordered.hash);
 // The document itself: any edited field, total or summary breaks the whole-copy hash.
 assert.equal(validateCopyManifest(small,clean(m)).hash,m.hash);
 for(const mutate of [x=>x.rowCount++,x=>x.tables[2].rowCount++,x=>x.tables[1].referencesHash='0'.repeat(64),x=>x.tables.reverse(),x=>x.pins.sourceSnapshot='1:2:',x=>x.version=1])assert.throws(()=>{const x=structuredClone(clean(m));mutate(x);validateCopyManifest(small,x);},/integrity/);
});

test('streamed pages must equal the manifest references: a changed, missing, extra or reordered page fails',async()=>{
 const m=await make(),verify=async tables=>{for(const t of tables){const stream=createTableStream(small,{pins,key:t.key,expected:m.tables.find(x=>x.key===t.key)}),refs=m[REFS].get(t.key);t.pages.forEach((p,i)=>stream.accept(p,refs[i]??null));stream.finish();}};
 await verify(inputs());
 const changed=inputs();changed[0].pages[0].result.payload[0]={...sourceRow,value:'changed'};await assert.rejects(verify(changed),/mismatch/);
 const missing=inputs();missing[2].pages.pop();await assert.rejects(verify(missing),/mismatch|terminal/);
 const extra=inputs();extra[2].pages.push(page([],[id(3)]));await assert.rejects(verify(extra),/terminal/);
 const reordered=inputs();reordered[2].pages.reverse();await assert.rejects(verify(reordered),/cursor|mismatch/);
});

test('real workerd exact copy comparison verifies immutable pins/receipts, typed values, counts and atomic snapshot',async t=>{
 const{db,manifest,pages}=await target(t);const result=await verifyCopy(db,small,clean(manifest),{pages});
 assert.equal(result.status,'application-copy-verified');assert.equal(result.applicationRows,2);assert.equal(result.calls,1);assert.equal(result.rowsWritten,0);assert.ok(result.sizeAfter>0);assert.equal(result.consistency,'atomic-read-batch');assert.equal(result.identityReadyIsCopyProof,false);
 assert.equal(result.manifestHash,manifest.hash);assert.equal(result.generation,pins.generation);assert.match(result.hash,/^[a-f0-9]{64}$/);
});

test('target edits, deletion, extra rows, extra receipts, stale restore and altered schema fail proof',async t=>{
 const{db,manifest,pages}=await target(t);
 const changes=[['UPDATE public__child SET big=9223372036854775806','UPDATE public__child SET big=9223372036854775807'],["INSERT INTO public__empty VALUES('"+id(7)+"')",'DELETE FROM public__empty'],['DELETE FROM public__child',null],["UPDATE app_auth_sync_control SET generation='"+id(8)+"'","UPDATE app_auth_sync_control SET generation='"+pins.generation+"'"],["INSERT INTO _d1_import_chunk(table_name,sequence,chunk_hash,previous_hash,row_count,admitted,import_schema_hash) SELECT 'public.unknown',0,'x',NULL,1,1,import_schema_hash FROM _d1_import_state","DELETE FROM _d1_import_chunk WHERE table_name='public.unknown'"],["CREATE TABLE unexpected(id INTEGER)",'DROP TABLE unexpected']];
 for(const[change,undo]of changes){await db.prepare(change).run();await assert.rejects(verifyCopy(db,small,manifest,{pages}));if(undo)await db.prepare(undo).run();else{const row=prepareChunk(contract,{snapshotId:pins.snapshotId,catalogHash:contract.hash,table:'public.child',sequence:0,previousHash:null,rows:[sourceRow]});await db.batch(row.statements.map(s=>db.prepare(s.sql).bind(...s.params)));}}
});

test('incomplete auxiliary checks cannot become copy success; immutable requests and finite bounds reject pre-dispatch',async t=>{
 const{db,manifest,pages}=await target(t),m=await make(manifest.targetSchema,{requiredAuxiliary:['search-index']});const r=await verifyCopy(db,small,m,{pages:pagesOf(m)});assert.equal(r.status,'incomplete');assert.deepEqual(r.pending,['auxiliary:search-index']);
 let calls=0;const counted={prepare:db.prepare.bind(db),batch:s=>{calls++;return db.batch(s);}};
 const changed=inputs();changed[2].pages[0].result.payload[0]={id:id(99)};await assert.rejects(verifyCopy(counted,small,manifest,{pages:pagesOf(manifest,changed)}),/mismatch/i);assert.equal(calls,0);
 const header=structuredClone(clean(manifest));header.rowCount=3;await assert.rejects(verifyCopy(counted,small,header,{pages}),/integrity/i);assert.equal(calls,0);
 await assert.rejects(verifyCopy(counted,small,manifest),/page source/i);assert.equal(calls,0);
 await assert.rejects(verifyCopy(counted,small,manifest,{pages,maxRequestBytes:10}),/bound/i);assert.equal(calls,0);
 const aborted=new AbortController();aborted.abort();await assert.rejects(verifyCopy(counted,small,manifest,{pages,signal:aborted.signal}));assert.equal(calls,0);
});

test('bad/lost D1 receipt never retries; read metadata must include size_after and zero writes',async t=>{
 const{db,manifest,pages}=await target(t);
 for(const mutate of [r=>delete r[0].meta.size_after,r=>r[0].meta.rows_written=1,r=>r[0].meta.rows_read=-1,r=>r.pop()]){let calls=0;const bad={prepare:db.prepare.bind(db),async batch(s){calls++;const r=await db.batch(s);mutate(r);return r}};await assert.rejects(verifyCopy(bad,small,manifest,{pages}),/receipt/i);assert.equal(calls,1);}
 // A lost reply is another matter (next test); with the repeats switched off it is one call as before.
 let calls=0;await assert.rejects(verifyCopy({prepare:db.prepare.bind(db),async batch(){calls++;throw Error('lost response')}},small,manifest,{pages,readRetries:0}),/lost/);assert.equal(calls,1);
 assert.equal(copyHash({...pins}),copyHash({...pins}));
});

test('a read-only proof request whose reply is lost is repeated a bounded number of times; a received reply is never asked again and a mismatch stays a mismatch',async t=>{
 // Failure mode recorded before the fix (hosted rehearsal 2, 2026-10-02): one proof batch hit the transport's 30 s client
 // timeout 80 seconds into a 15-minute proof. The verifier reported it as "the target does not match the manifest" and the
 // operation was closed as not proven, so the freeze had to be released, emitted and applied again. The proof statements
 // write nothing (every receipt must show zero rows written) and the freeze guards block writers, so a lost reply leaves no
 // unknown commit: the never-retry rule protects writes. Expected: a bounded repeat of the same read-only request; a call
 // that still fails is reported as a failed call, never as differing values; a reply that was received is judged once.
 const{isCopyCallError,COPY_VERIFY_LIMITS}=verifier;
 assert.equal(typeof isCopyCallError,'function');assert.equal(COPY_VERIFY_LIMITS.readRetries,2);
 const{db,manifest,pages}=await target(t),fast={retryDelayMs:0};
 let calls=0,lose=0;const flaky={prepare:db.prepare.bind(db),async batch(s){calls++;if(lose>0){lose--;throw Error('transport reply lost');}return db.batch(s);}};
 lose=1;const once=await verifyCopy(flaky,small,manifest,{pages,...fast});
 assert.deepEqual([once.status,once.readRetries,calls],['application-copy-verified',1,2]);
 assert.equal((await verifyCopy(db,small,manifest,{pages})).readRetries,0);
 // No reply at all: the first attempt and the bounded repeats, then a call failure that carries the cause.
 calls=0;lose=99;await assert.rejects(verifyCopy(flaky,small,manifest,{pages,...fast}),error=>isCopyCallError(error)&&/transport reply lost/.test(error.message)&&!/mismatch/i.test(error.message));assert.equal(calls,1+COPY_VERIFY_LIMITS.readRetries);
 calls=0;lose=99;await assert.rejects(verifyCopy(flaky,small,manifest,{pages,...fast,readRetries:1}),isCopyCallError);assert.equal(calls,2);
 await assert.rejects(verifyCopy(flaky,small,manifest,{pages,readRetries:3}),/bound/i,'the repeats themselves are bounded');
 // A reply that arrived is never asked again: differing values, also after a lost reply, are a mismatch and not a call failure.
 const changed=inputs();changed[0].pages[0].result.payload[0]={...sourceRow,value:'changed'};
 calls=0;lose=1;await assert.rejects(verifyCopy(flaky,small,manifest,{pages:pagesOf(manifest,changed),...fast}),error=>/mismatch/i.test(error.message)&&!isCopyCallError(error));assert.equal(calls,0,'refused against the manifest before any request');
 await db.prepare("UPDATE public__child SET value='changed on the target'").run();
 calls=0;lose=1;await assert.rejects(verifyCopy(flaky,small,manifest,{pages,...fast}),error=>/mismatch/i.test(error.message)&&!isCopyCallError(error));assert.equal(calls,2,'one lost reply, one received reply, no third request');
 await db.prepare('UPDATE public__child SET value=NULL').run();
 // A receipt that arrived but is not a clean read-only receipt is not repeated either.
 calls=0;await assert.rejects(verifyCopy({prepare:db.prepare.bind(db),async batch(s){calls++;const r=await db.batch(s);r[0].meta.rows_written=1;return r;}},small,manifest,{pages,...fast}),error=>/receipt/i.test(error.message)&&!isCopyCallError(error));assert.equal(calls,1);
 // An abort is not a lost reply.
 const abort=new AbortController();calls=0;await assert.rejects(verifyCopy({prepare:db.prepare.bind(db),async batch(){calls++;abort.abort(Error('operator stop'));throw Error('socket closed');}},small,manifest,{pages,...fast,signal:abort.signal}),/operator stop/);assert.equal(calls,1);
 // Under a freeze the single reads that prove the freeze before and after are repeated the same way, and the freeze is still proven at the end.
 const operationId=id(58);await freezeCopy(db,small,manifest,{operationId});const proof=await inspectCopyFreeze(db,small,manifest,{operationId});
 let reads=0;const loseRead=new Set([1,4]),native=new WeakMap();
 const wrap=statement=>{const wrapped={bind:(...v)=>wrap(statement.bind(...v)),all:async()=>{reads++;if(loseRead.has(reads))throw Error('transport reply lost');return statement.all();}};native.set(wrapped,statement);return wrapped;};
 const frozen=await verifyCopy({prepare:sql=>wrap(db.prepare(sql)),batch:list=>db.batch(list.map(statement=>native.get(statement)))},small,manifest,{pages,freeze:proof,...fast});
 assert.deepEqual([frozen.status,frozen.readRetries],['application-copy-verified',2]);
 // A freeze released while the proof runs is still a failed proof, whatever was repeated.
 let released=false;lose=1;const interrupt={prepare:db.prepare.bind(db),async batch(s){if(lose>0){lose--;throw Error('transport reply lost');}const result=await db.batch(s);if(!released){released=true;await releaseCopyFreeze(db,small,manifest,{operationId});}return result;}};
 await assert.rejects(verifyCopy(interrupt,small,manifest,{pages,freeze:proof,maxStatements:3,...fast}),error=>/freeze|schema/i.test(error.message)&&!isCopyCallError(error));
});

test('actual full schema remains reparsable for restore table rename with Cursor capture trigger installed',async t=>{
 const{buildSchema}=await import('./schema.mjs');const req=createRequire(new URL('../../apps/web/package.json',import.meta.url)),wr=createRequire(req.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=wr('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-restore-schema',modules:true,script:'export default{fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'copy-restore-schema'}}]}),telemetry:{enabled:false}});t.after(()=>mf.dispose());const db=await mf.getD1Database('DB');
 for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
 await db.prepare('ALTER TABLE public__stream_viewer_snapshot RENAME TO copy_renamed_viewer_snapshot').run();
 assert.equal(await db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='copy_renamed_viewer_snapshot'").first('n'),1);
});


test('persistent freeze blocks every ordinary mutation and permits bounded multi-batch proof then exact release',async t=>{
 const{db,manifest,pages}=await target(t),operationId=id(40);
 const frozen=await freezeCopy(db,small,manifest,{operationId});assert.equal(frozen.status,'frozen');assert.equal(frozen.operationId,operationId);assert.ok(frozen.rowsWritten>0);
 for(const sql of ["UPDATE public__child SET value='changed'",'DELETE FROM public__parent',"INSERT INTO public__empty VALUES('"+id(7)+"')","UPDATE app_auth_sync_control SET phase='closed'","DELETE FROM _d1_import_chunk",'DELETE FROM app_copy_freeze'])await assert.rejects(db.prepare(sql).run(),/copy frozen/i);
 const proof=await inspectCopyFreeze(db,small,manifest,{operationId});assert.equal(proof.status,'frozen');
 const result=await verifyCopy(db,small,manifest,{pages,freeze:proof,maxStatements:3});assert.equal(result.status,'application-copy-verified');assert.equal(result.consistency,'persistent-write-freeze');assert.ok(result.calls>1);assert.equal(result.freezeOperationId,operationId);
 const released=await releaseCopyFreeze(db,small,manifest,{operationId});assert.equal(released.status,'released');assert.equal((await readTargetSchema(db)).hash,manifest.targetSchemaHash);await db.prepare("UPDATE public__child SET value='allowed'").run();
 await assert.rejects(verifyCopy(db,small,manifest,{pages,freeze:proof}),/freeze/i);
 await assert.rejects(freezeCopy(db,small,manifest,{operationId}),/unique|constraint/i);
});

test('lost freeze receipt is reconciled without retry, stale restore/fence IDs fail and release interference invalidates proof',async t=>{
 const{db,manifest,pages}=await target(t),operationId=id(41);let calls=0;
 const lost={prepare:db.prepare.bind(db),async batch(s){calls++;await db.batch(s);throw Error('lost freeze response')}};
 await assert.rejects(freezeCopy(lost,small,manifest,{operationId}),/lost/);assert.equal(calls,1);
 const proof=await inspectCopyFreeze(db,small,manifest,{operationId});assert.equal(proof.status,'frozen');
 await assert.rejects(inspectCopyFreeze(db,small,manifest,{operationId:id(42)}),/freeze/i);
 let released=false;const interrupt={prepare:db.prepare.bind(db),async batch(s){const result=await db.batch(s);if(!released){released=true;await releaseCopyFreeze(db,small,manifest,{operationId});}return result;}};
 await assert.rejects(verifyCopy(interrupt,small,manifest,{pages,freeze:proof,maxStatements:3}),/freeze|schema/i);
});

test('verification streams: groups are sent while later pages are still unread, under the request bounds',async t=>{
 const{db,manifest,pages}=await target(t),operationId=id(46);await freezeCopy(db,small,manifest,{operationId});
 let yielded=0,maxStatements=0,maxBytes=0;const seen=[];
 const counted=async function*(key){for await(const item of pages(key)){yielded++;yield item;}};
 const metered={prepare:db.prepare.bind(db),async batch(s){seen.push(yielded);maxStatements=Math.max(maxStatements,s.length);return db.batch(s);}};
 const result=await verifyCopy(metered,small,manifest,{pages:counted,freeze:await inspectCopyFreeze(db,small,manifest,{operationId}),maxStatements:2});
 assert.equal(result.status,'application-copy-verified');assert.ok(maxStatements<=2);
 assert.ok(seen.some(n=>n<yielded),'a group was dispatched before every page had been read');
 await releaseCopyFreeze(db,small,manifest,{operationId});
});

test('operator-applied freeze files produce exactly the binding freeze, gate their order, and release to the baseline',async t=>{
 const{db,manifest,pages}=await target(t),operationId=id(47),baseline=(await readTargetSchema(db)).hash;
 const freeze=copyFreezeSqlFiles(small,manifest,{operationId,maxFileBytes:3000}),release=copyReleaseSqlFiles(small,manifest,{operationId,maxFileBytes:3000});
 assert.ok(freeze.files.length>1&&freeze.files.every(f=>f.bytes<=3000),'several small files');
 assert.ok(copyFreezeSqlFiles(small,manifest,{operationId}).files.every(f=>f.bytes<=90000));
 // Out of order: the second file refuses before the control row exists.
 await assert.rejects(applyFiles(db,[freeze.files[1]]),/no such table|JSON|out of order/i);assert.equal((await readTargetSchema(db)).hash,baseline);
 await applyFiles(db,freeze.files);
 const proof=await inspectCopyFreeze(db,small,manifest,{operationId});assert.equal(proof.status,'frozen');assert.equal(proof.frozenSchemaHash,freeze.frozenSchemaHash);
 await assert.rejects(db.prepare("UPDATE public__child SET value='changed'").run(),/copy frozen/i);
 await assert.rejects(inspectCopyFreeze(db,small,manifest,{operationId:id(48)}),/freeze/i,'a different operation is not this freeze');
 const result=await verifyCopy(db,small,manifest,{pages,freeze:proof});assert.equal(result.status,'application-copy-verified');
 await assert.rejects(applyFiles(db,copyReleaseSqlFiles(small,manifest,{operationId:id(49)}).files),/JSON|unknown operation/i);
 await applyFiles(db,release.files);
 assert.equal((await inspectCopyFreeze(db,small,manifest,{operationId})).status,'released');assert.equal((await readTargetSchema(db)).hash,baseline);
 await assert.rejects(verifyCopy(db,small,manifest,{pages,freeze:proof}),/freeze/i);
 // A freeze whose prerequisites do not hold is refused by the control row itself.
 await db.prepare("UPDATE app_auth_sync_control SET phase='closed'").run();
 await assert.rejects(applyFiles(db,copyFreezeSqlFiles(small,manifest,{operationId:id(50)}).files.slice(0,1)),/CHECK|constraint/i);
});

test('an old release file cannot remove a newer freeze; a repeated or partial release of the same operation stays safe',async t=>{
 // Failure mode recorded before the fix (review round 1, #5): guard trigger names derive from table
 // and event only, so every freeze reuses them, and the emitted release gated only on its operation
 // being in the permanent history. Freeze A, release A, freeze B, apply A's release file again:
 // B's triggers and control row were dropped and writes were allowed during B's freeze.
 // Expected: A's release refuses before any drop while another operation's control row exists, in
 // either execution mode; releasing A twice is a no-op; a partly installed A is still released.
 const{db,manifest,pages}=await target(t),baseline=(await readTargetSchema(db)).hash,[a,b,c,d]=[51,52,53,54].map(id);
 const freeze=(operationId,maxFileBytes)=>copyFreezeSqlFiles(small,manifest,{operationId,...(maxFileBytes?{maxFileBytes}:{})}),release=(operationId,maxFileBytes)=>copyReleaseSqlFiles(small,manifest,{operationId,...(maxFileBytes?{maxFileBytes}:{})});
 const schema=async()=>(await readTargetSchema(db)).hash,write=()=>db.prepare("UPDATE public__child SET value=value").run(),active=async()=>(await db.prepare('SELECT operation_id FROM app_copy_freeze').all()).results.map(r=>r.operation_id);
 await applyFiles(db,freeze(a).files);await applyFiles(db,release(a).files);assert.equal(await schema(),baseline);
 // Released twice: a no-op in either execution mode.
 await applyFiles(db,release(a).files);assert.equal(await schema(),baseline);
 await applyFilesAtomic(db,release(a).files);assert.equal(await schema(),baseline);await write();
 // A newer freeze B: A's old release file is refused before any drop, and B keeps blocking every write.
 const frozenB=freeze(b);await applyFiles(db,frozenB.files);
 for(const apply of [applyFiles,applyFilesAtomic]){
  await assert.rejects(apply(db,release(a).files),/JSON|another operation/i);
  assert.equal(await schema(),frozenB.frozenSchemaHash,'B is intact');assert.deepEqual(await active(),[b]);
  assert.equal((await inspectCopyFreeze(db,small,manifest,{operationId:b})).status,'frozen');
  await assert.rejects(write(),/copy frozen/i);
 }
 const proof=await inspectCopyFreeze(db,small,manifest,{operationId:b});assert.equal((await verifyCopy(db,small,manifest,{pages,freeze:proof})).status,'application-copy-verified');
 await applyFiles(db,release(b).files);assert.equal(await schema(),baseline);await write();
 // Partly installed: only the first of several freeze files of C. A's release still refuses; C's own release removes it.
 const partC=freeze(c,3000);assert.ok(partC.files.length>1);await applyFiles(db,partC.files.slice(0,1));
 await assert.rejects(inspectCopyFreeze(db,small,manifest,{operationId:c}),/freeze/i);
 await assert.rejects(applyFilesAtomic(db,release(a,3000).files),/JSON|another operation/i);assert.deepEqual(await active(),[c]);
 await applyFiles(db,release(c,3000).files);assert.equal(await schema(),baseline);
 // Partly installed inside its first file (history row and control table, no control row yet): D's release removes it, twice.
 await applyFiles(db,[{text:freeze(d).files[0].text.split(';\n-- copy-run:end-statement\n').slice(0,2).join(';\n-- copy-run:end-statement\n')+';\n-- copy-run:end-statement\n'}]);
 assert.notEqual(await schema(),baseline);assert.deepEqual(await active(),[]);
 await applyFilesAtomic(db,release(d).files);assert.equal(await schema(),baseline);
 await applyFiles(db,release(d).files);assert.equal(await schema(),baseline);await write();
});

/*
 * Failure modes recorded before the fix (first hosted rehearsal, 2026-10-02). The operator files put
 * each statement's ";" on its own line. SQLite stores the text of CREATE INDEX, and of CREATE TABLE
 * with table options (STRICT), up to the terminating ";" token, so a hosted import stored a trailing
 * newline that the expected schema (statement by statement through prepare) does not have: 266 of 501
 * objects differed and `auth-seed` refused. The freeze control table is STRICT too, so the same files
 * would never have shown "exactly this freeze". The local provider CLI trims each statement and does
 * not reproduce it. Hosted D1 also shows an internal table `_cf_KV` where local workerd shows
 * `_cf_METADATA`; both were fingerprinted and counted.
 * Expected: a file statement stores the same text whether the provider trims it or SQLite reads it up
 * to its terminator; a statement that could swallow the terminator is refused when the file is
 * written; no provider-internal object is ever fingerprinted or counted.
 */
/** As a hosted import reads a file: SQLite itself takes each statement up to its ";", so whatever the file puts before the terminator is stored. */
const applyFileText=async(db,files)=>{for(const file of files)for(const piece of file.text.split('-- copy-run:end-statement\n'))if(piece.trim())await db.prepare(piece.trimEnd()).run();};
const storedText=async db=>(await db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name").all()).results;

test('operator file statements store the same text however the provider splits the file; a statement that could swallow its terminator is refused',async t=>{
 const{copySqlFileStatement,parseCopySqlFile}=operatorFiles;
 assert.equal(typeof copySqlFileStatement,'function','copy-freeze.mjs exports the one file-statement writer');assert.equal(typeof parseCopySqlFile,'function');
 const statements=['CREATE TABLE file_strict(a TEXT NOT NULL,b INTEGER) STRICT','CREATE INDEX file_strict_a ON file_strict(a)','CREATE UNIQUE INDEX file_strict_b ON file_strict(b) WHERE b IS NOT NULL','CREATE TABLE file_plain(a)',"CREATE TRIGGER file_guard BEFORE DELETE ON file_strict BEGIN SELECT RAISE(ABORT,'no; -- never'); END","CREATE VIEW file_view AS SELECT a,'--' dash,'/*' open FROM file_strict","INSERT INTO file_strict VALUES('x -- y',1)"];
 const text='-- copy-run test file 1 of 1\n-- copy-run Apply once.\n'+statements.map(copySqlFileStatement).join('');
 assert.deepEqual(parseCopySqlFile(text),statements,'the file parses back into its statements');
 assert.equal(copySqlFileStatement('SELECT 1'),'SELECT 1;\n-- copy-run:end-statement\n','the terminator follows the statement directly');
 // Each of these would hide the ";" (or already carries text that a provider may or may not trim).
 for(const bad of ['SELECT 1 -- trailing note','SELECT 1 /* never closed',"SELECT 'never closed",'SELECT "never closed','SELECT [never closed','SELECT 1;','SELECT 1 ','SELECT 1\n',' SELECT 1','','-- only a comment',"SELECT ';\n-- copy-run:end-statement\n'"])assert.throws(()=>copySqlFileStatement(bad),/operator file statement/i,JSON.stringify(bad));
 assert.throws(()=>parseCopySqlFile(text+'SELECT 2'),/complete statement/);
 // The same file through real local D1 three ways: trimmed statements (the local CLI), SQLite reading each statement up to its terminator (a hosted import), and prepare() on the parsed statement.
 const req=createRequire(new URL('../../apps/web/package.json',import.meta.url)),wr=createRequire(req.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=wr('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-file-text',modules:true,script:'export default{fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{TRIMMED:'copy-file-trimmed',RAW:'copy-file-raw',PARSED:'copy-file-parsed'}}]}),telemetry:{enabled:false}});t.after(()=>mf.dispose());
 const[trimmed,raw,parsed]=await Promise.all(['TRIMMED','RAW','PARSED'].map(name=>mf.getD1Database(name)));
 await trimmed.batch(text.split(';\n-- copy-run:end-statement\n').slice(0,-1).map(sql=>trimmed.prepare(sql.trim())));
 await applyFileText(raw,[{text}]);
 for(const sql of parseCopySqlFile(text))await parsed.prepare(sql).run();
 const expected=await storedText(parsed);
 assert.deepEqual(expected.filter(r=>!r.name.startsWith('_cf_')).map(r=>r.sql).sort(),statements.slice(0,6).sort(),'the stored text is the statement itself');
 assert.deepEqual(await storedText(raw),expected,'SQLite reading up to the terminator stores no extra text');
 assert.deepEqual(await storedText(trimmed),expected);
 assert.equal((await readTargetSchema(raw)).hash,(await readTargetSchema(parsed)).hash);
});

test('freeze and release files read by SQLite itself (as a hosted import reads them) install exactly this freeze and release to the baseline',async t=>{
 const{db,manifest,pages}=await target(t),operationId=id(55),baseline=(await readTargetSchema(db)).hash;
 const freeze=copyFreezeSqlFiles(small,manifest,{operationId,maxFileBytes:3000}),release=copyReleaseSqlFiles(small,manifest,{operationId,maxFileBytes:3000});
 assert.ok(freeze.files.length>1);
 await applyFileText(db,freeze.files);
 const proof=await inspectCopyFreeze(db,small,manifest,{operationId});assert.equal(proof.status,'frozen');assert.equal(proof.frozenSchemaHash,freeze.frozenSchemaHash);
 assert.deepEqual((await storedText(db)).filter(r=>/\s$/.test(r.sql)).map(r=>r.name),[],'no stored statement ends in whitespace');
 await assert.rejects(db.prepare("UPDATE public__child SET value='changed'").run(),/copy frozen/i);
 assert.equal((await verifyCopy(db,small,manifest,{pages,freeze:proof})).status,'application-copy-verified');
 await applyFileText(db,release.files);
 assert.equal((await inspectCopyFreeze(db,small,manifest,{operationId})).status,'released');assert.equal((await readTargetSchema(db)).hash,baseline);
});

test('provider-internal objects (_cf_*) are never fingerprinted, pinned or counted',async t=>{
 const{db,manifest}=await target(t),internal=s=>s.name.startsWith('_cf_')||s.tbl_name.startsWith('_cf_');
 const present=(await db.prepare("SELECT name FROM sqlite_schema WHERE substr(name,1,4)='_cf_'").all()).results.map(r=>r.name);
 assert.ok(present.length>0,'local workerd D1 shows an internal table of its own (hosted D1 shows a different one)');
 const read=await readTargetSchema(db);
 assert.deepEqual(read.schema.filter(internal).map(s=>s.name),[],'the target schema read leaves provider-internal objects out');
 assert.deepEqual(manifest.targetSchema.filter(internal).map(s=>s.name),[]);
 // A fingerprint or a manifest handed one is refused rather than hashed: a reader forgot the exclusion.
 const hosted={type:'table',name:'_cf_KV',tbl_name:'_cf_KV',sql:'CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID'};
 assert.throws(()=>schemaFingerprint([...read.schema,hosted]),/provider-internal/i);
 assert.throws(()=>schemaFingerprint([...read.schema,{type:'index',name:'internal_index',tbl_name:'_cf_KV',sql:null}]),/provider-internal/i);
 await assert.rejects(make([...read.schema,hosted]),/provider-internal/i);
 // The application never names an object there: such DDL is refused when the target schema is built (D1 refuses it too).
 for(const sql of ['CREATE TABLE _cf_x(a)','create table if not exists "_cf_x"(a)','CREATE UNIQUE INDEX _CF_i ON t(a)','CREATE INDEX i ON _cf_KV(key)','CREATE TRIGGER _cf_t AFTER INSERT ON t BEGIN SELECT 1; END','CREATE TRIGGER g AFTER INSERT ON _cf_KV BEGIN SELECT 1; END','CREATE VIRTUAL TABLE _cf_v USING fts5(a)','CREATE VIEW main._cf_v AS SELECT 1','ALTER TABLE t RENAME TO _cf_t'])assert.equal(createsProviderInternalObject(sql),true,sql);
 for(const sql of ['CREATE TABLE app_cf_x(a)',"INSERT INTO t VALUES('_cf_KV')",'CREATE INDEX i ON t(_cf_column)','ALTER TABLE t RENAME COLUMN a TO _cf_b',"CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT RAISE(ABORT,'ON _cf_KV'); END"])assert.equal(createsProviderInternalObject(sql),false,sql);
 await assert.rejects(db.prepare('CREATE TABLE _cf_application(a)').run(),/not authorized/i,'the engine refuses the name as well');
 // The emitted freeze gates on an object count: it must count what the manifest pins, whatever internal tables the provider keeps.
 const operationId=id(56),files=copyFreezeSqlFiles(small,manifest,{operationId}).files;
 assert.ok(files[0].text.includes("substr(name,1,4)<>'_cf_'"),'the emitted object count excludes provider-internal names exactly');
 assert.equal(/LIKE '_cf_/i.test(files.map(f=>f.text).join('')),false,'never a LIKE pattern: "_" is a wildcard there');
 await applyFiles(db,files);assert.equal((await inspectCopyFreeze(db,small,manifest,{operationId})).status,'frozen');
 await applyFiles(db,copyReleaseSqlFiles(small,manifest,{operationId}).files);
 // The binding freeze compares the same count.
 assert.equal((await freezeCopy(db,small,manifest,{operationId:id(57)})).status,'frozen');await releaseCopyFreeze(db,small,manifest,{operationId:id(57)});
});

test('the manifest pins the final schema and names the triggers that are absent while rows are imported; both hashes are proven',async t=>{
 // Failure mode recorded before the fix (hosted rehearsal, 2026-10-02): every trigger existed during the import, and a
 // runtime trigger fired by an imported row rewrote copied rows. Expected: the manifest says which triggers wait, so the
 // import can require exactly the schema without them and the proof exactly the schema with them.
 const{manifest}=await target(t);
 assert.deepEqual(manifest.deferredTriggers,[]);assert.equal(manifest.importSchemaHash,manifest.targetSchemaHash,'nothing deferred: one schema');
 const trigger={type:'trigger',name:'app_Runtime_signal',tbl_name:'public__child',sql:'CREATE TRIGGER app_Runtime_signal AFTER INSERT ON public__child BEGIN UPDATE public__parent SET id=id; END'};
 const two=await make([...manifest.targetSchema,trigger],{deferredTriggers:['app_Runtime_signal']});
 assert.deepEqual(two.deferredTriggers,['app_Runtime_signal']);
 assert.equal(two.importSchemaHash,manifest.targetSchemaHash,'the import-time schema is the pinned schema without the deferred trigger');
 assert.notEqual(two.targetSchemaHash,two.importSchemaHash);
 assert.equal(validateCopyManifest(small,clean(two)).hash,two.hash);
 // Each field is proven on its own: a document whose whole-copy hash was recomputed after the edit is still refused.
 for(const mutate of [x=>{x.deferredTriggers=[];},x=>{x.importSchemaHash=x.targetSchemaHash;},x=>{x.deferredTriggers=['missing'];},x=>{x.deferredTriggers=['app_runtime_signal'];},x=>{delete x.importSchemaHash;}]){const{hash,...core}=structuredClone(clean(two));mutate(core);assert.throws(()=>validateCopyManifest(small,{...core,hash:copyHash(core)}),/integrity/i);}
 await assert.rejects(make(manifest.targetSchema,{deferredTriggers:['app_Runtime_signal']}),/deferred trigger/i,'a name that is not pinned');
 await assert.rejects(make([...manifest.targetSchema,trigger],{deferredTriggers:['public__child']}),/deferred trigger/i,'a table is not a trigger');
 await assert.rejects(make([...manifest.targetSchema,trigger],{deferredTriggers:['app_Runtime_signal','app_Runtime_signal']}),/deferred trigger/i);
 // A manifest from before this field existed is refused, never read as "nothing deferred".
 const{hash,deferredTriggers,importSchemaHash,...older}=structuredClone(clean(manifest));older.version=3;assert.throws(()=>validateCopyManifest(small,{...older,hash:copyHash(older)}),/integrity/i);
});

test('the wait before a repeated proof request, and the deadline of a call, keep the process alive; the wait stops on abort',async()=>{
 // Failure mode recorded before the fix (external review round 1, finding 4): the awaited backoff timer was unref()ed.
 // When the failed request leaves no other referenced handle, Node ends the process (exit code 13, unsettled top-level
 // await) before the second attempt, before the interrupted outcome is recorded and before any `finally` runs. The
 // deadline timer of a single call had the same flaw: a call that never settles and holds no handle ended the process
 // silently instead of being reported after its deadline.
 // Expected, in a child process with the real delay and no database, socket or Miniflare handle: the second attempt
 // runs, the outcome path runs and the process exits 0; a call past its deadline is reported as a call failure.
 const{COPY_VERIFY_LIMITS,copyReadAgain}=verifier,module=JSON.stringify(new URL('./copy-verifier.mjs',import.meta.url).href);
 assert.equal(typeof copyReadAgain,'function');assert.ok(COPY_VERIFY_LIMITS.retryDelayMs>=1000);
 const child=script=>spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:60000,env:{PATH:process.env.PATH}});
 const retry=child(`import {copyReadAgain,CopyCallError,COPY_VERIFY_LIMITS} from ${module};
let attempts=0,outcome='none',finished=false;
try{outcome=await copyReadAgain(async()=>{attempts++;if(attempts===1)throw new CopyCallError(Error('no reply'));return 'proven';},{retries:COPY_VERIFY_LIMITS.readRetries,delayMs:COPY_VERIFY_LIMITS.retryDelayMs,counter:{readRetries:0}});}
finally{finished=true;process.stdout.write(JSON.stringify({attempts,outcome,finished})+'\\n');}`);
 assert.deepEqual([retry.status,retry.stdout.trim()],[0,JSON.stringify({attempts:2,outcome:'proven',finished:true})],'exit '+retry.status+' '+retry.stderr.slice(0,400));
 const deadline=child(`import {copyDeadline,isCopyCallError} from ${module};
let outcome='none';
try{await copyDeadline(()=>new Promise(()=>{}),undefined,300);}catch(error){outcome=isCopyCallError(error)?'call-failed':'other';}
finally{process.stdout.write(outcome+'\\n');}`);
 assert.deepEqual([deadline.status,deadline.stdout.trim()],[0,'call-failed'],'exit '+deadline.status+' '+deadline.stderr.slice(0,400));
 // The wait is cut short by an abort, with the abort's reason; nothing is attempted again.
 const abort=new AbortController(),counter={readRetries:0};let attempts=0;const started=Date.now();
 const waiting=copyReadAgain(async()=>{attempts++;throw new verifier.CopyCallError(Error('no reply'));},{retries:2,delayMs:10000,signal:abort.signal,counter});
 setTimeout(()=>abort.abort(Error('operator stop')),50);
 await assert.rejects(waiting,/operator stop/);assert.equal(attempts,1);assert.ok(Date.now()-started<5000);
});

test('the proof requires the import identity to be bound to the manifest\'s import-time schema',async t=>{
 // External review round 1, finding 3b: a target whose import ran without the two-step binding (an older tool version,
 // every trigger present) must not be provable, whatever its values are.
 const{db,manifest,pages}=await target(t);
 assert.equal((await verifyCopy(db,small,manifest,{pages})).status,'application-copy-verified');
 for(const value of [null,'f'.repeat(64)]){
  await db.prepare('UPDATE _d1_import_state SET import_schema_hash=? WHERE id=1').bind(value).run();
  await assert.rejects(verifyCopy(db,small,manifest,{pages}),/import identity mismatch/i,String(value));
 }
 await db.prepare('UPDATE _d1_import_state SET import_schema_hash=? WHERE id=1').bind(manifest.importSchemaHash).run();
 const operationId=id(59);await freezeCopy(db,small,manifest,{operationId});await releaseCopyFreeze(db,small,manifest,{operationId});
 await db.prepare('UPDATE _d1_import_state SET import_schema_hash=NULL WHERE id=1').run();
 await assert.rejects(freezeCopy(db,small,manifest,{operationId:id(60)}),/CHECK|constraint/i,'the freeze refuses an unbound import');
 const file=copyFreezeSqlFiles(small,manifest,{operationId:id(61)}).files[0];
 assert.ok(file.text.includes("import_schema_hash='"+manifest.importSchemaHash+"'"));
 await assert.rejects(applyFilesAtomic(db,[file]),/CHECK|constraint/i);
});

test('search global copy totals require a bounded expected-cardinality query',async()=>{
 const api=await import('./search-verification.mjs');assert.equal(typeof api.prepareApplicationSearchTotals,'function');
 const x=api.prepareApplicationSearchTotals({documents:2,literalTokens:7,trigramTokens:9,counts:[{kind:1,trigramCount:9,n:1},{kind:2,trigramCount:0,n:1}]});
 assert.ok(x.requestBytes<=1048576);assert.ok((x.sql.match(/LIMIT/gi)||[]).length>=5);assert.throws(()=>api.prepareApplicationSearchTotals({documents:-1,literalTokens:0,trigramTokens:0,counts:[]}));
});

test('lost release is read-only recoverable and invalid freeze receipts never trigger another write',async t=>{
 const{db,manifest}=await target(t),operationId=id(45);let batches=0;
 const bad={prepare:db.prepare.bind(db),async batch(s){batches++;const r=await db.batch(s);delete r[0].meta.size_after;return r;}};
 await assert.rejects(freezeCopy(bad,small,manifest,{operationId}),/receipt/i);assert.equal(batches,1);assert.equal((await inspectCopyFreeze(db,small,manifest,{operationId})).status,'frozen');
 const lost={prepare:db.prepare.bind(db),async batch(s){batches++;await db.batch(s);throw Error('lost release response')}};await assert.rejects(releaseCopyFreeze(lost,small,manifest,{operationId}),/lost release/);assert.equal(batches,2);
 const recovered=await inspectCopyFreeze(db,small,manifest,{operationId});assert.equal(recovered.status,'released');assert.equal(recovered.rowsWritten,0);await assert.rejects(freezeCopy(db,small,manifest,{operationId}),/unique|constraint/i);
});

test('verification deadline aborts between admission and microtask without dispatch',async()=>{
 const{copyDeadline}=await import('./copy-verifier.mjs');const abort=new AbortController();let calls=0;
 const pending=copyDeadline(()=>{calls++;return'bad';},abort.signal,1000);abort.abort();await assert.rejects(pending);await Promise.resolve();assert.equal(calls,0);
});

test('real D1 bounded foreign-key proof reports only presence of a violation',async t=>{
 const{COPY_FOREIGN_KEY_CHECK_SQL}=await import('./copy-verifier.mjs');assert.equal(typeof COPY_FOREIGN_KEY_CHECK_SQL,'string');const{db}=await target(t);
 await db.prepare('CREATE TABLE copy_fk_parent(id INTEGER PRIMARY KEY)').run();await db.prepare('CREATE TABLE copy_fk_child(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES copy_fk_parent(id))').run();
 assert.deepEqual((await db.prepare(COPY_FOREIGN_KEY_CHECK_SQL).all()).results,[{invalid:0}]);
 const results=await db.batch([db.prepare('PRAGMA defer_foreign_keys=ON'),db.prepare('INSERT INTO copy_fk_child VALUES(1,99)'),db.prepare(COPY_FOREIGN_KEY_CHECK_SQL),db.prepare('DELETE FROM copy_fk_child'),db.prepare('PRAGMA defer_foreign_keys=OFF')]);
 assert.deepEqual(results[2].results,[{invalid:1}]);assert.equal(results[2].meta.rows_written,0);assert.ok(Number.isSafeInteger(results[2].meta.size_after));t.diagnostic(JSON.stringify({foreignKeyCheck:results[2].meta}));
 assert.deepEqual((await db.prepare(COPY_FOREIGN_KEY_CHECK_SQL).all()).results,[{invalid:0}]);
});

test('derived search proof reads stay linear in the corpus: shared title terms do not rescan every document',async t=>{
 // Failure mode measured before the fix: counting each term through the fts5vocab
 // instance table scans every document holding that term, so reads grow with the
 // square of the corpus (5.26 billion rows read to verify a 264 MB copy).
 const {buildSchema}=await import('./schema.mjs'),full=createContract(catalog),pinsFull={...pins,catalogHash:full.hash},authFull={...auth,catalogHash:full.hash};
 const req=createRequire(new URL('../../apps/web/package.json',import.meta.url)),wr=createRequire(req.resolve('wrangler/package.json')),{Miniflare,convertV4MiniflareOptions}=wr('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-search-cost',modules:true,script:'export default{fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'copy-search-cost'}}]}),telemetry:{enabled:false}});t.after(()=>mf.dispose());const db=await mf.getD1Database('DB');
 for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();for(const sql of receiptSchema)await db.prepare(sql).run();
 await db.prepare("INSERT INTO app_auth_sync_control(id,source_id,namespace,generation,snapshot_id,catalog_hash,manifest,phase) VALUES(1,?,?,?,?,?,?,'identity-ready')").bind(pins.sourceId,pins.namespace,pins.generation,pins.snapshotId,full.hash,JSON.stringify(authFull)).run();
 const guardFull={importSchemaHash:(await readTargetSchema(db)).hash,absentTriggers:[]};await beginImport(db,{...pinsFull,...guardFull});
 const stamp='2026-09-29T00:00:00.000001Z',value=(c,overrides)=>Object.hasOwn(overrides,c.name)?overrides[c.name]:c.nullable?null:c.type==='boolean'?'false':['integer','smallint','bigint'].includes(c.type)?'0':c.type==='timestamp with time zone'?stamp:c.enumValues?c.enumValues[0]:'x';
 const rowOf=(key,overrides)=>Object.fromEntries(full.tables.find(x=>x.key===key).columns.map(c=>[c.name,value(c,overrides)]));
 const streams=Array.from({length:1200},(_,i)=>rowOf('public.stream',{id:'00000000-0000-4000-9000-'+String(i+1).padStart(12,'0'),channel_id:id(3),platform:'youtube',platform_video_id:'v'+i,title:'共通の配信タイトル shared stream title '+i,status:'ended',has_archive:'true'}));
 const pagesOf=(rows,limit)=>{const out=[];let after=null;for(let i=0;i<rows.length;i+=limit){const slice=rows.slice(i,i+limit);out.push({after,limit,maxBytes:1900000,result:{rows:slice.length,bytes:Buffer.byteLength(JSON.stringify(slice))+200,payload:slice}});after=[slice.at(-1).id];}out.push({after,limit,maxBytes:1900000,result:{rows:0,bytes:2,payload:[]}});return out;};
 const data={'public.channel':pagesOf([rowOf('public.channel',{id:id(3),slug:'shared',display_name:'共通 チャンネル',primary_platform:'youtube',review_status:'approved',is_active:'true'})],100),'public.stream':pagesOf(streams,300)};
 const tables=dependencyOrder(catalog).tables.map(key=>({key,maxChunkBytes:1900000,pages:data[key]??[{after:null,limit:100,maxBytes:262144,result:{rows:0,bytes:2,payload:[]}}]}));
 const references=new Map(),manifest=await createCopyManifest(catalog,{pins:pinsFull,authManifest:authFull,targetSchema:(await readTargetSchema(db)).schema,tables,onReference:r=>references.set(r.table,[...(references.get(r.table)??[]),r])});
 for(const table of tables){const stream=createTableStream(catalog,{pins:pinsFull,key:table.key,maxChunkBytes:1900000});for(const p of table.pages){const{chunk}=stream.accept(p);if(chunk)await applyChunk(db,full,chunk,guardFull);}}
 await completeImport(db,{snapshotId:pinsFull.snapshotId,catalogHash:pinsFull.catalogHash,importSchemaHash:guardFull.importSchemaHash,chunkCount:manifest.chunkCount,heads:manifest.tables.filter(x=>x.chunkCount).map(x=>[x.key,x.chunkCount-1,x.headChunkHash])});
 const pages=async function*(key){const list=tables.find(t=>t.key===key).pages;for(const[i,page]of list.entries())yield{page,reference:references.get(key)[i]};};
 let searchReads=0;const inner=new WeakMap(),wrap=(s,sql)=>{const w={bind:(...v)=>wrap(s.bind(...v),sql),all:()=>s.all(),run:()=>s.run(),first:(...a)=>s.first(...a),raw:(...a)=>s.raw(...a)};inner.set(w,{s,sql});return w;};
 const metered={prepare:sql=>wrap(db.prepare(sql),sql),batch:async list=>{const items=list.map(x=>inner.get(x)),r=await db.batch(items.map(i=>i.s));r.forEach((x,i)=>{if(items[i].sql.includes('app_search_document d WHERE d.kind=e.kind'))searchReads+=x.meta.rows_read;});return r;}};
 await freezeCopy(db,catalog,manifest,{operationId:id(60)});
 const result=await verifyCopy(metered,catalog,manifest,{pages,freeze:await inspectCopyFreeze(db,catalog,manifest,{operationId:id(60)})});
 assert.equal(result.status,'application-copy-verified');assert.equal(result.applicationRows,1201);
 const documents=1201+1;// stream titles, plus the channel's display name and slug documents
 assert.ok(searchReads/documents<200,'search proof reads per document: '+Math.round(searchReads/documents));
 t.diagnostic(JSON.stringify({searchProofRowsRead:searchReads,documents,perDocument:Math.round(searchReads/documents),proofRowsRead:result.rowsRead}));
 // The check still refuses a derived row that does not match.
 await releaseCopyFreeze(db,catalog,manifest,{operationId:id(60)});
 await db.prepare("UPDATE app_search_document SET folded='changed' WHERE id=(SELECT min(id) FROM app_search_document WHERE kind=4)").run();
 await freezeCopy(db,catalog,manifest,{operationId:id(61)});
 await assert.rejects(verifyCopy(db,catalog,manifest,{pages,freeze:await inspectCopyFreeze(db,catalog,manifest,{operationId:id(61)})}),/Application search derived index mismatch: public.stream/);
});
