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
const NOW='2026-11-05T12:00:00.000Z',NOW_MS=Date.parse(NOW),NOW6='2026-11-05T12:00:00.000000Z';
const M=60000,H=60*M,D=24*H;
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const ago=ms=>stamp(NOW_MS-ms);
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const row=n=>id(1000+n);
const vid=n=>'v'+String(n).padStart(10,'0');
const uc=n=>'UC'+String(n).padStart(22,'0');
// Channels: A active+approved with two YouTube links and a Twitch link; B inactive;
// C pending review; E and F other active, approved channels with one YouTube link.
const A=id(1),B=id(2),C=id(3),E=id(5),F=id(6);
const LA1=id(11),LA2=id(12),LAT=id(13),LB=id(21),LC=id(31),LE=id(51),LF=id(61);
const UNKNOWN=/Unknown members-only [a-z-]+ acknowledgement; do not retry$/;

// Failure modes (contract-pr1 §2.2, §4.B; design §2, §11) recorded before the code:
// - a candidate query that walks public__stream (old ended rows, hidden no-shows)
//   instead of the phase windows: rows_read must stay bounded and no SCAN appears;
// - a write that crosses channels or platforms, re-flags an already flagged row,
//   touches updated_at, or bumps the reverse/correction/classify revisions;
// - ingest that later overwrites the flag back to 0;
// - a clear that removes a young, unflagged, other-channel or Twitch row, or more
//   than three rows;
// - a lost, malformed or truncated D1 receipt treated as success (must throw, no retry);
// - bad input reaching D1 at all (must throw before any statement).
// Added after the PR #1609 review, round 2 (findings 3 and 4):
// - a set of a link whose stored trip marker is live (another process marked it after this one read the row);
// - a marker lost to unrelated-link contention, a row that grows without bound, or unreadable text stopping the lane.
test('members-only D1 module on local workerd D1',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-youtube-availability-');let mf;
 try{
  const code=await build({stdin:{resolveDir:root,contents:`
   export {selectMembersEventCandidates,selectMembersLinks,matchMembersPage,countMembersSpan,setMembersOnly,
    selectFlaggedMembers,clearMembersOnly,readAvailabilityDailyJob,MEMBERS_EVENT_WINDOWS,MEMBERS_EVENT_CANDIDATE_LIMIT,
    MEMBERS_FLAGGED_LIMIT,YOUTUBE_AVAILABILITY_DAILY_JOB,readMembersTripState,markMembersTrip,clearMembersTrip,YOUTUBE_AVAILABILITY_TRIP_STATE,
    MEMBERS_TRIP_MARKERS_MAX,prepareChannelSnapshot,applyChannelSnapshot} from './packages/db/src/d1/index.ts';
  `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],metafile:true,
   banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`}});
  assert.ok(!Object.keys(code.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)),'no PostgreSQL client in the D1 module bundle');
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'youtube-availability',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'youtube-availability-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();

  // Instrumented binding: counts calls, keeps every result's meta, records the
  // SQL and parameters of each read and lets a subtest corrupt a receipt.
  let calls,metrics,statements,hook;
  const originals=new WeakMap();
  const wrap=(s,sql,params=[])=>{const w={
   bind:(...v)=>wrap(s.bind(...v),sql,v),
   all:async()=>{calls++;statements.push({sql,params});const res=await s.all();metrics.push(res.meta);return hook.all?hook.all(res,sql):res;},
   first:async col=>{calls++;return s.first(col);},
   run:async()=>{calls++;const res=await s.run();metrics.push(res.meta);return res;},
  };originals.set(w,s);return w;};
  const binding={
   prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")),sql),
   batch:async ss=>{calls++;for(const s of ss)assert.ok(originals.has(s),'batch takes prepared statements of this binding');
    const res=await d1.batch(ss.map(s=>originals.get(s)));res.forEach(x=>metrics.push(x.meta));return hook.batch?hook.batch(res):res;},
  };
  const reset=()=>{calls=0;metrics=[];statements=[];hook={};};
  const rowsRead=()=>metrics.reduce((n,m)=>n+m.rows_read,0);
  const plan=async({sql,params})=>(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(x=>x.detail);
  const insert=async(table,values)=>{const keys=Object.keys(values),vs=Object.values(values);
   await d1.prepare(`INSERT INTO public__${table}(${keys.join(',')})VALUES(${keys.map(()=>'?').join(',')})`).bind(...vs.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const stream=(n,extra={})=>insert('stream',{id:row(n),channel_id:A,platform:'youtube',platform_video_id:vid(n),title:'配信 '+n,status:'ended',
   actual_start_at:ago(30*D),actual_end_at:ago(30*D-H),created_at:ago(30*D),updated_at:ago(30*D),...extra});
  const live=(n,startedAgo,extra={})=>stream(n,{status:'live',actual_start_at:ago(startedAgo),actual_end_at:null,created_at:ago(startedAgo+H),...extra});
  const scheduled=(n,createdAgo,extra={})=>stream(n,{status:'scheduled',scheduled_start_at:ago(-H),actual_start_at:null,actual_end_at:null,created_at:ago(createdAgo),...extra});
  const ended=(n,endedAgo,extra={})=>stream(n,{actual_start_at:ago(endedAgo+2*H),actual_end_at:ago(endedAgo),created_at:ago(endedAgo+3*H),...extra});
  // Bulk rows through one recursive INSERT: ids 00000000-0000-4000-9<group>-<n>, video ids <prefix><n>.
  const bulk=async(count,{group,prefix,channel=A,status='ended',hidden=0,reason=null,flagged=0,endBase=ago(10*D),createdBase=ago(10*D)})=>{
   await d1.prepare(`INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,scheduled_start_at,actual_start_at,actual_end_at,
     is_hidden,hidden_reason,is_members_only,created_at,updated_at)
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<?1-1)
    SELECT printf('00000000-0000-4000-9%03d-%012d',?10,i),?3,'youtube',printf('%s%08d',?2,i),'o',?4,
     CASE WHEN ?4='scheduled' THEN strftime('%Y-%m-%dT%H:%M:%f',?7,'-'||i||' minutes')||'000Z' END,
     CASE WHEN ?4='ended' THEN strftime('%Y-%m-%dT%H:%M:%f',?7,'-'||i||' minutes','-2 hours')||'000Z' END,
     CASE WHEN ?4='ended' THEN strftime('%Y-%m-%dT%H:%M:%f',?7,'-'||i||' minutes')||'000Z' END,
     ?5,?6,?8,strftime('%Y-%m-%dT%H:%M:%f',?9,'-'||i||' minutes')||'000Z',?9 FROM n`)
    .bind(count,prefix,channel,status,hidden,reason,endBase,flagged,createdBase,group).run();};
  const flag=async(values)=>{for(const [n,v] of Object.entries(values))await d1.prepare('UPDATE public__stream SET is_members_only=? WHERE id=?').bind(v,row(Number(n))).run();};
  const column=async(name,n)=>d1.prepare(`SELECT ${name} AS v FROM public__stream WHERE id=?`).bind(row(n)).first('v');
  const setup=async()=>{
   for(const n of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control','worker_job_run'])await d1.prepare('DELETE FROM public__'+n).run();
   await d1.prepare('DELETE FROM app_ingest_operation').run();
   for(const [cid,slug,active,review] of [[A,'alpha',1,'approved'],[B,'bravo',0,'approved'],[C,'charlie',1,'pending'],[E,'echo',1,'approved'],[F,'foxtrot',1,'approved']])
    await insert('channel',{id:cid,slug,display_name:slug,primary_platform:'youtube',is_active:active,review_status:review});
   for(const [lid,cid,platform,pcid] of [[LA1,A,'youtube',uc(1)],[LA2,A,'youtube',uc(2)],[LAT,A,'twitch','alpha_tv'],[LB,B,'youtube',uc(3)],[LC,C,'youtube',uc(4)],[LE,E,'youtube',uc(5)],[LF,F,'youtube',uc(6)]])
    await insert('channel_platform_link',{id:lid,channel_id:cid,platform,platform_channel_id:pcid});
   await insert('youtube_status_control',{id:1,mode:'legacy'});
   reset();
  };

  await t.test('exported constants match the contract',()=>{
   assert.deepEqual(r.MEMBERS_EVENT_WINDOWS,{scheduledCreatedFromMs:3*H,scheduledCreatedToMs:30*M,liveStartedFromMs:3*H,liveStartedToMs:5*M,endedFromMs:4*H,endedToMs:H});
   assert.equal(r.MEMBERS_EVENT_CANDIDATE_LIMIT,300);assert.equal(r.MEMBERS_FLAGGED_LIMIT,500);assert.equal(r.YOUTUBE_AVAILABILITY_DAILY_JOB,'youtube-availability-daily');
  });

  await t.test('event candidates: phase windows, eligibility, one row per YouTube link, live then scheduled then ended',async()=>{
   await setup();
   // live: started 5 min to 3 h ago, inclusive
   await live(1,H);await live(2,5*M);await live(3,3*H);await live(4,5*M-1);await live(5,3*H+1);
   // scheduled: created 30 min to 3 h ago, inclusive
   await scheduled(11,H);await scheduled(12,30*M);await scheduled(13,3*H);await scheduled(14,30*M-1);await scheduled(15,3*H+1);
   // ended: ended 1 h to 4 h ago, inclusive
   await ended(21,2*H);await ended(22,H);await ended(23,4*H);await ended(24,H-1);await ended(25,4*H+1);
   // hidden, flagged, Twitch, inactive and unapproved channels: all in window, all excluded
   await live(31,H,{is_hidden:1,hidden_reason:'upstream_gone'});await scheduled(32,H,{is_hidden:1,hidden_reason:'youtube_no_show'});await ended(33,2*H,{is_hidden:1,hidden_reason:'upstream_gone'});
   await live(34,H,{is_members_only:1});await scheduled(35,H,{is_members_only:1});await ended(36,2*H,{is_members_only:1});
   await live(37,H,{platform:'twitch',platform_video_id:'twitch-live-37'});await ended(38,2*H,{platform:'twitch',platform_video_id:'twitch-vod-38'});
   await live(39,H,{channel_id:B});await ended(40,2*H,{channel_id:C});
   // another eligible channel with one link
   await live(41,2*H,{channel_id:E});await ended(42,3*H,{channel_id:E});
   reset();const got=await r.selectMembersEventCandidates(binding,NOW_MS);assert.equal(calls,1);
   const key=c=>[c.rowId,c.linkId].join('|');
   const expect=[];const add=(phase,ns,links)=>{const part=[];for(const n of ns)for(const [lid,cid,pcid] of links(n))part.push({rowId:row(n),channelId:cid,linkId:lid,platformChannelId:pcid,platformVideoId:vid(n),phase});part.sort((a,b)=>key(a)<key(b)?-1:1);expect.push(...part);};
   const linksOf=n=>n===41||n===42?[[LE,E,uc(5)]]:[[LA1,A,uc(1)],[LA2,A,uc(2)]];
   add('live',[1,2,3,41],linksOf);add('scheduled',[11,12,13],linksOf);add('ended',[21,22,23,42],linksOf);
   assert.deepEqual(got,expect);
   // every channel or link condition is read fresh
   await d1.prepare('UPDATE public__channel SET is_active=0 WHERE id=?').bind(E).run();
   assert.ok((await r.selectMembersEventCandidates(binding,NOW_MS)).every(c=>c.channelId===A));
   await d1.prepare("UPDATE public__channel SET is_active=1,review_status='rejected' WHERE id=?").bind(E).run();
   assert.ok((await r.selectMembersEventCandidates(binding,NOW_MS)).every(c=>c.channelId===A));
  });

  await t.test('event candidates stop at 300 rows in candidate order',async()=>{
   await setup();for(let n=0;n<301;n++)await ended(100+n,2*H,{channel_id:E});await live(1,H,{channel_id:E});
   const got=await r.selectMembersEventCandidates(binding,NOW_MS);
   assert.equal(got.length,300);assert.deepEqual(got[0],{rowId:row(1),channelId:E,linkId:LE,platformChannelId:uc(5),platformVideoId:vid(1),phase:'live'});
   assert.deepEqual(got.slice(1).map(c=>c.rowId),Array.from({length:299},(_,i)=>row(100+i)));
   // Review round 1, finding 3: the LIMIT can cut a channel's links on the last row. The lane counts a channel's
   // YouTube links from its candidate rows and leaves that last row out, so this must stay the cut it guards.
   await setup();for(let n=0;n<299;n++)await ended(100+n,2*H,{channel_id:E});await ended(399,2*H);
   const cut=await r.selectMembersEventCandidates(binding,NOW_MS);
   assert.equal(cut.length,300);
   assert.deepEqual(cut[299],{rowId:row(399),channelId:A,linkId:LA1,platformChannelId:uc(1),platformVideoId:vid(399),phase:'ended'});
   assert.ok(!cut.some(c=>c.linkId===LA2),'the second link of the last row is cut');
  });

  await t.test('event candidates, match and span read bounded rows over 5,000 old ended rows and 1,000 hidden no-shows',async()=>{
   await setup();
   await bulk(5000,{group:1,prefix:'old',endBase:ago(10*D),createdBase:ago(10*D)});
   await bulk(1000,{group:2,prefix:'nos',channel:F,status:'scheduled',hidden:1,reason:'youtube_no_show',endBase:ago(20*D),createdBase:ago(20*D)});
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream').first()).n,6000);
   await live(1,H);await live(2,4*H);await scheduled(11,H);await ended(21,2*H);await ended(22,3*D);await ended(23,6*D);
   reset();const got=await r.selectMembersEventCandidates(binding,NOW_MS);
   assert.deepEqual(got.map(c=>c.rowId+':'+c.phase),[row(1)+':live',row(1)+':live',row(11)+':scheduled',row(11)+':scheduled',row(21)+':ended',row(21)+':ended']);
   const candidatesRead=rowsRead();assert.ok(candidatesRead<200,'candidate rows_read '+candidatesRead);
   const candidatePlan=await plan(statements[0]);
   assert.ok(!candidatePlan.some(d=>/^SCAN (s|c|l|public__\w+)\b/.test(d)),JSON.stringify(candidatePlan));
   for(const index of ['public__stream_status_scheduled_idx','public__stream_created_at_id_idx','public__stream_ended_recent_idx','public__channel_platform_link_channel_id_idx'])
    assert.ok(candidatePlan.some(d=>d.includes(index)),index+' '+JSON.stringify(candidatePlan));

   const page=[vid(1),vid(11),vid(21),vid(22),vid(23),'old00000007','old00004999','nos00000001',vid(98),vid(99)];
   reset();const matched=await r.matchMembersPage(binding,A,page);
   assert.deepEqual(matched.map(m=>m.platformVideoId).sort(),[vid(1),vid(11),vid(21),vid(22),vid(23),'old00000007','old00004999'].sort());
   const matchRead=rowsRead();assert.ok(matchRead<=2*page.length,'match rows_read '+matchRead);
   const matchPlan=await plan(statements[0]);assert.ok(matchPlan.some(d=>d.includes('public__stream_platform_video_unique')),JSON.stringify(matchPlan));
   assert.ok(!matchPlan.some(d=>/^SCAN (s|public__stream)\b/.test(d)),JSON.stringify(matchPlan));

   reset();assert.equal(await r.countMembersSpan(binding,A,ago(7*D)),6);
   const spanRead=rowsRead();assert.ok(spanRead<50,'span rows_read '+spanRead);
   const spanPlan=await plan(statements[0]);
   for(const index of ['public__stream_ended_archive_idx','app_worker_stream_channel_anchor'])assert.ok(spanPlan.some(d=>d.includes(index)),index+' '+JSON.stringify(spanPlan));
   assert.ok(!spanPlan.some(d=>/^SCAN (s|public__stream)\b/.test(d)),JSON.stringify(spanPlan));
   // Review round 1: the scheduled/live arm walked every hidden no-show of the channel (about 1,003
   // rows for 1,000). It is now bounded by the stamp, so no-shows anchored before it are never read.
   reset();assert.equal(await r.countMembersSpan(binding,F,ago(7*D)),0);
   const spanOverNoShows=rowsRead();assert.ok(spanOverNoShows<50,'span rows_read over 1,000 hidden no-shows '+spanOverNoShows);
   t.diagnostic(JSON.stringify({case:'members-rows-read',candidates:candidatesRead,match:matchRead,span:spanRead,spanOverHiddenNoShows:spanOverNoShows}));
  });

  await t.test('links: active, approved YouTube links only, by id; more than 100 throws',async()=>{
   await setup();
   assert.deepEqual(await r.selectMembersLinks(binding),[
    {linkId:LA1,channelId:A,channelSlug:'alpha',platformChannelId:uc(1)},{linkId:LA2,channelId:A,channelSlug:'alpha',platformChannelId:uc(2)},
    {linkId:LE,channelId:E,channelSlug:'echo',platformChannelId:uc(5)},{linkId:LF,channelId:F,channelSlug:'foxtrot',platformChannelId:uc(6)}]);
   assert.equal(calls,1);
   for(let n=0;n<96;n++)await insert('channel_platform_link',{id:id(500+n),channel_id:E,platform:'youtube',platform_channel_id:uc(100+n)});
   assert.equal((await r.selectMembersLinks(binding)).length,100);
   await insert('channel_platform_link',{id:id(600),channel_id:F,platform:'youtube',platform_channel_id:uc(600)});
   await assert.rejects(r.selectMembersLinks(binding),/100/);
  });

  await t.test('match: same channel and YouTube only, hidden rows included, flag returned as a boolean',async()=>{
   await setup();
   await live(1,H);await ended(2,2*D,{is_members_only:1});await ended(3,2*D,{is_hidden:1,hidden_reason:'upstream_gone'});
   await ended(4,2*D,{channel_id:E});await ended(5,2*D,{platform:'twitch',platform_video_id:vid(9)});
   reset();const got=await r.matchMembersPage(binding,A,[vid(1),vid(2),vid(3),vid(4),vid(9),vid(77)]);
   assert.deepEqual(got.sort((a,b)=>a.rowId<b.rowId?-1:1),[
    {rowId:row(1),platformVideoId:vid(1),isMembersOnly:false},{rowId:row(2),platformVideoId:vid(2),isMembersOnly:true},{rowId:row(3),platformVideoId:vid(3),isMembersOnly:false}]);
   assert.equal(calls,1);
   reset();assert.deepEqual(await r.matchMembersPage(binding,A,[]),[]);assert.deepEqual(await r.setMembersOnly(binding,A,LA1,[],NOW_MS),[]);assert.deepEqual(await r.clearMembersOnly(binding,A,[],ago(D)),[]);
   assert.equal(calls,0,'an empty page needs no statement');
  });

  await t.test('span: visible ended YouTube rows since the stamp plus visible scheduled and live rows of the channel',async()=>{
   await setup();
   await ended(1,2*D);await ended(2,7*D);await ended(3,7*D+1);await ended(4,D,{is_hidden:1,hidden_reason:'upstream_gone'});
   await ended(5,D,{platform:'twitch',platform_video_id:'twitch-vod-5'});await ended(6,D,{channel_id:E});
   await live(7,H);await scheduled(8,H);await scheduled(9,20*D);await scheduled(10,20*D,{is_hidden:1,hidden_reason:'youtube_no_show'});
   await live(11,H,{platform:'twitch',platform_video_id:'twitch-live-11'});await live(12,H,{channel_id:E});await live(13,H,{is_members_only:1});
   // Scheduled and live rows count from the stamp on (coalesce(actual_start_at,scheduled_start_at,created_at)):
   // a stale schedule or a live that started before the oldest publish time is not on the page anyway.
   await scheduled(14,30*D,{scheduled_start_at:ago(10*D)});await live(15,8*D);
   reset();assert.equal(await r.countMembersSpan(binding,A,ago(7*D)),6);assert.equal(calls,1);
   assert.equal(await r.countMembersSpan(binding,A,ago(H)),4);
   assert.equal(await r.countMembersSpan(binding,E,ago(7*D)),2);
  });

  await t.test('set: listed ids of that channel on YouTube that are 0; idempotent; no updated_at or revision change; ingest keeps the flag',async()=>{
   await setup();
   await live(1,H);await scheduled(2,H);await ended(3,2*D,{is_members_only:1});await live(4,2*H);
   await ended(5,2*D,{channel_id:E});await live(6,H,{platform:'twitch',platform_video_id:vid(1)});
   await ended(7,2*D,{is_hidden:1,hidden_reason:'upstream_gone'});
   const snapshot=async()=>({
    rows:(await d1.prepare('SELECT id,platform,is_members_only,updated_at FROM public__stream ORDER BY id').all()).results,
    candidate:await d1.prepare('SELECT candidate_revision v FROM app_reverse_revision WHERE id=1').first('v'),
    graph:await d1.prepare('SELECT graph_revision v FROM app_classify_revision WHERE id=1').first('v'),
    host:(await d1.prepare('SELECT stream_id,host_revision FROM app_correction_revision ORDER BY stream_id').all()).results,
   });
   const before=await snapshot();assert.equal(typeof before.candidate,'number');assert.equal(typeof before.graph,'number');assert.equal(before.host.length,7);
   reset();const changed=await r.setMembersOnly(binding,A,LA1,[vid(1),vid(2),vid(3),vid(5),vid(7),vid(99)],NOW_MS);
   assert.deepEqual([...changed].sort(),[row(1),row(2),row(7)]);assert.equal(calls,1);
   assert.equal(metrics.length,2);assert.equal(metrics[0].changes,3,'no trigger writes for the flag');
   const after=await snapshot();
   assert.deepEqual(after.rows,before.rows.map(x=>[row(1),row(2),row(7)].includes(x.id)&&x.platform==='youtube'?{...x,is_members_only:1}:x));
   assert.equal(after.candidate,before.candidate);assert.equal(after.graph,before.graph);assert.deepEqual(after.host,before.host);
   for(const [n,v] of [[3,1],[4,0],[5,0]])assert.equal(await column('is_members_only',n),v);
   assert.equal((await d1.prepare("SELECT is_members_only v FROM public__stream WHERE platform='twitch'").first('v')),0);
   reset();assert.deepEqual(await r.setMembersOnly(binding,A,LA1,[vid(1),vid(2),vid(3),vid(5),vid(7),vid(99)],NOW_MS),[]);assert.equal(calls,1);
   assert.deepEqual(await snapshot(),after);
   // A later poll reports isMembersOnly:false: the ingest update list leaves the column out.
   const command=await r.prepareChannelSnapshot({channelId:A,platform:'youtube',skipOrphanReconciliation:true,streams:[{platformVideoId:vid(1),title:'配信 1 changed',description:null,
    status:'live',scheduledStartAt:null,actualStartAt:new Date(NOW_MS-H),actualEndAt:null,concurrentViewers:10,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null}]},{issuedAt:new Date(NOW)});
   await r.applyChannelSnapshot(binding,command);
   assert.equal(await column('title',1),'配信 1 changed');assert.equal(await column('is_members_only',1),1);
  });

  await t.test('flagged: oldest created_at first; truncated above 500',async()=>{
   await setup();
   await bulk(501,{group:3,prefix:'flg',flagged:1,createdBase:ago(5*D)});
   await ended(1,2*D,{is_members_only:1,created_at:ago(9*D)});await ended(2,2*D,{is_members_only:1,channel_id:E});
   await ended(3,2*D,{is_members_only:1,platform:'twitch',platform_video_id:'twitch-vod-3'});await ended(4,2*D);
   reset();const many=await r.selectFlaggedMembers(binding,A);assert.equal(calls,1);
   assert.equal(many.truncated,true);assert.equal(many.rows.length,500);
   assert.deepEqual(many.rows[0],{rowId:row(1),platformVideoId:vid(1),createdAt:ago(9*D)});
   assert.equal(many.rows[1].platformVideoId,'flg00000500');assert.equal(many.rows[499].platformVideoId,'flg00000002');
   await d1.prepare("DELETE FROM public__stream WHERE platform_video_id IN ('flg00000000','flg00000001')").run();
   const all=await r.selectFlaggedMembers(binding,A);assert.equal(all.truncated,false);assert.equal(all.rows.length,500);
   assert.deepEqual(await r.selectFlaggedMembers(binding,E),{rows:[{rowId:row(2),platformVideoId:vid(2),createdAt:ago(2*D+3*H)}],truncated:false});
   assert.deepEqual(await r.selectFlaggedMembers(binding,F),{rows:[],truncated:false});
  });

  // Review round 1, finding 5 (kept as is, P2): channel_status_idx has no is_members_only key, so the flagged read
  // walks the channel's own rows (any platform, status or visibility) plus the flagged rows again for the sort. It
  // runs at most once per link a week, after a complete judged walk; this pins it inside the one channel.
  await t.test('flagged: rows_read stays inside the channel (its own rows plus the flagged rows), never the table',async()=>{
   await setup();
   await bulk(3000,{group:4,prefix:'aaa',createdBase:ago(20*D)});
   await bulk(2000,{group:5,prefix:'eee',channel:E,createdBase:ago(20*D)});
   await bulk(500,{group:6,prefix:'fff',channel:F,status:'scheduled',hidden:1,reason:'youtube_no_show',createdBase:ago(20*D)});
   await bulk(5,{group:7,prefix:'flg',flagged:1,createdBase:ago(5*D)});
   const channelRows=(await d1.prepare('SELECT count(*) n FROM public__stream WHERE channel_id=?').bind(A).first()).n;
   assert.equal(channelRows,3005);
   reset();const got=await r.selectFlaggedMembers(binding,A);assert.equal(calls,1);
   assert.deepEqual(got.rows.map(x=>x.platformVideoId),[4,3,2,1,0].map(i=>'flg'+String(i).padStart(8,'0')));assert.equal(got.truncated,false);
   const flaggedRead=rowsRead();
   assert.ok(flaggedRead<=channelRows+2*5+5,'flagged rows_read '+flaggedRead+' over a channel of '+channelRows+' rows');
   assert.ok(flaggedRead<channelRows+2000,'flagged rows_read '+flaggedRead+' reached another channel');
   const flaggedPlan=await plan(statements[0]);
   assert.ok(flaggedPlan.some(d=>d.includes('public__stream_channel_status_idx')),JSON.stringify(flaggedPlan));
   assert.ok(!flaggedPlan.some(d=>/^SCAN (s|public__stream)\b/.test(d)),JSON.stringify(flaggedPlan));
   t.diagnostic(JSON.stringify({case:'members-flagged-rows-read',channelRows,flagged:5,rowsRead:flaggedRead}));
  });

  await t.test('clear: flagged YouTube rows of that channel created before the cutoff, at most three ids',async()=>{
   await setup();
   await ended(1,2*D,{is_members_only:1,created_at:ago(3*D)});await ended(2,H,{is_members_only:1,created_at:ago(2*H)});
   await ended(3,2*D,{is_members_only:1,created_at:ago(3*D),channel_id:E});await ended(4,2*D,{created_at:ago(3*D)});
   await ended(5,2*D,{is_members_only:1,created_at:ago(3*D),platform:'twitch',platform_video_id:'twitch-vod-5'});
   await ended(6,2*D,{is_members_only:1,created_at:ago(3*D)});
   const updated=(await d1.prepare('SELECT id,updated_at FROM public__stream ORDER BY id').all()).results;
   reset();assert.deepEqual(await r.clearMembersOnly(binding,A,[row(1),row(2),row(3)],ago(D)),[row(1)]);assert.equal(calls,1);
   assert.deepEqual(await r.clearMembersOnly(binding,A,[row(4),row(5)],ago(D)),[]);
   assert.deepEqual(await r.clearMembersOnly(binding,A,[row(1)],ago(D)),[]);
   for(const [n,v] of [[1,0],[2,1],[3,1],[4,0],[5,1],[6,1]])assert.equal(await column('is_members_only',n),v,'row '+n);
   assert.deepEqual((await d1.prepare('SELECT id,updated_at FROM public__stream ORDER BY id').all()).results,updated);
   reset();await assert.rejects(r.clearMembersOnly(binding,A,[row(1),row(2),row(3),row(6)],ago(D)),/Invalid members-only/);assert.equal(calls,0);
   assert.equal(await column('is_members_only',6),1);
  });

  await t.test('daily job state: null without a row, then running, ok and failed',async()=>{
   await setup();
   assert.deepEqual(await r.readAvailabilityDailyJob(binding),{status:null,startedAt:null,finishedAt:null});
   await insert('worker_job_run',{job_name:'youtube-availability-daily',slot_at:'2026-11-04T19:30:00.000000Z',last_started_at:ago(H),last_status:'running'});
   await insert('worker_job_run',{job_name:'other-daily',slot_at:'2026-11-04T19:30:00.000000Z',last_started_at:ago(H),last_finished_at:ago(30*M),last_status:'ok'});
   assert.deepEqual(await r.readAvailabilityDailyJob(binding),{status:'running',startedAt:ago(H),finishedAt:null});
   for(const status of ['ok','failed']){
    await d1.prepare("UPDATE public__worker_job_run SET last_status=?,last_finished_at=? WHERE job_name='youtube-availability-daily'").bind(status,ago(10*M)).run();
    assert.deepEqual(await r.readAvailabilityDailyJob(binding),{status,startedAt:ago(H),finishedAt:ago(10*M)});
   }
  });

  // A walk's breaker trip is remembered in one public__worker_job_run state row (no DDL). Review round 2, finding 4:
  // the whole-row compare-and-swap dropped a marker after two refusals. A mark or a clear is now one statement that
  // changes only its link's entry in whatever the row holds. Failure modes: a read that walks the job table; a mark
  // or clear that loses another link's entry or touches another job's row; a clear of a marker saved again after the
  // clearing run read it (whichever host's clock stamped it); a row that grows without bound; unreadable text that
  // stops the lane.
  await t.test('trip markers: one job row read by its key; a mark or a clear changes only its link, in one statement',async()=>{
   await setup();
   assert.equal(r.YOUTUBE_AVAILABILITY_TRIP_STATE,'youtube-availability-trips');assert.equal(r.MEMBERS_TRIP_MARKERS_MAX,100);
   await insert('worker_job_run',{job_name:'youtube-availability-daily',slot_at:'2026-11-04T19:30:00.000000Z',last_started_at:ago(H),last_finished_at:ago(30*M),last_status:'ok'});
   for(let n=0;n<40;n++)await insert('worker_job_run',{job_name:'other-'+String(n).padStart(2,'0'),slot_at:ago(D),last_started_at:ago(D),last_status:'ok',last_error:'x'.repeat(500)});
   const stored=async()=>JSON.parse(await d1.prepare("SELECT last_error s FROM public__worker_job_run WHERE job_name='youtube-availability-trips'").first('s'));
   reset();assert.deepEqual(await r.readMembersTripState(binding),{state:null});assert.equal(calls,1);
   const readRows=rowsRead();assert.ok(readRows<=2,'trip read rows_read '+readRows);
   const readPlan=await plan(statements[0]);
   assert.ok(readPlan.some(d=>/^SEARCH .*public__worker_job_run/.test(d))&&!readPlan.some(d=>/^SCAN/.test(d)),JSON.stringify(readPlan));
   // The first mark creates the row.
   const m1={at:NOW_MS,until:NOW_MS+14*D,reason:'ratio'};
   reset();const s1=await r.markMembersTrip(binding,LA1,m1,NOW_MS);assert.equal(calls,1);
   assert.deepEqual(JSON.parse(s1),{v:1,links:{[LA1]:m1}});assert.deepEqual(await stored(),JSON.parse(s1));
   const markRows=rowsRead(),markWritten=metrics.reduce((n,m)=>n+m.rows_written,0);
   assert.ok(markRows<=4,'trip mark rows_read '+markRows);assert.ok(markWritten<=4,'trip mark rows_written '+markWritten);
   reset();assert.deepEqual(await r.readMembersTripState(binding),{state:s1});
   // Another process's mark of another link lands on whatever the row holds: neither entry is lost, and nothing retries.
   const m2={at:NOW_MS+M,until:NOW_MS+M+14*D,reason:'no_published_at'};
   reset();const s2=await r.markMembersTrip(binding,LE,m2,NOW_MS+M);assert.equal(calls,1);
   assert.deepEqual(JSON.parse(s2),{v:1,links:{[LA1]:m1,[LE]:m2}});
   // json_each's rows count as rows read: a mark reads about three rows per stored entry (pinned below at 146).
   const updateRows=rowsRead();assert.ok(updateRows<=8,'trip mark (update) rows_read '+updateRows);
   // A mark of a marked link replaces only its entry.
   const m1b={at:NOW_MS+2*D,until:NOW_MS+16*D,reason:'ratio'};
   assert.deepEqual(JSON.parse(await r.markMembersTrip(binding,LA1,m1b,NOW_MS+2*D)),{v:1,links:{[LA1]:m1b,[LE]:m2}});
   // A clear removes the entry only while it is the one the clearing run read (the same `at`): one saved again since
   // stays, whether its stamp is later or earlier (a host whose clock runs behind).
   reset();assert.equal(await r.clearMembersTrip(binding,LA1,m1.at),null,'saved again since it was read: kept');assert.equal(calls,1);
   assert.equal(await r.clearMembersTrip(binding,LA1,m1b.at+1),null,'a later stamp than stored: kept');
   assert.equal(await r.clearMembersTrip(binding,LA1,m1b.at-1),null,'an earlier stamp than stored: kept');
   assert.equal(await r.clearMembersTrip(binding,LF,m1b.at),null,'no entry: nothing to clear');
   assert.deepEqual((await stored()).links,{[LA1]:m1b,[LE]:m2});
   reset();const s3=await r.clearMembersTrip(binding,LA1,m1b.at);assert.equal(calls,1);
   const clearRows=rowsRead();assert.ok(clearRows<=4,'trip clear rows_read '+clearRows);
   assert.deepEqual(JSON.parse(s3),{v:1,links:{[LE]:m2}});assert.deepEqual(await stored(),JSON.parse(s3));
   // Only its own row: the daily job's row (the CLI and the backfill gate read it) and the other jobs are untouched.
   assert.deepEqual(await r.readAvailabilityDailyJob(binding),{status:'ok',startedAt:ago(H),finishedAt:ago(30*M)});
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__worker_job_run WHERE job_name LIKE 'other-%' AND last_error=?").bind('x'.repeat(500)).first()).n,40);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__worker_job_run').first()).n,42);
   // A receipt that is not exactly one state text is unknown, never a success.
   for(const corrupt of [res=>({...res,success:false}),res=>({...res,results:[{state:5}]}),res=>({...res,results:[...res.results,...res.results]})]){
    reset();hook.all=corrupt;await assert.rejects(r.markMembersTrip(binding,LF,m1,NOW_MS),{message:'Unknown members-only trip-mark acknowledgement; do not retry'});assert.equal(calls,1);
    // The corrupted receipt hides a clear that did commit: mark LE again so each case has an entry to clear.
    reset();await r.markMembersTrip(binding,LE,m2,NOW_MS+M);
    reset();hook.all=corrupt;await assert.rejects(r.clearMembersTrip(binding,LE,m2.at),{message:'Unknown members-only trip-clear acknowledgement; do not retry'});assert.equal(calls,1);
   }
   t.diagnostic(JSON.stringify({case:'members-trip-markers',readRowsRead:readRows,markRowsRead:markRows,markRowsWritten:markWritten,updateRowsRead:updateRows,clearRowsRead:clearRows}));
  });

  await t.test('trip markers: a mark drops expired and malformed entries and keeps at most 100, the latest to expire; unreadable text is replaced',async()=>{
   await setup();
   const seeded={};
   for(let n=0;n<30;n++)seeded[id(5000+n)]={at:NOW_MS-20*D,until:NOW_MS-D+n,reason:'ratio'};
   for(let n=0;n<110;n++)seeded[id(6000+n)]={at:NOW_MS-D,until:NOW_MS+D+n*M,reason:'total'};
   Object.assign(seeded,{[id(7001)]:'not a marker',[id(7002)]:{at:NOW_MS,until:'later',reason:'ratio'},[id(7003)]:{at:NOW_MS,until:NOW_MS+D,reason:'other'},[id(7004)]:[1,2],[id(7005)]:{until:NOW_MS+D,reason:'ratio'}});
   await insert('worker_job_run',{job_name:'youtube-availability-trips',slot_at:ago(D),last_started_at:ago(D),last_finished_at:ago(D),last_status:'ok',last_error:JSON.stringify({v:1,links:seeded})});
   const mine={at:NOW_MS,until:NOW_MS+14*D,reason:'ratio'};
   reset();const text=await r.markMembersTrip(binding,LA1,mine,NOW_MS);const boundRows=rowsRead();
   assert.ok(boundRows<=4*146+8,'a mark over 145 stored entries rows_read '+boundRows);
   const saved=JSON.parse(text).links;
   assert.equal(Object.keys(saved).length,100);assert.deepEqual(saved[LA1],mine);
   for(let n=0;n<30;n++)assert.equal(saved[id(5000+n)],undefined,'expired '+n);
   for(let n=0;n<11;n++)assert.equal(saved[id(6000+n)],undefined,'soonest to expire '+n);
   for(let n=11;n<110;n++)assert.deepEqual(saved[id(6000+n)],seeded[id(6000+n)],'kept '+n);
   for(let n=7001;n<=7005;n++)assert.equal(saved[id(n)],undefined,'malformed '+n);
   assert.ok(text.length<16384,'state length '+text.length);
   // Unreadable text, or a state of another shape, is replaced by the mark; a clear leaves it as it is.
   for(const bad of ['not json','{"v":2,"links":{}}','{"v":1,"links":[]}','[]','null','{"v":1}']){
    await d1.prepare("UPDATE public__worker_job_run SET last_error=? WHERE job_name='youtube-availability-trips'").bind(bad).run();
    assert.equal(await r.clearMembersTrip(binding,LA1,mine.at),null,bad);
    assert.equal(await d1.prepare("SELECT last_error s FROM public__worker_job_run WHERE job_name='youtube-availability-trips'").first('s'),bad,bad);
    assert.deepEqual(JSON.parse(await r.markMembersTrip(binding,LA1,mine,NOW_MS)),{v:1,links:{[LA1]:mine}},bad);
   }
   await d1.prepare("UPDATE public__worker_job_run SET last_error=NULL WHERE job_name='youtube-availability-trips'").run();
   assert.deepEqual(JSON.parse(await r.markMembersTrip(binding,LA1,mine,NOW_MS)),{v:1,links:{[LA1]:mine}},'NULL');
   // An entry outside ±(2^53 - 1) is no marker to the lane, so the mark drops it too; a clear cannot match it.
   const other={at:NOW_MS-D,until:NOW_MS+D,reason:'total'};
   await d1.prepare("UPDATE public__worker_job_run SET last_error=? WHERE job_name='youtube-availability-trips'")
    .bind(`{"v":1,"links":{"${LE}":{"at":1,"until":1e999,"reason":"ratio"},"${LF}":${JSON.stringify(other)}}}`).run();
   assert.equal(await r.clearMembersTrip(binding,LE,1),null,'out of range: nothing to clear');
   assert.deepEqual(JSON.parse(await r.markMembersTrip(binding,LA1,mine,NOW_MS)),{v:1,links:{[LF]:other,[LA1]:mine}},'1e999 dropped');
   t.diagnostic(JSON.stringify({case:'members-trip-markers-bound',markRowsRead:boundRows,chars:text.length}));
  });

  // Review round 2, finding 3: the lane reads the markers once per run, so a marker another process saves while a
  // page-1 look waits for YouTube was not seen. The set statement checks the stored marker itself.
  await t.test('set: refused for every id while the link has a live stored marker; nothing else holds it',async()=>{
   const live1={at:NOW_MS-D,until:NOW_MS+D,reason:'ratio'};
   const cases=[
    ['a live marker',JSON.stringify({v:1,links:{[LA1]:live1}}),true],
    ['a live marker among others',JSON.stringify({v:1,links:{[LE]:live1,[LA1]:live1,x:'junk'}}),true],
    ['an expired marker',JSON.stringify({v:1,links:{[LA1]:{at:NOW_MS-20*D,until:NOW_MS-1,reason:'ratio'}}}),false],
    ['a marker that expires now',JSON.stringify({v:1,links:{[LA1]:{at:NOW_MS-14*D,until:NOW_MS,reason:'ratio'}}}),false],
    ['another link’s marker',JSON.stringify({v:1,links:{[LE]:live1}}),false],
    ['a text until',JSON.stringify({v:1,links:{[LA1]:{at:NOW_MS-D,until:'later',reason:'ratio'}}}),false],
    ['an unknown reason',JSON.stringify({v:1,links:{[LA1]:{...live1,reason:'other'}}}),false],
    ['another version',JSON.stringify({v:2,links:{[LA1]:live1}}),false],
    ['a version of true',JSON.stringify({v:true,links:{[LA1]:live1}}),false],
    ['a version written 1.0',`{"v":1.0,"links":{"${LA1}":{"at":${NOW_MS-D},"until":${NOW_MS+D},"reason":"ratio"}}}`,true],
    ['an until beyond the safe-integer range',`{"v":1,"links":{"${LA1}":{"at":${NOW_MS-D},"until":1e999,"reason":"ratio"}}}`,false],
    ['unreadable text','not json',false],
    ['no text',null,false],
   ];
   for(const [label,text,held] of cases){
    await setup();await live(1,H);await scheduled(2,H);
    await insert('worker_job_run',{job_name:'youtube-availability-trips',slot_at:ago(D),last_started_at:ago(D),last_status:'ok',last_error:text});
    reset();const changed=await r.setMembersOnly(binding,A,LA1,[vid(1),vid(2)],NOW_MS);assert.equal(calls,1,label);
    assert.deepEqual([...changed].sort(),held?[]:[row(1),row(2)],label);
    assert.equal(await column('is_members_only',1),held?0:1,label);assert.equal(await column('is_members_only',2),held?0:1,label);
    const setRows=rowsRead();assert.ok(setRows<=16,label+': set rows_read '+setRows);
    if(label==='a live marker'||label==='no text')t.diagnostic(JSON.stringify({case:'members-set-guard',label,setRowsRead:setRows}));
   }
  });

  await t.test('lost, malformed and truncated write receipts throw once and are never retried',async()=>{
   const corruptions={
    'success-false':res=>{res[0].success=false;return res;},
    'missing-changes':res=>{res[1].results=[];return res;},
    'count-mismatch':res=>{res[1].results[0].affected_count+=1;return res;},
    'truncated-returning':res=>{res[0].results=res[0].results.slice(1);return res;},
    'short-batch':res=>res.slice(0,1),
    // set: a returned row for a video id that was not listed; clear: a row id that was not listed
    'foreign-row':res=>{res[0].results[0]={...res[0].results[0],id:id(999),platform_video_id:'zzzzzzzzzzz'};return res;},
   };
   for(const [kind,corrupt] of Object.entries(corruptions)){
    await setup();await live(1,H);await live(2,H);await ended(3,2*D,{is_members_only:1,created_at:ago(3*D)});await ended(4,2*D,{is_members_only:1,created_at:ago(3*D)});
    reset();hook.batch=corrupt;await assert.rejects(r.setMembersOnly(binding,A,LA1,[vid(1),vid(2)],NOW_MS),{message:'Unknown members-only set acknowledgement; do not retry'},kind);assert.equal(calls,1,kind);
    reset();hook.batch=corrupt;await assert.rejects(r.clearMembersOnly(binding,A,[row(3),row(4)],ago(D)),{message:'Unknown members-only clear acknowledgement; do not retry'},kind);assert.equal(calls,1,kind);
   }
   await setup();await live(1,H);reset();hook.batch=()=>{throw new Error('lost acknowledgement');};
   await assert.rejects(r.setMembersOnly(binding,A,LA1,[vid(1)],NOW_MS),/lost acknowledgement/);assert.equal(calls,1);
   assert.equal(await column('is_members_only',1),1,'the lost batch committed; the caller must not retry blindly');
  });

  await t.test('malformed read receipts throw',async()=>{
   await setup();await live(1,H);await ended(2,2*D,{is_members_only:1});
   await insert('worker_job_run',{job_name:'youtube-availability-daily',slot_at:'2026-11-04T19:30:00.000000Z',last_started_at:ago(H),last_status:'running'});
   const reads={
    'event-candidates':()=>r.selectMembersEventCandidates(binding,NOW_MS),links:()=>r.selectMembersLinks(binding),
    match:()=>r.matchMembersPage(binding,A,[vid(1),vid(2)]),span:()=>r.countMembersSpan(binding,A,ago(7*D)),
    flagged:()=>r.selectFlaggedMembers(binding,A),'daily-job':()=>r.readAvailabilityDailyJob(binding),
    'trip-state':()=>r.readMembersTripState(binding),
   };
   for(const [op,read] of Object.entries(reads)){
    for(const corrupt of [res=>({...res,success:false}),res=>({...res,results:null}),res=>({...res,results:[...res.results,{}]})]){
     reset();hook.all=corrupt;await assert.rejects(read(),{message:`Unknown members-only ${op} acknowledgement; do not retry`},op);assert.equal(calls,1,op);
    }
   }
   reset();hook.all=res=>({...res,results:[{rowId:row(1),platformVideoId:vid(5),isMembersOnly:0}]});
   await assert.rejects(r.matchMembersPage(binding,A,[vid(1)]),UNKNOWN,'a match for an id that was not asked for');
   reset();hook.all=res=>({...res,results:res.results.map(x=>({...x,phase:'upcoming'}))});
   await assert.rejects(r.selectMembersEventCandidates(binding,NOW_MS),UNKNOWN);
   reset();hook.all=res=>({...res,results:[{n:-1}]});await assert.rejects(r.countMembersSpan(binding,A,ago(D)),UNKNOWN);
   reset();hook.all=res=>({...res,results:[{status:'paused',startedAt:ago(H),finishedAt:null}]});await assert.rejects(r.readAvailabilityDailyJob(binding),UNKNOWN);
  });

  await t.test('bad input is rejected before any statement',async()=>{
   await setup();
   const ids50=Array.from({length:50},(_,i)=>vid(i)),ids51=[...ids50,vid(50)];
   const cases=[
    ()=>r.selectMembersEventCandidates(binding,NaN),()=>r.selectMembersEventCandidates(binding,Infinity),()=>r.selectMembersEventCandidates(binding,'1'),
    ()=>r.matchMembersPage(binding,'not-a-uuid',[vid(1)]),()=>r.matchMembersPage(binding,A.replace('-8000-','-A000-'),[vid(1)]),
    ()=>r.matchMembersPage(binding,A,['short']),()=>r.matchMembersPage(binding,A,['has space!!']),()=>r.matchMembersPage(binding,A,[vid(1),vid(1)]),
    ()=>r.matchMembersPage(binding,A,ids51),()=>r.matchMembersPage(binding,A,'abcdefghijk'),()=>r.matchMembersPage(binding,A,[12345678901]),
    ()=>r.setMembersOnly(binding,A,LA1,ids51,NOW_MS),()=>r.setMembersOnly(binding,A,LA1,[vid(1),vid(1)],NOW_MS),()=>r.setMembersOnly(binding,B+'x',LA1,[vid(1)],NOW_MS),()=>r.setMembersOnly(binding,A,LA1,['v000000000\n'],NOW_MS),
    ()=>r.setMembersOnly(binding,A,'not-a-uuid',[vid(1)],NOW_MS),()=>r.setMembersOnly(binding,A,LA1,[vid(1)],NaN),()=>r.setMembersOnly(binding,A,LA1,[vid(1)],'1'),
    ()=>r.countMembersSpan(binding,A,'2026-11-05T12:00:00.000Z'),()=>r.countMembersSpan(binding,A,null),()=>r.countMembersSpan(binding,'x',ago(D)),
    ()=>r.selectFlaggedMembers(binding,'x'),
    ()=>r.clearMembersOnly(binding,A,[row(1),row(2),row(3),row(4)],ago(D)),()=>r.clearMembersOnly(binding,A,['bad'],ago(D)),
    ()=>r.clearMembersOnly(binding,A,[row(1),row(1)],ago(D)),()=>r.clearMembersOnly(binding,A,[row(1)],'2026-11-05'),()=>r.clearMembersOnly(binding,'x',[row(1)],ago(D)),
    ()=>r.markMembersTrip(binding,'x',{at:NOW_MS,until:NOW_MS+D,reason:'ratio'},NOW_MS),()=>r.markMembersTrip(binding,LA1,null,NOW_MS),
    ()=>r.markMembersTrip(binding,LA1,{at:NaN,until:NOW_MS+D,reason:'ratio'},NOW_MS),()=>r.markMembersTrip(binding,LA1,{at:NOW_MS+0.5,until:NOW_MS+D,reason:'ratio'},NOW_MS),
    ()=>r.markMembersTrip(binding,LA1,{at:NOW_MS,until:NOW_MS,reason:'ratio'},NOW_MS),()=>r.markMembersTrip(binding,LA1,{at:NOW_MS,until:NOW_MS+D,reason:'other'},NOW_MS),
    ()=>r.markMembersTrip(binding,LA1,{at:NOW_MS,until:NOW_MS+D,reason:'ratio'},NaN),
    ()=>r.clearMembersTrip(binding,'x',NOW_MS),()=>r.clearMembersTrip(binding,LA1,NaN),()=>r.clearMembersTrip(binding,LA1,'1'),
   ];
   for(const [i,call] of cases.entries()){reset();await assert.rejects(call(),/Invalid members-only/,'case '+i);assert.equal(calls,0,'case '+i);}
   reset();assert.equal((await r.matchMembersPage(binding,A,ids50)).length,0);assert.equal(calls,1,'fifty ids is the page size');
  });
 }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
