import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

// Review rechecks (Oct 14): an operator asks the cloud instant reviewer to look at a stream again by writing one row
// to app_review_recheck. The reviewer's candidates query (run here against a local D1) returns a stream once per
// request made since its process started, even when the stream has ended, under its own review key. Rechecks are bound
// by the exact process start (?3), apart from the new-stream window (?1), so a request made just before a restart is not
// replayed and a pending one never ages out (Codex round 1 of #1517). The thumbnail check's daily limit is a durable
// D1 counter (app_review_day_count), so a restart cannot reset it; the roster avatar refresh's YouTube units have their own.
const root=new URL('../../',import.meta.url).pathname;
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
async function load(){
 const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export { SQL } from './apps/worker/src/review/instant-reviewer.ts'; export { createInstantReviewSpendLedger } from './apps/worker/src/review/instant-review-budget.ts';",loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'});
 const dir=mkdtempSync(tmpdir()+'/d1-recheck-');writeFileSync(dir+'/review.mjs',code.outputFiles[0].text);
 return {dir,module:await import(pathToFileURL(dir+'/review.mjs'))};
}
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
// The columns the candidates query reads, as production D1 has them.
const fixture=[
 'CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,aliases TEXT,country TEXT,is_active INTEGER,review_status TEXT)',
 'CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,status TEXT,platform TEXT,platform_video_id TEXT,title TEXT,scheduled_start_at TEXT,actual_start_at TEXT,created_at TEXT,is_hidden INTEGER)',
 'CREATE TABLE public__stream_event_stream(stream_id TEXT PRIMARY KEY,event_id TEXT)',
];
// The indexes production and staging D1 have on these columns: the planner's choice depends on them.
const indexes=[
 'CREATE INDEX public__stream_status_scheduled_idx ON public__stream(status,scheduled_start_at)',
 'CREATE INDEX public__stream_actual_start_idx ON public__stream(actual_start_at)',
 'CREATE INDEX public__stream_channel_status_idx ON public__stream(channel_id,status)',
 'CREATE INDEX public__stream_created_at_id_idx ON public__stream(created_at,id)',
 'CREATE UNIQUE INDEX public__stream_platform_video_unique ON public__stream(platform,platform_video_id)',
 'CREATE INDEX public__channel_review_status_idx ON public__channel(review_status)',
 'CREATE INDEX public__stream_event_stream_event_idx ON public__stream_event_stream(event_id)',
];
const stream=(id,status,start,extra={})=>({id,channel_id:'c1',status,platform:'youtube',platform_video_id:'v'+id,title:'t'+id,scheduled_start_at:start,actual_start_at:status==='scheduled'?null:start,created_at:start,is_hidden:0,...extra});

test('the recheck table is additive and idempotent, and the candidates query returns each request made since startup once, ended streams included',async()=>{
 const {dir,module:m}=await load();const mf=local('recheck-local');
 try{
  const d1=await mf.getD1Database('DB');
  const {reviewRecheckSchemaStatements,reviewRecheckReadback}=await import('./review-recheck-schema.mjs');
  for(const sql of fixture)await d1.prepare(sql).run();
  for(let i=0;i<2;i++)for(const s of reviewRecheckSchemaStatements)await d1.prepare(s.sql).run();
  assert.deepEqual(JSON.parse((await d1.prepare(reviewRecheckReadback).first()).installed),{app_review_recheck:1,app_review_recheck_requested_at:1,app_review_day_count:1,app_review_spend:1});
  await d1.prepare("INSERT INTO public__channel VALUES('c1','Host','[]','JP',1,'approved')").run();
  const rows=[stream('new','live','2026-10-14 12:30:00+00'),stream('old','live','2026-10-14 12:04:55+00'),stream('ended','ended','2026-10-14 12:04:55+00'),
   stream('stale','ended','2026-10-14 08:00:00+00'),stream('hidden','ended','2026-10-14 12:00:00+00',{is_hidden:1}),stream('margin','ended','2026-10-14 11:00:00+00'),stream('same','ended','2026-10-14 11:00:00+00')];
  for(const r of rows)await d1.prepare('INSERT INTO public__stream VALUES(?,?,?,?,?,?,?,?,?,?)').bind(...Object.values(r)).run();
  // An operator's requests, in the format the runbook gives (strftime %f of now, to the millisecond). The process started
  // at 12:22:00.500: one request predates it by far, one by a minute (inside the new-stream window's two-minute startup
  // margin), and one by 100 ms, in the same second (Codex round 2 of #1517).
  for(const [id,at] of [['ended','2026-10-14T12:41:00.000'],['old','2026-10-14T12:42:00.000'],['stale','2026-10-14T12:10:00.000'],['hidden','2026-10-14T12:43:00.000'],['margin','2026-10-14T12:21:00.000'],['same','2026-10-14T12:22:00.400']])
   await d1.prepare('INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES(?,?,?)').bind(id,at,'owner: a member was missed').run();
  const start='2026-10-14T12:22:00.500';let since='2026-10-14T12:20:00';
  const read=async done=>(await d1.prepare(m.SQL.candidates).bind(since,JSON.stringify(done),start).all()).results.map(r=>[r.id,r.status,r.review_key,r.recheck_at,r.recheck_reason]);
  // Requests first, then new streams; the old live stream is back only through its request.
  assert.deepEqual(await read([]),[
   ['ended','ended','ended:recheck:2026-10-14T12:41:00.000','2026-10-14T12:41:00.000','owner: a member was missed'],
   ['old','live','old:recheck:2026-10-14T12:42:00.000','2026-10-14T12:42:00.000','owner: a member was missed'],
   ['new','live','new:live',null,null]]);
  // Once reviewed (its key done), a request is not returned again; a new request is.
  assert.deepEqual(await read(['ended:recheck:2026-10-14T12:41:00.000','old:recheck:2026-10-14T12:42:00.000','new:live']),[]);
  await d1.prepare("INSERT OR REPLACE INTO app_review_recheck(stream_id,requested_at,reason) VALUES('ended','2026-10-14T12:50:00.000','again')").run();
  assert.deepEqual(await read(['ended:recheck:2026-10-14T12:41:00.000','old:recheck:2026-10-14T12:42:00.000','new:live']),[['ended','ended','ended:recheck:2026-10-14T12:50:00.000','2026-10-14T12:50:00.000','again']]);
  // The poll reads by request time through its index, not the whole table (Codex round 3 of #1517).
  const plan=(await d1.prepare('EXPLAIN QUERY PLAN '+m.SQL.pendingRechecks).bind(start,'[]').all()).results.map(r=>r.detail).join('\n');
  assert.match(plan,/app_review_recheck_requested_at/);
  // The poll for pending requests sees the same requests, and none once their keys are done.
  const pending=async done=>(await d1.prepare(m.SQL.pendingRechecks).bind(start,JSON.stringify(done)).all()).results.map(r=>r.review_key);
  assert.deepEqual(await pending([]),['old:recheck:2026-10-14T12:42:00.000']);
  assert.deepEqual(await pending(['old:recheck:2026-10-14T12:42:00.000']),['ended:recheck:2026-10-14T12:50:00.000']);
  assert.deepEqual(await pending(['old:recheck:2026-10-14T12:42:00.000','ended:recheck:2026-10-14T12:50:00.000']),[]);
  // Seven hours on, the new-stream window has moved past the new stream, but pending requests are still returned.
  since='2026-10-14T19:50:00';
  assert.deepEqual((await read([])).map(r=>r[0]),['old','ended']);
  // The table is bounded by its checks.
  await assert.rejects(d1.prepare("INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES('x','not a time','r')").run());
  await assert.rejects(d1.prepare("INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES('x','2026-13-01T00:00:00.000','r')").run()); // a NULL check would pass
  await assert.rejects(d1.prepare("INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES('x','2026-10-14T12:00:00','r')").run()); // milliseconds required
  await d1.prepare("INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES('y',strftime('%Y-%m-%dT%H:%M:%f','now'),'the runbook form')").run();
  await assert.rejects(d1.prepare("INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES('x','2026-10-14T12:00:00.000','')").run());
  // The durable day counters: 60 thumbnail checks a UTC day across every process, then none until the next day; avatar
  // refreshes take their YouTube units (one per 50 channels) from their own counter (Codex round 5 of #1517).
  const take=async(kind,day,units,limit)=>(await d1.prepare(m.SQL.dayTake).bind(kind,day,units,limit).all()).results.map(r=>r.used);
  for(let i=1;i<=60;i++)assert.deepEqual(await take('thumbnail_check','2026-10-14',1,60),[i]);
  assert.deepEqual(await take('thumbnail_check','2026-10-14',1,60),[]);
  assert.deepEqual(await take('thumbnail_check','2026-10-14',1,60),[]);
  assert.deepEqual(await take('thumbnail_check','2026-10-15',1,60),[1]);
  for(const used of [2,4,6,8,10,12,14,16,18,20])assert.deepEqual(await take('avatar_units','2026-10-14',2,20),[used]);
  assert.deepEqual(await take('avatar_units','2026-10-14',2,20),[]);
  assert.deepEqual(await take('avatar_units','2026-10-14',1,20),[]);
  await assert.rejects(d1.prepare("INSERT INTO app_review_day_count(kind,day,used) VALUES('thumbnail_check','2026-13-01',1)").run());
  await assert.rejects(d1.prepare("INSERT INTO app_review_day_count(kind,day,used) VALUES('thumbnail_check','2026-10-16',0)").run());
  await assert.rejects(d1.prepare("INSERT INTO app_review_day_count(kind,day,used) VALUES('other','2026-10-16',1)").run());
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});

// Staging gate of #1517 (Oct 14): on staging's real data (32,062 streams) the candidates query and the recheck poll each
// read the whole stream table (32,130 and 32,070 rows a call; the candidates query read 98 before #1517), because the
// OR that admits an ended stream with a request kept D1 from using an index. Both must read rows in proportion to what
// they can return: requests from app_review_recheck first, new streams through the status index as before.
test('the candidates query and the recheck poll read a few rows, not the stream table',async()=>{
 const {dir,module:m}=await load();const mf=local('recheck-rows');
 try{
  const d1=await mf.getD1Database('DB');
  const {reviewRecheckSchemaStatements}=await import('./review-recheck-schema.mjs');
  for(const sql of [...fixture,...indexes,...reviewRecheckSchemaStatements.map(x=>x.sql)])await d1.prepare(sql).run();
  await d1.prepare("INSERT INTO public__channel VALUES('c1','Host','[]','JP',1,'approved')").run();
  // 2,000 ended streams (the table's bulk), five live or scheduled ones, three requests on ended streams.
  const rows=[];
  for(let i=0;i<2000;i++)rows.push(stream('e'+i,'ended',`2026-09-${String(1+i%28).padStart(2,'0')} 12:00:00+00`));
  for(let i=0;i<3;i++)rows.push(stream('l'+i,'live','2026-10-14 12:30:00+00'));
  for(let i=0;i<2;i++)rows.push(stream('s'+i,'scheduled','2026-10-14 12:30:00+00'));
  for(let i=0;i<rows.length;i+=50)await d1.batch(rows.slice(i,i+50).map(r=>d1.prepare('INSERT INTO public__stream VALUES(?,?,?,?,?,?,?,?,?,?)').bind(...Object.values(r))));
  for(const [id,at] of [['e5','2026-10-14T12:41:00.000'],['e6','2026-10-14T12:42:00.000'],['e7','2026-10-14T12:43:00.000']])
   await d1.prepare('INSERT INTO app_review_recheck(stream_id,requested_at,reason) VALUES(?,?,?)').bind(id,at,'owner: a member was missed').run();
  const start='2026-10-14T12:22:00.500',since='2026-10-14T06:30:00';
  const candidates=await d1.prepare(m.SQL.candidates).bind(since,'[]',start).all();
  assert.deepEqual(candidates.results.map(r=>r.review_key),['e5:recheck:2026-10-14T12:41:00.000','e6:recheck:2026-10-14T12:42:00.000','e7:recheck:2026-10-14T12:43:00.000','l0:live','l1:live','l2:live','s0:scheduled','s1:scheduled']);
  assert.ok(candidates.meta.rows_read<=100,`candidates read ${candidates.meta.rows_read} rows`);
  const pending=await d1.prepare(m.SQL.pendingRechecks).bind(start,'[]').all();
  assert.deepEqual(pending.results.map(r=>r.review_key),['e5:recheck:2026-10-14T12:41:00.000']);
  assert.ok(pending.meta.rows_read<=20,`pendingRechecks read ${pending.meta.rows_read} rows`);
  // With every request done, the poll still reads only the requests, not the streams.
  const done=JSON.stringify(['e5:recheck:2026-10-14T12:41:00.000','e6:recheck:2026-10-14T12:42:00.000','e7:recheck:2026-10-14T12:43:00.000']);
  const idle=await d1.prepare(m.SQL.pendingRechecks).bind(start,done).all();
  assert.deepEqual(idle.results,[]);
  assert.ok(idle.meta.rows_read<=20,`idle pendingRechecks read ${idle.meta.rows_read} rows`);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});

test('instant reviewer reservations survive restart and serialize competing workers', async () => {
  const { dir, module: { createInstantReviewSpendLedger } } = await load();
  const mf = local('instant-review-budget');
  try {
    const db = await mf.getD1Database('DB');
    const { reviewRecheckSchemaStatements } = await import('./review-recheck-schema.mjs');
    for (const statement of reviewRecheckSchemaStatements) await db.prepare(statement.sql).run();
    const connect = () => createInstantReviewSpendLedger(async (sql, params) =>
      (await db.prepare(sql).bind(...params).all()).results);
    const day = '2026-11-28';
    const first = connect();
    const restarted = connect();
    const claims = await Promise.all([first.reserve(day, 0.6, 1), restarted.reserve(day, 0.6, 1)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await restarted.spent(day), 0.6);
    assert.equal(await restarted.reserve(day, 0.400001, 1), null);
    const claim = claims.find(Boolean);
    await first.settle(claim, 0.1);
    await restarted.settle(claim, 0.1);
    assert.equal(await restarted.spent(day), 0.1);
    assert.ok(await restarted.reserve(day, 0.9, 1));
    assert.equal(await connect().reserve(day, 0.000001, 1), null);
    assert.ok(await restarted.reserve('2026-11-29', 1, 1));
  } finally {
    await mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
