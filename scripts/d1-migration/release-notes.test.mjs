import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {buildSchema} from './schema.mjs';
import * as binary from './jsonb-storage-sql.mjs';
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('../../packages/db/migrations/0104_release_notes.sql',import.meta.url),'utf8');
const stamp='2026-09-28T12:34:56.123456Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=req('@electric-sql/pglite');
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const {Miniflare,convertV4MiniflareOptions}=createRequire(wr.resolve('wrangler/package.json'))('miniflare');

// Failure modes and expected outcomes precede implementation in staging-0104-plan.md.
// The binary-size oracle is a freshly constructed PG jsonb value, before TOAST.
// Stored compression is independently checked below, never mistaken for text size.
test('release-note target metadata pins the exact migration; its authorization and the Auth boundary are resolved',()=>{
 const table=catalog.tables.find(t=>t.schema==='public'&&t.name==='release_note');assert.ok(table);
 assert.equal(table.columns.length,7);assert.equal(table.constraints.length,6);assert.equal(table.indexes.length,3);
 assert.equal(table.rls,true);assert.deepEqual(table.policies,[]);
 const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});assert.equal(plan.runtimeReady,true);
 assert.ok(plan.resolved.some(r=>r.item.kind==='authorization'&&r.item.table==='public.release_note'));
 assert.ok(plan.resolved.some(r=>r.item.kind==='auth-boundary'&&r.resolution==='accepted'));
 const drift=structuredClone(catalog);drift.tables.find(t=>t.name==='release_note').constraints.find(c=>c.name==='release_note_items_size_check').definition='CHECK (true)';
 assert.throws(()=>buildSchema(drift,{allowIncompleteForLocalTests:true}),/drift/i);
});

test('canonical input rejects unsorted or duplicate object keys before a size decision',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(':memory:');
 try {for(const doc of ['{"zz":1,"a":"x"}','{"a":1,"a":2}'])assert.equal(db.prepare('SELECT '+binary.jsonbStorageBytes('?')+' n').get(doc).n,null);}finally{db.close();}
});

test('release notes: exact PostgreSQL migration and real workerd D1 integrity',async t=>{
 const pg=new PGlite();const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'release-notes-local',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'release-notes-local'}}]}),telemetry:{enabled:false}});
 try{
  await pg.exec('CREATE ROLE anon;CREATE ROLE authenticated;');await pg.exec(source);
  const db=await mf.getD1Database('DB');const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
  for(const s of plan.statements)await db.prepare(s.sql).run();
  const sql=binary.jsonbStorageBytes('doc');let maxElapsedMs=0,maxReadRows=0,maxReceiptBytes=0;
  const size=async doc=>{
   const original=(await pg.query('SELECT pg_column_size($1::jsonb) AS n,$1::jsonb::text AS canonical',[doc])).rows[0];
   const expected=original.n;
   const started=performance.now();
   const receipt=await db.prepare('SELECT '+sql+' AS n FROM (SELECT ? AS doc)').bind(original.canonical).all();const actual=receipt.results[0].n;
   const elapsed=performance.now()-started;maxElapsedMs=Math.max(maxElapsedMs,elapsed);maxReadRows=Math.max(maxReadRows,receipt.meta.rows_read);maxReceiptBytes=Math.max(maxReceiptBytes,Buffer.byteLength(JSON.stringify(receipt)));
   assert.ok(elapsed<5000,'one 64KiB-size guard must complete within five seconds locally');
   assert.equal(actual,expected,'binary size differs: '+doc.slice(0,180));return expected;
  };
  await t.test('nested JSON, key ordering, Unicode and numeric scale/precision match source storage',async()=>{
   const docs=['[]','{}','null','true','"日本語🎵"','1.00','[0,-0.000,1,9999,10000,-1.0100,9007199254740993123456789,1e300,1e-300]',
    '["a",1,"bb",[],{},2.00,"ccc",{"z":1,"a":"b"}]',
    '[{"zz":"a","a":1,"猫":[1,"a",{},false],"é":1.000,"b":null,"longer":true}]',
    '[{"key.with.dot":1,"quote\\\"key":2,"a[0]":3,"line\\n":4}]',
    '[1e-252,1e-253,1e252,1e256,1e-63,1e-64,0.0000000000000000000000000000000000000000000000000000000000000000]'];
   for(const doc of docs)await size(doc);
   let seed=1423;const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
   const node=depth=>{switch(rand(depth?6:4)){case 0:return null;case 1:return Boolean(rand(2));case 2:return ['','a','日本語','🎵','\\\"\n\t'][rand(5)];case 3:return [0,0.000125,12.0100,1e21,-123456789.25][rand(5)];case 4:return Array.from({length:rand(6)},()=>node(depth-1));default:return Object.fromEntries(Array.from({length:rand(6)},(_,i)=>[['longer','猫','a','zz','🎵',''][i],node(depth-1)]));}};
   for(let n=0;n<80;n++)await size(JSON.stringify(node(4)));
  });
  await t.test('64KiB boundary includes binary headers and JEntries, not JSON text length',async()=>{
   for(const n of [65523,65524,65525])assert.equal(await size(JSON.stringify(['a'.repeat(n)])),n+12);
   assert.equal(await size(JSON.stringify(Array(16382).fill(null))),65536);
   assert.equal(await size(JSON.stringify(Array(16383).fill(null))),65540);
   assert.equal(await size(JSON.stringify(Array(7000).fill(1))),84008);
  });
  const insertPg=(n,day,status,items,published)=>pg.query('INSERT INTO release_note(id,release_date,status,items,published_at) VALUES($1,$2,$3,$4,$5)',[id(n),day,status,items,published]);
  const insertD1=(n,day,status,items,published)=>db.prepare('INSERT INTO public__release_note(id,release_date,status,items,published_at) VALUES(?,?,?,?,?)').bind(id(n),day,status,items,published).run();
  await t.test('default draft is private and source seeds are idempotent without overwriting edits',async()=>{
   const before=(await pg.query('SELECT release_date::text,items::text FROM release_note ORDER BY release_date')).rows;assert.equal(before.length,4);
   await pg.exec("UPDATE release_note SET items='[{\"edited\":true}]' WHERE release_date='2026-09-12'");await pg.exec(source);
   assert.deepEqual((await pg.query("SELECT items FROM release_note WHERE release_date='2026-09-12'")).rows[0].items,[{edited:true}]);
   const rows=(await pg.query("SELECT id::text,release_date::text,status,items::text,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS created_at,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at,to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS published_at FROM release_note ORDER BY release_date")).rows;
   for(const row of rows)await db.prepare('INSERT INTO public__release_note(id,release_date,status,items,created_at,updated_at,published_at)VALUES(?,?,?,?,?,?,?)').bind(...Object.values(row)).run();
   assert.deepEqual((await db.prepare('SELECT * FROM public__release_note ORDER BY release_date').all()).results,rows);
   const actual=await db.prepare("INSERT INTO public__release_note(release_date) VALUES('2027-01-01') RETURNING *").first();assert.equal(actual.status,'draft');assert.equal(actual.items,'[]');assert.equal(actual.published_at,null);
   assert.match(actual.id,/^[a-f0-9-]{36}$/);assert.match(actual.created_at,/\.\d{6}Z$/);
   assert.equal((await pg.query("SELECT has_table_privilege('anon','release_note','SELECT') OR has_table_privilege('authenticated','release_note','SELECT') AS allowed")).rows[0].allowed,false);
  });
  await t.test('source and D1 reject invalid shape, status, date, publication, uniqueness and oversized writes',async()=>{
   const cases=[['2027-02-30','draft','[]',null],['2027-01-02','bad','[]',null],['2027-01-02','draft','{}',null],['2027-01-02','published','[]',null],['2027-01-02','draft','[',null],['2026-09-28','draft','[]',null],['2027-01-02','draft',JSON.stringify(['a'.repeat(65525)]),null],['2027-01-02','draft',JSON.stringify(Array(7000).fill(1)),null]];
   for(const [index,c] of cases.entries()){await assert.rejects(insertPg(100+index,...c));await assert.rejects(insertD1(100+index,...c));}
   await insertPg(200,'2027-01-03','published',JSON.stringify(['a'.repeat(65524)]),stamp);await insertD1(200,'2027-01-03','published',JSON.stringify(['a'.repeat(65524)]),stamp);
   const tooBig=JSON.stringify(['a'.repeat(65525)]);await assert.rejects(pg.query('UPDATE release_note SET items=$1 WHERE id=$2',[tooBig,id(200)]));await assert.rejects(db.prepare('UPDATE public__release_note SET items=? WHERE id=?').bind(tooBig,id(200)).run());
   assert.equal((await pg.query('SELECT pg_column_size(items) AS stored,pg_column_size(items::text::jsonb) AS rebuilt FROM release_note WHERE id=$1',[id(200)])).rows[0].rebuilt,65536);
   assert.equal(await db.prepare('SELECT published_at FROM public__release_note WHERE id=?').bind(id(200)).first('published_at'),stamp);
   await pg.query("UPDATE release_note SET status='draft',published_at=NULL WHERE id=$1",[id(200)]);await db.prepare("UPDATE public__release_note SET status='draft',published_at=NULL WHERE id=?").bind(id(200)).run();
   assert.equal(await db.prepare('SELECT length(json_extract(items,\'$[0]\')) n FROM public__release_note WHERE id=?').bind(id(200)).first('n'),65524);
  });
  t.diagnostic(JSON.stringify({case:'binary-jsonb-size-oracle',maxElapsedMs,maxReadRows,maxReceiptBytes,sourceQueries:0,providerQueries:0}));
 }finally{await pg.close();await mf.dispose();}
});
