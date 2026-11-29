import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const NOW='2026-11-06T12:00:00.000Z',NOW_MS=Date.parse(NOW),NOW6='2026-11-06T12:00:00.000000Z';
const M=60000,H=60*M,D=24*H;
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const ago=ms=>stamp(NOW_MS-ms);
/** A row id whose first hex digit is the slice (0..f). */
const rid=(n,slice='0')=>slice+String(n).padStart(7,'0')+'-0000-4000-8000-000000000000';
const vid=n=>'v'+String(n).padStart(10,'0');
const A='00000000-0000-4000-8000-000000000001',E='00000000-0000-4000-8000-000000000005';
const UNKNOWN=/Unknown archive-availability [a-z-]+ acknowledgement; do not retry$/;

// Failure modes (pr2-plan.md F1–F18) recorded before the code:
// - a selection that walks public__stream (old ended rows, Twitch, hidden) instead of its index: rows_read must stay
//   bounded and each plan names its index;
// - a selection that returns hidden, Twitch, live or scheduled rows, or the wrong slice;
// - a slice or flagged read that cannot get past its first page, rereads earlier rows, or reads everything before the
//   cursor (review r2 #1, #2): each page continues strictly after the last id it was given, in id order, reads about
//   the page through its index with no sort, and a page out of order, before its cursor or outside its slice is an
//   unknown acknowledgement;
// - a mark or clear whose plan walks every ended row through the status index (review r1 #1): it must name the primary
//   key and read about one row per listed id, however long the ended history;
// - a write that touches a Twitch, live or scheduled row, re-stamps a flagged row, touches updated_at, or bumps the
//   reverse/correction/classify revisions (F15);
// - ingest that later drops the stamp (F18);
// - a lost, malformed or truncated receipt treated as success (must throw once, no retry) (F11);
// - bad input reaching D1 at all (must throw before any statement).
test('archive-availability D1 module on local workerd D1',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-archive-availability-');let mf;
 try{
  const code=await build({stdin:{resolveDir:root,contents:`
   export {selectArchivesEndedSince,selectArchiveSlice,selectFlaggedArchives,markArchivesUnavailable,clearArchivesUnavailable,
    ARCHIVE_SLICES,ARCHIVE_WRITE_LIMIT,YOUTUBE_ARCHIVE_AVAILABILITY_DAILY_JOB,prepareChannelSnapshot,applyChannelSnapshot} from './packages/db/src/d1/index.ts';
  `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],metafile:true,
   banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`}});
  assert.ok(!Object.keys(code.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)),'no PostgreSQL client in the D1 module bundle');
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'archive-availability',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'archive-availability-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();

  let calls,metrics,statements,hook;
  const originals=new WeakMap(),infos=new WeakMap();
  const wrap=(s,sql,params=[])=>{const w={
   bind:(...v)=>wrap(s.bind(...v),sql,v),
   all:async()=>{calls++;statements.push({sql,params});const res=await s.all();metrics.push(res.meta);return hook.all?hook.all(res,sql):res;},
   first:async col=>{calls++;return s.first(col);},
   run:async()=>{calls++;const res=await s.run();metrics.push(res.meta);return res;},
  };originals.set(w,s);infos.set(w,{sql,params});return w;};
  const binding={
   prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")),sql),
   batch:async ss=>{calls++;for(const s of ss){assert.ok(originals.has(s),'batch takes prepared statements of this binding');statements.push(infos.get(s));}
    const res=await d1.batch(ss.map(s=>originals.get(s)));res.forEach(x=>metrics.push(x.meta));return hook.batch?hook.batch(res):res;},
  };
  const reset=()=>{calls=0;metrics=[];statements=[];hook={};};
  const rowsRead=()=>metrics.reduce((n,m)=>n+m.rows_read,0);
  const plan=async({sql,params})=>(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(x=>x.detail);
  const insert=async(table,values)=>{const keys=Object.keys(values),vs=Object.values(values);
   await d1.prepare(`INSERT INTO public__${table}(${keys.join(',')})VALUES(${keys.map(()=>'?').join(',')})`).bind(...vs.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const ended=(n,endedAgo,extra={})=>insert('stream',{id:rid(n),channel_id:A,platform:'youtube',platform_video_id:vid(n),title:'配信 '+n,status:'ended',
   actual_start_at:ago(endedAgo+2*H),actual_end_at:ago(endedAgo),created_at:ago(endedAgo+3*H),updated_at:ago(endedAgo),...extra});
  const live=(n,extra={})=>ended(n,H,{status:'live',actual_end_at:null,...extra});
  const scheduled=(n,extra={})=>ended(n,H,{status:'scheduled',actual_start_at:null,actual_end_at:null,scheduled_start_at:ago(-H),...extra});
  // Bulk ended YouTube rows spread over every slice: id <hex(i%16)><i as 7 digits>-…-9<group>…, video <prefix, 3 letters><i as 8 digits>.
  const bulk=async(count,{group,prefix,endBase=ago(60*D),flagged=null,platform='youtube',hidden=0})=>{
   await d1.prepare(`INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,actual_end_at,is_hidden,hidden_reason,archive_unavailable_at,created_at,updated_at)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<?1-1)
    SELECT printf('%x%07d-0000-4000-9%03d-000000000000',i%16,i,?5),?3,?7,printf('%s%08d',?2,i),'o','ended',
     strftime('%Y-%m-%dT%H:%M:%f',?4,'-'||i||' minutes','-2 hours')||'000Z',strftime('%Y-%m-%dT%H:%M:%f',?4,'-'||i||' minutes')||'000Z',
     ?8,CASE WHEN ?8=1 THEN 'upstream_gone' END,?6,?4,?4 FROM n`)
    .bind(count,prefix,A,endBase,group,flagged,platform,hidden).run();};
  const value=async(name,id)=>d1.prepare(`SELECT ${name} AS v FROM public__stream WHERE id=?`).bind(id).first('v');
  const setup=async()=>{
   for(const n of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control'])await d1.prepare('DELETE FROM public__'+n).run();
   await d1.prepare('DELETE FROM app_ingest_operation').run();
   for(const [cid,slug] of [[A,'alpha'],[E,'echo']])await insert('channel',{id:cid,slug,display_name:slug,primary_platform:'youtube',is_active:1,review_status:'approved'});
   await insert('youtube_status_control',{id:1,mode:'legacy'});
   reset();
  };
  const FLAG=ago(2*D);

  await t.test('exported constants',()=>{
   assert.equal(r.ARCHIVE_SLICES,16);assert.equal(r.ARCHIVE_WRITE_LIMIT,50);
   assert.equal(r.YOUTUBE_ARCHIVE_AVAILABILITY_DAILY_JOB,'youtube-archive-availability-daily');
  });

  await t.test('ended since: visible ended YouTube rows at or after the stamp, newest first, by the partial end-time index',async()=>{
   await setup();
   await ended(1,H);await ended(2,47*H);await ended(3,48*H);await ended(4,48*H+1);await ended(5,10*D);
   await ended(6,2*H,{archive_unavailable_at:FLAG});await ended(7,3*H,{channel_id:E});
   await ended(11,H,{is_hidden:1,hidden_reason:'upstream_gone'});await ended(12,H,{platform:'twitch',platform_video_id:'twitch-vod-12'});
   await live(13);await scheduled(14);
   await bulk(3000,{group:1,prefix:'old'});
   reset();const got=await r.selectArchivesEndedSince(binding,ago(48*H),100);assert.equal(calls,1);
   assert.deepEqual(got,{truncated:false,rows:[
    {rowId:rid(1),videoId:vid(1),unavailable:false},{rowId:rid(6),videoId:vid(6),unavailable:true},{rowId:rid(7),videoId:vid(7),unavailable:false},
    {rowId:rid(2),videoId:vid(2),unavailable:false},{rowId:rid(3),videoId:vid(3),unavailable:false}]});
   const read=rowsRead();assert.ok(read<30,'ended-since rows_read '+read);
   const p=await plan(statements[0]);assert.ok(p.some(d=>d.includes('public__stream_ended_recent_idx')),JSON.stringify(p));
   reset();const cut=await r.selectArchivesEndedSince(binding,ago(48*H),2);
   assert.deepEqual(cut,{truncated:true,rows:[{rowId:rid(1),videoId:vid(1),unavailable:false},{rowId:rid(6),videoId:vid(6),unavailable:true}]});
  });

  await t.test('slice: one sixteenth of the visible ended YouTube rows by the first id digit, through the primary key, in keyset pages',async()=>{
   await setup();
   await bulk(1600,{group:2,prefix:'slc'});
   await ended(1,5*D,{id:rid(1,'a')});await ended(2,5*D,{id:rid(2,'a'),archive_unavailable_at:FLAG});
   await ended(3,5*D,{id:rid(3,'a'),is_hidden:1,hidden_reason:'upstream_gone'});await ended(4,5*D,{id:rid(4,'a'),platform:'twitch',platform_video_id:'twitch-vod-4'});
   await live(5,{id:rid(5,'a')});await ended(6,5*D,{id:rid(6,'b')});
   reset();const got=await r.selectArchiveSlice(binding,10,'',2500);assert.equal(calls,1);
   assert.equal(got.truncated,false);assert.equal(got.rows.length,102);
   assert.ok(got.rows.every(x=>x.rowId.startsWith('a')),'only slice a');
   assert.deepEqual(got.rows.filter(x=>!x.videoId.startsWith('slc')),[{rowId:rid(1,'a'),videoId:vid(1),unavailable:false},{rowId:rid(2,'a'),videoId:vid(2),unavailable:true}]);
   assert.ok(got.rows.every((x,i,a)=>i===0||a[i-1].rowId<x.rowId),'ordered by id');
   // The range is read in id order through the primary key: about the slice's own rows (105 here, Twitch and hidden
   // included), no sort, never the table.
   const read=rowsRead();assert.ok(read<130,'slice rows_read '+read);t.diagnostic(JSON.stringify({measured:'slice of ~105 rows',rowsRead:read}));
   const p=await plan(statements[0]);assert.ok(p.some(d=>d.includes('sqlite_autoindex_public__stream_1')),JSON.stringify(p));
   assert.ok(!p.some(d=>d.includes('TEMP B-TREE')),'no sort: '+JSON.stringify(p));
   reset();const f=await r.selectArchiveSlice(binding,15,'',2500);assert.equal(f.rows.length,100);assert.ok(f.rows.every(x=>x.rowId.startsWith('f')));
   // Keyset pages: every bulk row of slice a shares the prefix a0, so a pivot of two hex digits could not split them
   // (review r2 #2). Pages of 40 continue strictly after the last id and together return the slice once, in order.
   const pages=[];let after='';
   for(;;){reset();const page=await r.selectArchiveSlice(binding,10,after,40);pages.push({page,read:rowsRead()});if(!page.truncated)break;after=page.rows.at(-1).rowId;}
   assert.deepEqual(pages.map(x=>x.page.rows.length),[40,40,22]);
   assert.deepEqual(pages.flatMap(x=>x.page.rows),got.rows,'the pages are the slice, once, in order');
   assert.ok(pages.every(x=>x.read<60),'each page reads about its own rows: '+pages.map(x=>x.read));
   t.diagnostic(JSON.stringify({measured:'slice a in pages of 40',rowsRead:pages.map(x=>x.read)}));
   reset();const last=await r.selectArchiveSlice(binding,10,got.rows.at(-1).rowId,40);assert.deepEqual(last,{truncated:false,rows:[]});
  });

  await t.test('flagged: the stamped visible ended YouTube rows by the partial id index, in keyset pages',async()=>{
   await setup();
   await bulk(3000,{group:3,prefix:'pln'});
   await bulk(5,{group:4,prefix:'flg',flagged:ago(3*D)});
   await ended(1,5*D,{archive_unavailable_at:ago(9*D)});
   await ended(2,5*D,{archive_unavailable_at:FLAG,is_hidden:1,hidden_reason:'upstream_gone'});
   await ended(3,5*D,{id:rid(3,'c'),archive_unavailable_at:FLAG});
   reset();const got=await r.selectFlaggedArchives(binding,'',1000);assert.equal(calls,1);
   assert.equal(got.truncated,false);
   // Flagged bulk ids are 00000000-…, 10000001-…, 20000002-…, 30000003-…, 40000004-…; rid(1) is 00000001-….
   assert.deepEqual(got.rows.map(x=>x.videoId),['flg00000000',vid(1),'flg00000001','flg00000002','flg00000003','flg00000004',vid(3)]);
   assert.ok(got.rows.every(x=>x.unavailable===true));
   const read=rowsRead();assert.ok(read<20,'flagged rows_read '+read);t.diagnostic(JSON.stringify({measured:'7 flagged among 3,008 rows',rowsRead:read}));
   const p=await plan(statements[0]);assert.ok(p.some(d=>d.includes('public__stream_archive_unavailable_idx')),JSON.stringify(p));
   assert.ok(!p.some(d=>d.includes('TEMP B-TREE')),'no sort: '+JSON.stringify(p));
   // Keyset pages of 3: strictly after the last id, in id order, together the whole flagged set once.
   const p1=await r.selectFlaggedArchives(binding,'',3),p2=await r.selectFlaggedArchives(binding,p1.rows.at(-1).rowId,3),p3=await r.selectFlaggedArchives(binding,p2.rows.at(-1).rowId,3);
   assert.deepEqual([p1.truncated,p2.truncated,p3.truncated],[true,true,false]);
   assert.deepEqual([...p1.rows,...p2.rows,...p3.rows],got.rows);
   reset();const after=await r.selectFlaggedArchives(binding,'20000002-0000-4000-9004-000000000000',1000);
   assert.deepEqual(after.rows.map(x=>x.videoId),['flg00000003','flg00000004',vid(3)]);
   // A large flagged set (1,200 rows, more than one daily page): a later page reads about its own rows, not every
   // flagged row before its cursor.
   await bulk(1200,{group:6,prefix:'big',flagged:ago(4*D)});
   reset();const first=await r.selectFlaggedArchives(binding,'',1000);const firstRead=rowsRead();
   reset();const second=await r.selectFlaggedArchives(binding,first.rows.at(-1).rowId,1000);const secondRead=rowsRead();
   assert.deepEqual([first.truncated,first.rows.length,second.truncated,second.rows.length],[true,1000,false,207]);
   assert.ok(secondRead<3*210,'the second page reads about its 207 rows: '+secondRead);
   t.diagnostic(JSON.stringify({measured:'1,207 flagged rows in pages of 1,000',rowsRead:[firstRead,secondRead]}));
  });

  await t.test('mark and clear: only listed rows, only ended YouTube rows, idempotent, no updated_at or revision change; ingest keeps the stamp',async()=>{
   await setup();
   await ended(1,5*D);await ended(2,5*D);await ended(3,5*D,{archive_unavailable_at:ago(9*D)});
   await ended(4,5*D,{platform:'twitch',platform_video_id:'twitch-vod-4'});await live(5);await scheduled(6);await ended(7,5*D);
   await bulk(3000,{group:5,prefix:'his'});
   const snapshot=async()=>({
    rows:(await d1.prepare('SELECT id,archive_unavailable_at,updated_at,is_members_only FROM public__stream ORDER BY id').all()).results,
    candidate:await d1.prepare('SELECT candidate_revision v FROM app_reverse_revision WHERE id=1').first('v'),
    graph:await d1.prepare('SELECT graph_revision v FROM app_classify_revision WHERE id=1').first('v'),
    host:(await d1.prepare('SELECT stream_id,host_revision FROM app_correction_revision ORDER BY stream_id').all()).results,
   });
   const before=await snapshot();assert.equal(typeof before.candidate,'number');
   const STAMP=ago(0);
   reset();const marked=await r.markArchivesUnavailable(binding,[rid(1),rid(2),rid(3),rid(4),rid(5),rid(6),rid(99)],STAMP);
   assert.deepEqual(marked.sort((a,b)=>a.rowId<b.rowId?-1:1),[{rowId:rid(1),videoId:vid(1)},{rowId:rid(2),videoId:vid(2)}]);
   assert.equal(calls,1);assert.equal(metrics[0].changes,2,'no trigger writes for the stamp');
   // 3,000 unrelated ended rows: the update finds its rows through the primary key, not the status index.
   assert.ok(rowsRead()<40,'mark rows_read '+rowsRead());t.diagnostic(JSON.stringify({measured:'mark 7 ids among 3,007 ended rows',rowsRead:rowsRead()}));
   const mp=await plan(statements[0]);assert.ok(mp.some(d=>d.includes('sqlite_autoindex_public__stream_1')),JSON.stringify(mp));
   assert.ok(!mp.some(d=>d.includes('status')),JSON.stringify(mp));
   const after=await snapshot();
   assert.deepEqual(after.rows,before.rows.map(x=>[rid(1),rid(2)].includes(x.id)?{...x,archive_unavailable_at:STAMP}:x));
   assert.equal(after.candidate,before.candidate);assert.equal(after.graph,before.graph);assert.deepEqual(after.host,before.host);
   assert.equal(await value('archive_unavailable_at',rid(3)),ago(9*D),'an earlier stamp is kept');
   reset();assert.deepEqual(await r.markArchivesUnavailable(binding,[rid(1),rid(2)],STAMP),[]);assert.deepEqual(await snapshot(),after);
   reset();const cleared=await r.clearArchivesUnavailable(binding,[rid(1),rid(3),rid(7),rid(99)]);
   assert.deepEqual(cleared.sort((a,b)=>a.rowId<b.rowId?-1:1),[{rowId:rid(1),videoId:vid(1)},{rowId:rid(3),videoId:vid(3)}]);assert.equal(calls,1);
   assert.ok(rowsRead()<40,'clear rows_read '+rowsRead());t.diagnostic(JSON.stringify({measured:'clear 4 ids among 3,007 ended rows',rowsRead:rowsRead()}));
   const cp=await plan(statements[0]);assert.ok(cp.some(d=>d.includes('sqlite_autoindex_public__stream_1')),JSON.stringify(cp));
   assert.equal(await value('archive_unavailable_at',rid(1)),null);assert.equal(await value('archive_unavailable_at',rid(2)),STAMP);
   assert.equal(await value('updated_at',rid(3)),before.rows.find(x=>x.id===rid(3)).updated_at);
   reset();assert.deepEqual(await r.clearArchivesUnavailable(binding,[rid(1),rid(3)]),[]);
   // A later poll of the row: the ingest update list leaves the column out, so the stamp survives.
   const command=await r.prepareChannelSnapshot({channelId:A,platform:'youtube',skipOrphanReconciliation:true,streams:[{platformVideoId:vid(2),title:'配信 2 changed',description:null,
    status:'ended',scheduledStartAt:null,actualStartAt:new Date(NOW_MS-5*D-2*H),actualEndAt:new Date(NOW_MS-5*D),concurrentViewers:null,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null}]},{issuedAt:new Date(NOW)});
   await r.applyChannelSnapshot(binding,command);
   assert.equal(await value('title',rid(2)),'配信 2 changed');assert.equal(await value('archive_unavailable_at',rid(2)),STAMP);
  });

  await t.test('lost, malformed and truncated write receipts throw once and are never retried',async()=>{
   const corruptions={
    'success-false':res=>{res[0].success=false;return res;},
    'missing-changes':res=>{res[1].results=[];return res;},
    'count-mismatch':res=>{res[1].results[0].affected_count+=1;return res;},
    'truncated-returning':res=>{res[0].results=res[0].results.slice(1);return res;},
    'short-batch':res=>res.slice(0,1),
    'foreign-row':res=>{res[0].results[0]={...res[0].results[0],id:rid(999)};return res;},
   };
   for(const [kind,corrupt] of Object.entries(corruptions)){
    await setup();await ended(1,5*D);await ended(2,5*D);await ended(3,5*D,{archive_unavailable_at:FLAG});await ended(4,5*D,{archive_unavailable_at:FLAG});
    reset();hook.batch=corrupt;await assert.rejects(r.markArchivesUnavailable(binding,[rid(1),rid(2)],ago(0)),{message:'Unknown archive-availability mark acknowledgement; do not retry'},kind);assert.equal(calls,1,kind);
    reset();hook.batch=corrupt;await assert.rejects(r.clearArchivesUnavailable(binding,[rid(3),rid(4)]),{message:'Unknown archive-availability clear acknowledgement; do not retry'},kind);assert.equal(calls,1,kind);
   }
   await setup();await ended(1,5*D);
   const readCorruptions={'success-false':res=>({...res,success:false}),'not-array':res=>({...res,results:null}),'bad-row':res=>({...res,results:[{rowId:'x',videoId:vid(1),unavailable:0}]}),
    'bad-flag':res=>({...res,results:[{rowId:rid(1),videoId:vid(1),unavailable:2}]}),'too-many':res=>({...res,results:Array.from({length:12},(_,i)=>({rowId:rid(i),videoId:vid(i),unavailable:0}))})};
   for(const [kind,corrupt] of Object.entries(readCorruptions)){
    reset();hook.all=corrupt;await assert.rejects(r.selectArchivesEndedSince(binding,ago(48*H),10),UNKNOWN,kind);
    reset();hook.all=corrupt;await assert.rejects(r.selectFlaggedArchives(binding,'',10),UNKNOWN,kind);
    reset();hook.all=corrupt;await assert.rejects(r.selectArchiveSlice(binding,0,'',10),UNKNOWN,kind);
   }
   // A keyset page must be in id order, strictly after its cursor, and (for a slice) inside the slice.
   const page=ids=>res=>({...res,results:ids.map(id=>({rowId:id,videoId:vid(1),unavailable:0}))});
   for(const [kind,corrupt,cursor] of [['descending',page([rid(2),rid(1)]),''],['repeated',page([rid(1),rid(1)]),''],['at-cursor',page([rid(5)]),rid(5)],['before-cursor',page([rid(3)]),rid(5)]]){
    reset();hook.all=corrupt;await assert.rejects(r.selectFlaggedArchives(binding,cursor,10),UNKNOWN,kind);
    reset();hook.all=corrupt;await assert.rejects(r.selectArchiveSlice(binding,0,cursor,10),UNKNOWN,kind);
   }
   reset();hook.all=page([rid(1,'1')]);await assert.rejects(r.selectArchiveSlice(binding,0,'',10),UNKNOWN,'outside the slice');
   reset();hook.all=page([rid(2),rid(1)]);assert.equal((await r.selectArchivesEndedSince(binding,ago(48*H),10)).rows.length,2,'ended-since is ordered by time, not id');
  });

  await t.test('bad input throws before any statement',async()=>{
   await setup();
   const ids51=Array.from({length:51},(_,i)=>rid(i));
   const cases=[
    ()=>r.selectArchivesEndedSince(binding,'2026-11-06',10),()=>r.selectArchivesEndedSince(binding,ago(H),0),()=>r.selectArchivesEndedSince(binding,ago(H),5001),
    ()=>r.selectArchiveSlice(binding,16,'',10),()=>r.selectArchiveSlice(binding,-1,'',10),()=>r.selectArchiveSlice(binding,1.5,'',10),()=>r.selectArchiveSlice(binding,1,'',0),
    ()=>r.selectArchiveSlice(binding,1,rid(1,'2'),10),()=>r.selectArchiveSlice(binding,1,'1',10),()=>r.selectArchiveSlice(binding,1,'10',10),
    ()=>r.selectArchiveSlice(binding,1,'1A000001-0000-4000-8000-00000000000A',10),()=>r.selectArchiveSlice(binding,1,null,10),()=>r.selectArchiveSlice(binding,1,undefined,10),
    ()=>r.selectFlaggedArchives(binding,'',0),()=>r.selectFlaggedArchives(binding,'',1.5),()=>r.selectFlaggedArchives(binding,'0',10),
    ()=>r.selectFlaggedArchives(binding,'g',10),()=>r.selectFlaggedArchives(binding,'0A000001-0000-4000-8000-00000000000A',10),()=>r.selectFlaggedArchives(binding,3,10),
    ()=>r.selectFlaggedArchives(binding,null,10),
    ()=>r.markArchivesUnavailable(binding,[],ago(0)),()=>r.markArchivesUnavailable(binding,ids51,ago(0)),()=>r.markArchivesUnavailable(binding,[rid(1),rid(1)],ago(0)),
    ()=>r.markArchivesUnavailable(binding,['x'],ago(0)),()=>r.markArchivesUnavailable(binding,[rid(1)],'2026-11-06T12:00:00Z'),
    ()=>r.clearArchivesUnavailable(binding,[]),()=>r.clearArchivesUnavailable(binding,ids51),()=>r.clearArchivesUnavailable(binding,[rid(1),rid(1)]),()=>r.clearArchivesUnavailable(binding,[5]),
   ];
   for(const [i,call] of cases.entries()){reset();await assert.rejects(call(),/^Error: Invalid archive-availability|Invalid archive-availability/,'case '+i);assert.equal(calls,0,'case '+i);}
   reset();assert.deepEqual(await r.markArchivesUnavailable(binding,ids51.slice(0,50),ago(0)),[]);assert.equal(calls,1,'fifty ids is the write size');
  });
 }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
