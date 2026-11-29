import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

// Same-name teammates (Oct 15): two identities share the roster name まいたけ, and the one already approved on the host's
// earlier ITNEXT streams is the teammate. lookup_identity and the participation check now show, for each matching
// external identity, how many of the reviewed host's other streams it was approved on, with the latest titles. The
// history query (run here against a local D1 with production's indexes) must read the identities' own links, not the
// collaborator or stream table.
const root=new URL('../../',import.meta.url).pathname;
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
async function load(){
 const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export { SQL } from './apps/worker/src/review/instant-reviewer.ts';",loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'});
 const dir=mkdtempSync(tmpdir()+'/d1-history-');writeFileSync(dir+'/review.mjs',code.outputFiles[0].text);
 return {dir,module:await import(pathToFileURL(dir+'/review.mjs'))};
}
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
// The columns the history query reads, as production D1 has them, and production's indexes on them.
const schema=[
 'CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,status TEXT,platform TEXT,platform_video_id TEXT,title TEXT,scheduled_start_at TEXT,actual_start_at TEXT,created_at TEXT,is_hidden INTEGER)',
 'CREATE TABLE public__stream_collaborator(id TEXT PRIMARY KEY,stream_id TEXT,raw_name TEXT,matched_channel_id TEXT,review_status TEXT,created_at TEXT,external_streamer_id TEXT,source TEXT)',
 'CREATE INDEX public__stream_status_scheduled_idx ON public__stream(status,scheduled_start_at)',
 'CREATE INDEX public__stream_actual_start_idx ON public__stream(actual_start_at)',
 'CREATE INDEX public__stream_channel_status_idx ON public__stream(channel_id,status)',
 'CREATE INDEX public__stream_created_at_id_idx ON public__stream(created_at,id)',
 'CREATE UNIQUE INDEX public__stream_platform_video_unique ON public__stream(platform,platform_video_id)',
 'CREATE INDEX app_worker_stream_channel_anchor ON public__stream(channel_id,coalesce(actual_start_at,scheduled_start_at,created_at))',
 'CREATE INDEX public__stream_collaborator_external_idx ON public__stream_collaborator(external_streamer_id) WHERE (external_streamer_id IS NOT NULL)',
 "CREATE INDEX public__stream_collaborator_pending_idx ON public__stream_collaborator(created_at) WHERE (review_status = 'pending')",
 'CREATE INDEX public__stream_collaborator_source_idx ON public__stream_collaborator(source)',
 'CREATE INDEX public__stream_collaborator_stream_idx ON public__stream_collaborator(stream_id)',
 'CREATE UNIQUE INDEX public__stream_collaborator_stream_raw_unique ON public__stream_collaborator(stream_id,raw_name)',
 "CREATE INDEX app_admin_collaborator_reviewed ON public__stream_collaborator(review_status,created_at,id) WHERE review_status<>'pending'",
];
const stream=(id,channel,start,title,extra={})=>({id,channel_id:channel,status:'ended',platform:'youtube',platform_video_id:'v'+id,title,scheduled_start_at:start,actual_start_at:start,created_at:start,is_hidden:0,...extra});
const chip=(id,streamId,name,ext,status='approved')=>({id,stream_id:streamId,raw_name:name,matched_channel_id:null,review_status:status,created_at:'2026-10-01T00:00:00Z',external_streamer_id:ext,source:'manual'});

test("the identity history counts a guest's approved links on the reviewed hosts' other streams and reads only that guest's links",async()=>{
 const {dir,module:m}=await load();const mf=local('identity-history');
 try{
  const d1=await mf.getD1Database('DB');
  for(const sql of schema)await d1.prepare(sql).run();
  const streams=[
   stream('now','hinano','2026-10-15T11:00:00.000000Z','ITNEXT Regular Stage Day 1',{status:'scheduled',actual_start_at:null}),
   stream('a','hinano','2026-10-14 13:00:00+00','ITNEXT スクリム'),
   stream('b','hinano','2026-10-12T13:00:00.000000Z','ITNEXT顔合わせ＆スクリム'),
   stream('c','hinano','2026-10-10T13:00:00.000000Z','old ITNEXT custom'),
   stream('d','hinano','2026-10-13T13:00:00.000000Z','hidden one',{is_hidden:1}),
   stream('e','hinano','2026-10-11T13:00:00.000000Z','rejected one'),
   stream('f','hinano','2026-10-09T13:00:00.000000Z','oldest ITNEXT'),
   stream('y','yuuhi','2026-10-01T13:00:00.000000Z','ろるかすたむ'),
  ];
  const chips=[chip('k1','a','まいたけ','tw'),chip('k2','b','まいたけー','tw'),chip('k3','c','まいたけ','tw'),chip('k4','d','まいたけ','tw'),chip('k5','e','まいたけ','tw','rejected'),
   chip('k6','f','まいたけ','tw'),chip('k7','y','まいたけ','tw'),chip('k8','now','まいたけ','tw','pending'),
   // One stream chips the same person under two names (Codex round 1 of #1524): it is still one stream.
   chip('k9','a','まいたけー','tw')];
  // The bulk: 2,000 other streams of the same host with other guests (and chips with no identity), as production has.
  for(let i=0;i<2000;i++){streams.push(stream('o'+i,'hinano',`2026-09-${String(1+i%28).padStart(2,'0')} 12:00:00+00`,'other '+i));chips.push(chip('x'+i,'o'+i,'guest '+i,'ext'+(i%300)),chip('z'+i,'o'+i,'name '+i,null));}
  const put=(table,rows)=>d1.batch(rows.map(r=>d1.prepare(`INSERT INTO ${table}(${Object.keys(r).join(',')}) VALUES(${Object.keys(r).map(()=>'?').join(',')})`).bind(...Object.values(r))));
  for(let i=0;i<streams.length;i+=50)await put('public__stream',streams.slice(i,i+50));
  for(let i=0;i<chips.length;i+=50)await put('public__stream_collaborator',chips.slice(i,i+50));
  const r=await d1.prepare(m.SQL.identityHistory).bind(JSON.stringify(['tw','yt']),JSON.stringify(['hinano']),JSON.stringify(['now'])).all();
  // Approved, visible, not the stream under review, this host only: streams a, b, c and f (a once, though chipped twice);
  // the latest three titles, newest first (start times in both stored formats).
  assert.deepEqual(r.results.map(x=>[x.id,x.host_id,x.n,x.title]),[['tw','hinano',4,'ITNEXT スクリム'],['tw','hinano',4,'ITNEXT顔合わせ＆スクリム'],['tw','hinano',4,'old ITNEXT custom']]);
  // About six rows a link (the index search, the stream by key, the distinct, window and subquery steps: 56 for these
  // 9 links);
  // a walk of either table would read over 4,000.
  assert.ok(r.meta.rows_read<=100,`identity history read ${r.meta.rows_read} rows`);
  // A guest with no links reads nothing much either.
  const none=await d1.prepare(m.SQL.identityHistory).bind(JSON.stringify(['yt']),JSON.stringify(['hinano']),JSON.stringify(['now'])).all();
  assert.deepEqual(none.results,[]);
  assert.ok(none.meta.rows_read<=10,`empty history read ${none.meta.rows_read} rows`);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});
