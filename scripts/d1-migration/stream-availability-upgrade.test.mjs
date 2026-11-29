import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {buildSchema} from './schema.mjs';
import {streamAvailabilitySchemaStatements} from './stream-availability-schema.mjs';
import {buildStreamAvailabilityUpgrade,streamAvailabilityInstalled} from './stream-availability-upgrade.mjs';

// The additive D1 upgrade for the archive-availability tag (pr2-plan.md). Failure modes recorded first:
// - applied twice: the guard must refuse the whole file and change nothing;
// - a partial install (column without index, or index without column): refused, never half-applied;
// - the installer and the upgraded database differ, so a staging rebuild drops or changes the column;
// - the CHECK lets a malformed stamp in, or refuses NULL;
// - a trigger on public__stream reads the new column (the readback reports any).
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const upgrade=buildStreamAvailabilityUpgrade();
const newIds=new Set(streamAvailabilitySchemaStatements.map(s=>s.id));

async function database({upgraded}){
 const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'stream-availability',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'stream-availability-local'}}]}),telemetry:{enabled:false}});
 const d1=await mf.getD1Database('DB');
 for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){
  if(!upgraded&&newIds.has(s.id))continue;
  await d1.prepare(s.sql).run();
 }
 return {mf,d1};
}
const objects=async d1=>(await d1.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='public__stream' AND sql IS NOT NULL ORDER BY type,name").all()).results;
const run=(d1,statements)=>d1.batch(statements.map(sql=>d1.prepare(sql)));
const readback=async d1=>(await d1.prepare(upgrade.readback).all()).results[0];

test('the installer carries the column and its partial index',()=>{
 const sql=buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements.filter(s=>newIds.has(s.id)).map(s=>s.sql);
 assert.deepEqual(sql,streamAvailabilitySchemaStatements.map(s=>s.sql));
 assert.equal(sql.length,2);
 assert.match(sql[0],/^ALTER TABLE public__stream ADD COLUMN archive_unavailable_at TEXT CHECK \(archive_unavailable_at IS NULL OR coalesce\(\(/);
 // Keyed by id alone so the daily run pages through the flagged rows in id order (review r2 #1).
 assert.equal(sql[1],'CREATE INDEX public__stream_archive_unavailable_idx ON public__stream(id) WHERE archive_unavailable_at IS NOT NULL');
});

test('the upgrade applies to the pre-upgrade schema, verifies itself, and matches the installer exactly',async()=>{
 assert.equal(upgrade.file,upgrade.statements.map(s=>s+';').join('\n')+'\n');
 assert.match(upgrade.fileSha256,/^[0-9a-f]{64}$/);
 const pre=await database({upgraded:false}),fresh=await database({upgraded:true});
 try{
  assert.equal(streamAvailabilityInstalled(await readback(pre.d1)),false);
  await run(pre.d1,upgrade.statements);
  assert.equal(streamAvailabilityInstalled(await readback(pre.d1)),true);
  assert.deepEqual(await readback(pre.d1),{column_present:1,index_sql:streamAvailabilitySchemaStatements[1].sql,triggers_reading:0});
  assert.deepEqual(await objects(pre.d1),await objects(fresh.d1),'the upgraded database equals a fresh install');
  assert.equal(streamAvailabilityInstalled(await readback(fresh.d1)),true);
 }finally{await pre.mf.dispose();await fresh.mf.dispose();}
});

test('a second application, or a half-installed state, is refused as a whole',async()=>{
 const {mf,d1}=await database({upgraded:false});
 try{
  await run(d1,upgrade.statements);
  const after=await objects(d1);
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await objects(d1),after);
  await d1.prepare('DROP INDEX public__stream_archive_unavailable_idx').run();
  const columnOnly=await objects(d1);
  assert.equal(streamAvailabilityInstalled(await readback(d1)),false);
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await objects(d1),columnOnly);
 }finally{await mf.dispose();}
 const other=await database({upgraded:false});
 try{
  await other.d1.prepare('CREATE INDEX public__stream_archive_unavailable_idx ON public__stream(id)').run();
  const indexOnly=await objects(other.d1);
  await assert.rejects(run(other.d1,upgrade.statements));
  assert.deepEqual(await objects(other.d1),indexOnly);
 }finally{await other.mf.dispose();}
});

test('the CHECK admits NULL and the 27-character D1 stamp only',async()=>{
 const {mf,d1}=await database({upgraded:true});
 try{
  await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform)VALUES('00000000-0000-4000-8000-000000000001','c','C','youtube')").run();
  const insert=(id,value)=>d1.prepare("INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,archive_unavailable_at)VALUES(?1,'00000000-0000-4000-8000-000000000001','youtube',?2,'t','ended',?3)")
   .bind('00000000-0000-4000-8000-'+String(id).padStart(12,'0'),'v'+String(id).padStart(10,'0'),value).run();
  await insert(1,null);
  await insert(2,'2026-11-06T12:00:00.123456Z');
  for(const [n,bad] of [[3,'2026-11-06T12:00:00Z'],[4,'2026-11-06T12:00:00.123Z'],[5,'2026-13-06T12:00:00.000000Z'],[6,'0000-11-06T12:00:00.000000Z'],[7,'2026-11-06T12:00:00.00000xZ'],[8,'yes']]){
   await assert.rejects(insert(n,bad),/CHECK constraint failed/,bad);
  }
  assert.deepEqual((await d1.prepare('SELECT count(*) n FROM public__stream').all()).results,[{n:2}]);
 }finally{await mf.dispose();}
});
