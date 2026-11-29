// Staging soak (plan section 6C): the YouTube mirror is built once from stored
// D1 rows, read-only and bounded. Polling every link through the real adapter,
// the real router and the native D1 apply must end, unhide or change no stored
// stream and write only the tables the README lists for the restore decision,
// while admissions stay real and counted. Rows hidden as upstream_gone are left
// out of the mirror, as YouTube leaves out a deleted or private video. The
// mirror answers only stored provider times, and an ended row with no stored end
// (which the adapter could not read back as ended) is left out, so no hidden row
// is unhidden and no row takes a made-up start or end. The
// stale-scheduled repair must hide nothing (every stored live or scheduled
// stream is answered by id), and a clip sweep must store only what the RSS
// feed says: an id the mirror does not hold comes back absent, never invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
// Provider times have whole-second precision; stored rows keep the microsecond text form.
const stamp=ms=>new Date(Math.floor(ms/1000)*1000).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const uc=n=>'UC'+String(n).padStart(22,'0');
const H=3_600_000;
// What a mirrored poll writes (README, "What the soak writes on staging D1"): poll
// receipts, poll stamps and leases, viewer samples, the daily channel media stamp,
// the admission ledger, and once per stream row whose evidence lags, that fill.
const POLL_WRITES=['app_ingest_operation','public__channel','public__channel_platform_link','public__stream','public__stream_viewer_snapshot','public__youtube_admission_day'];

test('d1-soak mirror from stored rows: the real poll apply ends and unhides nothing and writes only the listed tables',async t=>{
  const f=globalThis.__soakMirror={pg:0,logs:[],fetch:null,pushes:0};
  const dir=mkdtempSync(tmpdir()+'/d1-soak-mirror-');
  let mf;
  try{
    const code=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:[
        "export {createD1SoakMirrorSource} from './apps/worker/src/lib/soak/d1-mirror-source.ts';",
        "export {createProviderRouter} from './apps/worker/src/lib/soak/provider-router.ts';",
        "export {createD1PollRuntime} from './apps/worker/src/lib/d1-poll-runtime.ts';",
        "export {installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';",
        "export {pollOneChannel} from './apps/worker/src/cli/poll.ts';",
        "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';",
        "export {youtubeQuotaDay,fetchYouTubeStatusDetailed,YouTubeDispatchAuthorization,admissionStartedAt} from '@tsukimi/platform';",
        "export {reconcileStaleScheduled} from './apps/worker/src/lib/reconcile-stale-scheduled.ts';",
        "export {runSweepClips} from './apps/worker/src/cli/sweep-clips.ts';",
        "export {createD1ClipJobsStore} from './apps/worker/src/lib/clip/d1-jobs.ts';",
      ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
      define:{'process.env.YOUTUBE_API_KEYS':'"d1-soak-mirror-key"','process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"','process.env.STREAM_CLASSIFY_ENABLED':'"false"',
        'process.env.POLL_BATCH_SIZE':'"20"','process.env.POLL_TICK_MS':'"5000"','process.env.POLL_LEASES_ENABLED':'"0"'},
      banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const fetch=(...a)=>globalThis.__soakMirror.fetch(...a);"},
      plugins:[{name:'offline-soak',setup(b){
        b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'offline'}:undefined);
        b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'offline'}:undefined);
        b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')?{path:'revalidate',namespace:'offline'}:undefined);
        b.onResolve({filter:/clip-language-model$/},()=>({path:'model',namespace:'offline'}));
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='db'
          ?"export function db(){globalThis.__soakMirror.pg++;throw Error('PostgreSQL fallback forbidden');}export async function closeDb(){}"
          :a.path==='model'?"export async function predictClipLanguage(){return [];}"
          :a.path==='revalidate'?"export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(){globalThis.__soakMirror.pushes++;}"
          :"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__soakMirror.logs.push({k,a})]));export const sleep=async()=>{};"}));
      }}]
    });
    writeFileSync(dir+'/soak.mjs',code.outputFiles[0].text);
    const r=await import(pathToFileURL(dir+'/soak.mjs').href);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'soak-mirror',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'soak-mirror-local'}}]}),telemetry:{enabled:false}});
    const d1=await mf.getD1Database('DB');
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
    const insert=async(table,values)=>{
      const keys=Object.keys(values),source=catalog.tables.find(x=>x.schema==='public'&&x.name===table);
      const args=Object.entries(values).map(([key,value])=>{const type=source.columns.find(c=>c.name===key).type;return typeof value==='boolean'?Number(value):value!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(value):value;});
      await d1.prepare('INSERT INTO public__'+table+'('+keys.join(',')+')VALUES('+keys.map(()=>'?')+')').bind(...args).run();
    };
    let calls=0;const sql=[];
    const binding={prepare:q=>{const wrap=s=>({__raw:s,bind:(...v)=>wrap(s.bind(...v)),all:async()=>{calls++;sql.push(q);return s.all();},run:async()=>{calls++;sql.push(q);return s.run();},raw:async(...a)=>{calls++;sql.push(q);return s.raw(...a);},first:async(...a)=>{calls++;sql.push(q);return s.first(...a);}});return wrap(d1.prepare(q));},
      batch:async ss=>{calls++;sql.push(ss.length+' statements');return d1.batch(ss.map(s=>s.__raw));}};
    const now=Date.now(),day=r.youtubeQuotaDay();
    await insert('youtube_status_control',{id:true,mode:'fast',generation:1,strict_since:day});
    await insert('youtube_admission_day',{usage_date:day,ordinary:0,status:0,search:0});
    for(let n=1;n<=12;n++){
      await insert('channel',{id:id(n),slug:'soak-'+n,display_name:'Talent '+n,description:n===1?'チャンネル説明':null,primary_platform:'youtube',
        avatar_url:n===1?'https://yt3.ggpht.com/avatar-1=s800':null,banner_url:n===1?'https://yt3.ggpht.com/banner-1':null,review_status:'approved',is_active:true});
      await insert('channel_platform_link',{id:id(100+n),channel_id:id(n),platform:'youtube',platform_channel_id:uc(n),poll_interval_seconds:300,last_polled_at:null});
      await insert('stream',{id:id(1000+n),channel_id:id(n),platform:'youtube',platform_video_id:'end'+String(n).padStart(8,'0'),title:'ended '+n,status:'ended',youtube_evidence:2,
        actual_start_at:stamp(now-30*H-n*H),actual_end_at:stamp(now-29*H-n*H),created_at:stamp(now-31*H)});
    }
    // Channel 1: one live, one scheduled and twelve more ended broadcasts; the mirror keeps ten.
    // The older twelve predate strict accounting, so their youtube_evidence is still 0.
    await insert('stream',{id:id(2001),channel_id:id(1),platform:'youtube',platform_video_id:'live0000001',title:'配信中',description:'live description',status:'live',youtube_evidence:1,
      scheduled_start_at:stamp(now-2*H),actual_start_at:stamp(now-H),concurrent_viewers:321,thumbnail_url:'https://i.ytimg.com/vi/live0000001/hqdefault_live.jpg',created_at:stamp(now-3*H)});
    await insert('stream',{id:id(2002),channel_id:id(1),platform:'youtube',platform_video_id:'sched000001',title:'予定',status:'scheduled',scheduled_start_at:stamp(now+24*H),created_at:stamp(now-H)});
    for(let n=1;n<=12;n++)await insert('stream',{id:id(3000+n),channel_id:id(1),platform:'youtube',platform_video_id:'old'+String(n).padStart(8,'0'),title:'old '+n,description:'d'+n,
      status:'ended',scheduled_start_at:stamp(now-100*H-n*H),actual_start_at:stamp(now-100*H-n*H),actual_end_at:stamp(now-99*H-n*H),created_at:stamp(now-200*H)});
    // Channel 2: rows YouTube no longer returns, hidden upstream_gone and newer than its
    // ended broadcast: a status-frame withdrawal (0107) and a manually ended ghost live.
    await insert('stream',{id:id(2101),channel_id:id(2),platform:'youtube',platform_video_id:'gone0000001',title:'withdrawn',status:'ended',youtube_evidence:2,
      scheduled_start_at:stamp(now-30*H),actual_start_at:stamp(now-29*H),actual_end_at:stamp(now-20*H),is_hidden:true,hidden_reason:'upstream_gone',created_at:stamp(now-31*H),updated_at:stamp(now-20*H)});
    await insert('stream',{id:id(2102),channel_id:id(2),platform:'youtube',platform_video_id:'gone0000002',title:'ghost live',status:'live',youtube_evidence:1,
      scheduled_start_at:stamp(now-10*H),actual_start_at:stamp(now-9*H),is_hidden:true,hidden_reason:'upstream_gone',created_at:stamp(now-11*H),updated_at:stamp(now-5*H)});
    // Channel 3: stored ended rows missing a provider time. Two have an end and no start (a
    // pre-strict automatic no-show with evidence 0, and a moderator hide): answered with the
    // stored end alone, the adapter reads them as ended with no start. Two have no end (a
    // visible row with a start and evidence 1, and a hidden no-show with neither time): the
    // adapter cannot read those as ended, so the export leaves them out.
    await insert('stream',{id:id(2201),channel_id:id(3),platform:'youtube',platform_video_id:'noshowend01',title:'no-show, ended without a start',status:'ended',youtube_evidence:0,
      scheduled_start_at:stamp(now-41*H),actual_end_at:stamp(now-40*H),is_hidden:true,hidden_reason:'youtube_no_show',created_at:stamp(now-42*H),updated_at:stamp(now-20*H)});
    await insert('stream',{id:id(2202),channel_id:id(3),platform:'youtube',platform_video_id:'modhide0001',title:'moderator hide',status:'ended',youtube_evidence:0,
      scheduled_start_at:stamp(now-51*H),actual_end_at:stamp(now-50*H),is_hidden:true,hidden_reason:null,created_at:stamp(now-52*H),updated_at:stamp(now-20*H)});
    await insert('stream',{id:id(2203),channel_id:id(3),platform:'youtube',platform_video_id:'noend000001',title:'ended, no end',status:'ended',youtube_evidence:1,
      scheduled_start_at:stamp(now-46*H),actual_start_at:stamp(now-45*H),created_at:stamp(now-47*H),updated_at:stamp(now-20*H)});
    await insert('stream',{id:id(2204),channel_id:id(3),platform:'youtube',platform_video_id:'notimes0001',title:'no-show, ended, no times',status:'ended',youtube_evidence:0,
      scheduled_start_at:stamp(now-61*H),is_hidden:true,hidden_reason:'youtube_no_show',created_at:stamp(now-62*H),updated_at:stamp(now-20*H)});
    const MISSING_TIMES=['modhide0001','noend000001','noshowend01','notimes0001'];
    // Every table's rows, read directly rather than through the counting binding.
    const dump=async()=>{const out={};
      for(const {name} of (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).results){
        if(name.startsWith('sqlite_')||name.startsWith('_cf_'))continue;
        out[name]=(await d1.prepare('SELECT * FROM "'+name+'"').all()).results.map(row=>JSON.stringify(row)).sort();
      }
      return out;};
    const changedTables=(a,b)=>Object.keys(b).filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k])).sort();
    const before=await dump();

    await t.test('the source is one bounded link read, link pages of streams ten per link in priority order, and pages of every live or scheduled stream',async()=>{
      calls=0;sql.length=0;
      const source=await r.createD1SoakMirrorSource(binding).read();
      assert.equal(calls,4,sql.join('\n---\n'));
      assert.equal(source.channels.length,12);
      assert.deepEqual(source.channels[0],{platformChannelId:uc(1),title:'Talent 1',description:'チャンネル説明',avatarUrl:'https://yt3.ggpht.com/avatar-1=s800',bannerUrl:'https://yt3.ggpht.com/banner-1'});
      const first=source.streams.filter(s=>s.platformChannelId===uc(1));
      assert.deepEqual(first.map(s=>s.platformVideoId),['live0000001','sched000001','end00000001','old00000001','old00000002','old00000003','old00000004','old00000005','old00000006','old00000007']);
      assert.equal(source.streams.length,10+11+2);
      assert.deepEqual(first[0],{platformChannelId:uc(1),platformVideoId:'live0000001',title:'配信中',description:'live description',status:'live',
        scheduledStartAt:stamp(now-2*H),actualStartAt:stamp(now-H),actualEndAt:null,concurrentViewers:321,thumbnailUrl:'https://i.ytimg.com/vi/live0000001/hqdefault_live.jpg'});
      assert.deepEqual(source.unended.map(s=>[s.platformVideoId,s.platformChannelId,s.status]),[['live0000001',uc(1),'live'],['sched000001',uc(1),'scheduled']]);
      assert.deepEqual(source.unended[0],first[0]);
      // Hidden upstream_gone rows are left out, as YouTube leaves them out.
      assert.deepEqual(source.streams.filter(s=>s.platformChannelId===uc(2)).map(s=>s.platformVideoId),['end00000002']);
      assert.ok([...source.streams,...source.unended].every(s=>!s.platformVideoId.startsWith('gone')));
      // An ended row with an end is kept with its stored times; an ended row with no end is left out.
      assert.deepEqual(source.streams.filter(s=>s.platformChannelId===uc(3)).map(s=>[s.platformVideoId,s.actualStartAt,s.actualEndAt]),
        [['end00000003',stamp(now-33*H),stamp(now-32*H)],['noshowend01',null,stamp(now-40*H)],['modhide0001',null,stamp(now-50*H)]]);
      assert.ok([...source.streams,...source.unended].every(s=>s.platformVideoId!=='noend000001'&&s.platformVideoId!=='notimes0001'));
      assert.ok(sql.every(q=>/^\s*(SELECT|WITH)/i.test(q)),'read-only');
    });

    await t.test('every link polled through the router and the native apply: nothing ended or unhidden, only the listed writes, admissions real, nothing refused',async()=>{
      const source=await r.createD1SoakMirrorSource(binding).read();
      const router=r.createProviderRouter({network:async()=>{throw Error('network forbidden in the fixture');}});
      router.setMirror(source);f.fetch=router.fetch;
      const runtime=r.createD1PollRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
      r.installWorkerYouTubeQuotaRuntime(runtime.quota);
      const rows=await runtime.poll.select({batch:20,youtubeLimit:20});
      assert.equal(rows.length,12);
      const outcomes=[],started=stamp(Date.now());
      for(const row of rows)outcomes.push((await r.pollOneChannel(row,new AbortController().signal,runtime.poll)).outcome);
      assert.deepEqual(outcomes,Array(12).fill('success'),JSON.stringify(f.logs.filter(l=>l.k==='error').map(l=>l.a.map(x=>x instanceof Error?x.message:x))));
      const after=await dump(),byId=list=>Object.fromEntries(list.map(row=>JSON.parse(row)).map(row=>[row.id,row]));
      const was=byId(before.public__stream),is=byId(after.public__stream),gone=rows=>Object.values(rows).filter(row=>row.platform_video_id.startsWith('gone'));
      // Ended rows missing a provider time get none made up: no unhide, no evidence, no start or end, no status change.
      const lifecycle=rows=>Object.values(rows).filter(row=>MISSING_TIMES.includes(row.platform_video_id)).sort((a,b)=>a.platform_video_id.localeCompare(b.platform_video_id))
        .map(({platform_video_id,status,is_hidden,hidden_reason,youtube_evidence,actual_start_at,actual_end_at,has_archive})=>
          ({platform_video_id,status,is_hidden,hidden_reason,youtube_evidence,actual_start_at,actual_end_at,has_archive}));
      assert.equal(lifecycle(was).length,4);
      assert.deepEqual(lifecycle(is),lifecycle(was));
      // Hidden upstream_gone rows are not answered, so the strict apply cannot unhide them.
      assert.deepEqual(gone(is),gone(was));
      // The restore scope the README lists for mirrored polls, table by table.
      assert.deepEqual(changedTables(before,after),POLL_WRITES);
      // A stream row is written only where its stored evidence lags its stored start and end
      // (rows from before strict accounting), once: that evidence, the title observation and updated_at.
      const implied=row=>row.actual_start_at===null?0:row.actual_end_at===null?1:2,paged=new Set(source.streams.map(s=>s.platformVideoId));
      const filled=Object.values(was).flatMap(row=>{const moved=Object.keys(row).filter(c=>row[c]!==is[row.id][c]);return moved.length?[[row.platform_video_id,moved.sort()]]:[];});
      assert.deepEqual(filled.map(([video])=>video).sort(),Object.values(was).filter(row=>paged.has(row.platform_video_id)&&row.youtube_evidence<implied(row)).map(row=>row.platform_video_id).sort());
      assert.deepEqual(filled.map(([video])=>video).sort(),['old00000001','old00000002','old00000003','old00000004','old00000005','old00000006','old00000007']);
      assert.ok(filled.every(([,moved])=>moved.join()==='title_observed_at,title_observed_hash,updated_at,youtube_evidence'),JSON.stringify(filled));
      assert.ok(filled.every(([video])=>{const row=Object.values(is).find(x=>x.platform_video_id===video);return row.youtube_evidence===implied(row);}));
      // Channel 1 has an avatar and a banner, so the day's first metadata poll stamps it; nothing else moves.
      const channel=async()=>(await d1.prepare('SELECT * FROM public__channel ORDER BY id').all()).results;
      const stamped=(await channel()).map(c=>{const {media_refreshed_at,updated_at,...rest}=c;return {rest,media_refreshed_at,updated_at};});
      const old=before.public__channel.map(row=>JSON.parse(row)).sort((a,b)=>a.id.localeCompare(b.id)).map(c=>{const {media_refreshed_at,updated_at,...rest}=c;return {rest,media_refreshed_at,updated_at};});
      assert.deepEqual(stamped.map(c=>c.rest),old.map(c=>c.rest));
      assert.deepEqual(stamped.slice(1),old.slice(1));
      assert.ok(stamped[0].media_refreshed_at>=started&&stamped[0].updated_at===stamped[0].media_refreshed_at&&old[0].media_refreshed_at===null,JSON.stringify([old[0],stamped[0]]));
      // One viewer sample per poll of a stored live stream with a viewer count.
      assert.deepEqual((await d1.prepare('SELECT stream_id,viewers FROM public__stream_viewer_snapshot').all()).results,[{stream_id:id(2001),viewers:321}]);
      assert.deepEqual(router.counts(),{d1:0,rss:0,mirror:{'channels.list':12,'playlistItems.list':12,'videos.list':12},refused:{}});
      assert.equal(await d1.prepare('SELECT ordinary FROM public__youtube_admission_day WHERE usage_date=?').bind(day).first('ordinary'),36);
      assert.equal(await d1.prepare('SELECT count(*) AS n FROM public__channel_platform_link WHERE last_successful_poll_at IS NOT NULL').first('n'),12);
      // A second pass over the same mirror writes no stream or channel row; only receipts, stamps, the ledger and a viewer sample.
      await d1.prepare('UPDATE public__channel_platform_link SET last_polled_at=NULL').run();
      const again=await runtime.poll.select({batch:20,youtubeLimit:20});
      assert.equal(again.length,12);
      for(const row of again)assert.equal((await r.pollOneChannel(row,new AbortController().signal,runtime.poll)).outcome,'success');
      const second=await dump();
      assert.deepEqual(changedTables(after,second),POLL_WRITES.filter(table=>table!=='public__stream'&&table!=='public__channel'));
      assert.equal(second.public__stream_viewer_snapshot.length,2);
      assert.deepEqual(router.counts().refused,{});
      await runtime.quota.drain();assert.equal(f.pg,0);
    });

    await t.test('status frames and the stale-scheduled repair through the router judge nothing gone: past the per-link cap, hidden no-shows, unlinked channels',async()=>{
      // Channel 13: twelve overdue scheduled rows and a hidden no-show, more than the ten uploads the mirror keeps per link.
      await insert('channel',{id:id(13),slug:'soak-13',display_name:'Talent 13',primary_platform:'youtube',review_status:'approved',is_active:true});
      await insert('channel_platform_link',{id:id(113),channel_id:id(13),platform:'youtube',platform_channel_id:uc(13),poll_interval_seconds:300,last_polled_at:null});
      for(let n=1;n<=12;n++)await insert('stream',{id:id(4000+n),channel_id:id(13),platform:'youtube',platform_video_id:'over'+String(n).padStart(7,'0'),title:'overdue '+n,
        description:'o'+n,status:'scheduled',scheduled_start_at:stamp(now-4*H-n*H),created_at:stamp(now-60*H),updated_at:stamp(now-7*H)});
      await insert('stream',{id:id(4100),channel_id:id(13),platform:'youtube',platform_video_id:'noshow00001',title:'no-show',status:'scheduled',
        scheduled_start_at:stamp(now-5*24*H),is_hidden:true,hidden_reason:'youtube_no_show',created_at:stamp(now-6*24*H),updated_at:stamp(now-25*H)});
      // Channel 14 has no YouTube link, but a scheduled YouTube row the repair selects.
      await insert('channel',{id:id(14),slug:'soak-14',display_name:'Talent 14',primary_platform:'twitch',review_status:'approved',is_active:true});
      await insert('stream',{id:id(4200),channel_id:id(14),platform:'youtube',platform_video_id:'nolink00001',title:'no link',status:'scheduled',
        scheduled_start_at:stamp(now-6*H),created_at:stamp(now-30*H),updated_at:stamp(now-7*H)});
      const rows=async()=>(await d1.prepare(`SELECT id,status,is_hidden,hidden_reason,scheduled_start_at,actual_start_at,actual_end_at,title,description,concurrent_viewers,thumbnail_url
        FROM public__stream WHERE channel_id IN (?,?) ORDER BY id`).bind(id(13),id(14)).all()).results;
      const before=await rows();
      const source=await r.createD1SoakMirrorSource(binding).read();
      assert.equal(source.streams.filter(s=>s.platformChannelId===uc(13)).length,10);
      const router=r.createProviderRouter({network:async()=>{throw Error('network forbidden in the fixture');}});
      router.setMirror(source);f.fetch=router.fetch;
      // Strict mode: a status frame asks for every visible live or scheduled stream of a linked
      // channel (the admission trigger's probe) and must observe each one, none missing or invalid.
      const candidates=(await d1.prepare(`SELECT st.platform_video_id AS video,l.platform_channel_id AS owner,CASE WHEN st.status='live' THEN 1 ELSE 0 END AS state
        FROM public__stream st JOIN public__channel c ON c.id=st.channel_id JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
        WHERE st.platform='youtube' AND st.status IN ('scheduled','live') AND st.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'
        ORDER BY st.platform_video_id`).all()).results.map(c=>[c.video,c.owner,c.state]);
      assert.equal(candidates.length,14);
      const day=r.youtubeQuotaDay();
      const permit=new r.YouTubeDispatchAuthorization({legacy:false,bucket:'ordinary',keySuffix:'d1-soak-mirror-key'.slice(-6),attempts:1,
        serverNowMs:Date.now(),expiresAtMs:Date.now()+5000,day,chargedDays:[day]},r.admissionStartedAt());
      const frame=await r.fetchYouTubeStatusDetailed(candidates,'d1-soak-mirror-key',permit,new AbortController().signal,router.fetch);
      assert.deepEqual({missing:frame.missing,invalid:frame.invalid,withdrawn:frame.withdrawn},{missing:[],invalid:[],withdrawn:[]});
      assert.deepEqual(frame.observations.map(o=>[o.video,o.channel]),candidates.map(c=>[c[0],c[1]]));
      // Legacy mode: the repair hides the ids videos.list no longer returns.
      await d1.prepare("UPDATE public__youtube_status_control SET mode='legacy' WHERE id=1").run();
      try{
        const runtime=r.createD1PollRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
        r.installWorkerYouTubeQuotaRuntime(runtime.quota);
        const out=await r.reconcileStaleScheduled({store:runtime.repair,signal:new AbortController().signal});
        assert.equal(out.checked,14,JSON.stringify(out));
        assert.equal(out.hidden,0,JSON.stringify(out));
        assert.deepEqual(await rows(),before);
        assert.deepEqual(router.counts(),{d1:0,rss:0,mirror:{'videos.list':2},refused:{}});
        await runtime.quota.drain();assert.equal(f.pg,0);
      }finally{await d1.prepare("UPDATE public__youtube_status_control SET mode='fast' WHERE id=1").run();}
    });

    await t.test('a clip sweep through the router stores RSS metadata only, keeps stale evidence, and the channel then settles',async()=>{
      const clipper=uc(900),desc=source=>'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v='+source;
      await insert('clip_channel',{id:id(900),platform_channel_id:clipper,display_name:'clipper',review_status:'approved'});
      // Stored with an older classifier version, so the sweep asks videos.list for it again.
      await insert('clip_video',{id:id(901),clip_channel_id:id(900),platform_video_id:'clipold0001',title:'stored title',description:desc('end00000002'),
        duration_seconds:777,is_short:false,license_number:'12712',metadata_language:'ja',audio_language:'ja',detected_language:'ja',detected_language_source:'metadata',
        language_confidence:0.9,language_classifier_version:'clip-language-v3',source_platform_video_id:'end00000002',attribution_method:'description-link',status:'visible'});
      const entry=(video,title,source)=>`<entry><id>yt:video:${video}</id><yt:videoId>${video}</yt:videoId><yt:channelId>${clipper}</yt:channelId><title>${title}</title>`
        +`<link rel="alternate" href="https://www.youtube.com/watch?v=${video}"/><published>${new Date(now-H).toISOString()}</published><media:group><media:title>${title}</media:title>`
        +`<media:thumbnail url="https://i1.ytimg.com/vi/${video}/hqdefault.jpg" width="480" height="360"/><media:description>${desc(source)}</media:description></media:group></entry>`;
      const feed='<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">'
        +entry('clipnew0001','切り抜き 新作','end00000001')+entry('clipold0001','stored title','end00000002')+entry('clipoth0001','other group clip','nosrc000001')+'</feed>';
      const network=async input=>{const u=new URL(input instanceof Request?input.url:String(input));
        if(u.hostname==='www.youtube.com'&&u.searchParams.get('channel_id')===clipper)return new Response(feed,{headers:{'content-type':'application/atom+xml'}});
        throw Error('network forbidden in the fixture');};
      const source=await r.createD1SoakMirrorSource(binding).read();
      const router=r.createProviderRouter({network});router.setMirror(source);f.fetch=router.fetch;
      const runtime=r.createD1PollRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
      r.installWorkerYouTubeQuotaRuntime(runtime.quota);
      const store=r.createD1ClipJobsStore(binding,{quotaSnapshot:runtime.quota.snapshot});
      const clips=async()=>(await d1.prepare(`SELECT platform_video_id,title,description,duration_seconds,is_short,metadata_language,audio_language,detected_language,
        detected_language_source,language_confidence,language_classifier_version,source_stream_id FROM public__clip_video ORDER BY platform_video_id`).all()).results;
      const [old]=await clips();
      const sweep=()=>r.runSweepClips({signal:new AbortController().signal,store});
      await sweep();
      const after=await clips();
      assert.deepEqual(after.map(c=>c.platform_video_id),['clipnew0001','clipold0001'],JSON.stringify(f.logs.filter(l=>l.k!=='debug').map(l=>l.a.map(x=>x instanceof Error?x.message:x))));
      // The new upload carries the feed's title and description, no duration, and no
      // classifier version: the quota-skip shape, which a real enrichment redoes later.
      assert.deepEqual({title:after[0].title,description:after[0].description,duration:after[0].duration_seconds,version:after[0].language_classifier_version,source:after[0].source_stream_id},
        {title:'切り抜き 新作',description:desc('end00000001'),duration:null,version:null,source:id(1001)});
      // A stored row with older evidence is not overwritten.
      assert.deepEqual(after[1],old);
      assert.ok(after.every(c=>!/d1-soak|synthetic/.test(c.title)&&c.duration_seconds!==60));
      const first=router.counts();
      assert.equal(first.rss,1);assert.deepEqual(first.refused,{});assert.ok(first.mirror['videos.list']>=1);
      // The next pass gets no item again and writes nothing, so it settles; the one after is skipped without a lookup.
      await sweep();
      assert.deepEqual(await clips(),after);
      const second=router.counts().mirror['videos.list'];
      assert.ok(second>first.mirror['videos.list']);
      await sweep();
      assert.deepEqual(router.counts(),{...first,rss:3,mirror:{...first.mirror,'videos.list':second}});
      await runtime.quota.drain();assert.equal(f.pg,0);
    });
  }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__soakMirror;}
});
