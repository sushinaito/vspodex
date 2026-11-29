// The real worker CLI, spawned as a process, for the operator commands ported
// from PostgreSQL. Each ported command must run end to end through the signed
// remote D1 protocol with no PostgreSQL access; each command that is not yet
// ported must still refuse before any I/O. Per-command behaviour and parity
// live in worker-commands-<command>.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract} from './transfer.mjs';
import {d1BridgeSocket} from './worker-cli-d1-bridge.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const secret='a'.repeat(64),origin='https://d1.fixture',hash=createContract(catalog).hash;
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const at=(day,time='10:00:00.000000')=>'2026-09-'+String(day).padStart(2,'0')+'T'+time+'Z';

const PORTED=['cleanup-phantom-collabs','discover-clip-channels','seed-vspo','detect-events','seed-music','backfill-archives','backfill-external-streams','backfill-clips'];
// Every operator command now has a native path; the fail-closed refusal stays for future commands.
const NOT_PORTED=[];
const uc=n=>'UC'+String(n).padStart(22,'0'),uu=n=>'UU'+String(n).padStart(22,'0');

test('ported operator commands run natively through the real CLI; the rest still refuse',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-worker-commands-'),children=[];let mf,bridge,calls=0,reads=0,writes=0,bytes=0;
 try{
  const script=(await tools('esbuild').build({stdin:{resolveDir:root,contents:"import {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export default {fetch:handleRemoteD1Request};"},bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].text;
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'worker-commands',modules:true,script,compatibilityDate:'2026-09-01',d1Databases:{APP_DB:'worker-commands-local'},bindings:{D1_WORKER_ENABLED:'1',D1_WORKER_ORIGIN:origin,D1_WORKER_NAMESPACE:'fixture',D1_WORKER_SECRET:secret}}]}),telemetry:{enabled:false}});
  const db=await mf.getD1Database('APP_DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
  await db.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT)').run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind('fixture',hash).run();
  for(const table of ['public__youtube_status_control','public__external_live_control','cursor_review__config'])await db.prepare('INSERT INTO '+table+'(id)VALUES(1)').run();
  for(const bucket of ['capabilities','snapshots','corrections','rows'])await db.prepare("INSERT INTO public__grok_correction_budget(bucket,hour_start,day_start)VALUES(?,strftime('%Y-%m-%dT%H:00:00.000000Z','now'),date('now'))").bind(bucket).run();
  bridge=http.createServer(async(req,res)=>{try{calls++;const parts=[];for await(const b of req)parts.push(b);const response=await mf.dispatchFetch(origin+'/api/internal/d1',{method:'POST',headers:req.headers,body:Buffer.concat(parts)});const text=await response.text();bytes+=Buffer.byteLength(text);const value=JSON.parse(text);for(const r of value.result??[]){reads+=r?.meta?.rows_read??0;writes+=r?.meta?.rows_written??0;}res.writeHead(response.status,{'content-type':'application/json'});res.end(text);}catch{res.writeHead(500);res.end('fixture error');}});
  await new Promise(r=>bridge.listen(0,'127.0.0.1',r));
  // The signed database endpoint reaches the local bridge only through the
  // worker's dedicated agent (worker-cli-d1-bridge.mjs). YouTube requests are
  // answered in-process from a fixture file and appended to a request log, so
  // the parent can compare them with the ledger. Anything else is rejected.
  const providerFile=dir+'/provider.json',providerLog=dir+'/provider.log';
  writeFileSync(dir+'/preload.mjs',`import {readFileSync,appendFileSync} from 'node:fs';
   const page=(all,u,map)=>{const offset=Number(u.searchParams.get('pageToken')??0),cap=Number(u.searchParams.get('maxResults')??5);return {items:all.slice(offset,offset+cap).map(map),...(offset+cap<all.length?{nextPageToken:String(offset+cap)}:{})};};
   globalThis.fetch=(url,init)=>{
    if(String(url)===${JSON.stringify(origin+'/api/internal/d1')})throw Error('D1 request outside the dedicated keep-alive agent');
    const u=new URL(String(url));
    if(u.hostname==='id.twitch.tv'){appendFileSync(${JSON.stringify(providerLog)},'twitch:oauth\\n');return Promise.resolve(Response.json({access_token:'fixture-token',expires_in:3600}));}
    if(u.hostname==='api.twitch.tv'&&u.pathname==='/helix/users'){appendFileSync(${JSON.stringify(providerLog)},'twitch:users\\n');const login=u.searchParams.get('login');return Promise.resolve(Response.json({data:[{id:'tw-'+login,login,display_name:login,description:'',profile_image_url:'',offline_image_url:''}]}));}
    if(u.hostname!=='www.googleapis.com')throw Error('Fixture rejected outbound provider');
    const y=JSON.parse(readFileSync(${JSON.stringify(providerFile)},'utf8')),path=u.pathname.replace('/youtube/v3','');appendFileSync(${JSON.stringify(providerLog)},path+'\\n');
    if(path==='/search')return Promise.resolve(Response.json(page(y.search?.[u.searchParams.get('q')]??[],u,hit=>({id:{videoId:hit.videoId},snippet:{channelId:hit.channelId,channelTitle:hit.channelTitle,title:'clip'}}))));
    if(path==='/playlistItems'&&y.archive)return Promise.resolve(Response.json({items:(y.archive[u.searchParams.get('playlistId')]??[]).map(videoId=>({contentDetails:{videoId}}))}));
    if(path==='/playlistItems')return Promise.resolve(Response.json(page(y.uploads?.[u.searchParams.get('playlistId')]??[],u,v=>({snippet:{title:'upload',description:v.description,resourceId:{videoId:v.videoId}},contentDetails:{videoId:v.videoId}}))));
    if(path==='/channels'){const key=u.searchParams.get('forHandle')??u.searchParams.get('id')??'';
     // seedRoster: every roster lookup resolves to a synthetic channel.
     if(y.archiveChannels)return Promise.resolve(Response.json({items:key.split(',').flatMap(id=>y.archiveChannels[id]?[{id,snippet:{title:'Archive '+id},contentDetails:{relatedPlaylists:{uploads:'UU'+id.slice(2)}}}]:[])}));
     if(y.seedRoster)return Promise.resolve(Response.json({items:[{id:u.searchParams.has('id')?key:'UC'+Buffer.from(key).toString('hex').padEnd(22,'0').slice(0,22),snippet:{title:'Channel '+key,description:'説明',customUrl:'@'+key.toLowerCase(),thumbnails:{high:{url:'https://yt3.ggpht.com/avatar/'+key}}}}]}));
     return Promise.resolve(Response.json({items:key.split(',').flatMap(id=>y.channels?.[id]?[y.channels[id]]:[])}));}
    if(path==='/videos')return Promise.resolve(Response.json({items:(u.searchParams.get('id')??'').split(',').flatMap(id=>y.videos?.[id]?[y.videos[id]]:[])}));
    throw Error('Fixture rejected provider path '+path);
   };`);
  let providerTotal=0;
  const providerRequests=()=>readFileSync(providerLog,'utf8').split('\n').filter(Boolean);
  const provider=data=>{try{providerTotal+=providerRequests().length;}catch{}writeFileSync(providerFile,JSON.stringify(data));writeFileSync(providerLog,'');};
  provider({});
  // Strict shared ledger: every attempted YouTube request is debited before dispatch.
  await db.prepare("UPDATE public__youtube_status_control SET mode='fallback',strict_since='2026-01-01' WHERE id=1").run();
  await db.prepare('INSERT INTO public__youtube_status_frame(id)VALUES(1)').run();
  const spent=async()=>(await db.prepare('SELECT coalesce(sum(ordinary),0) ordinary,coalesce(sum(search),0) search FROM public__youtube_admission_day').first());
  const built=await tools('esbuild').build({entryPoints:[root+'apps/worker/src/index.ts'],bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);"},plugins:[{name:'no-postgres',setup(b){b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:"export function db(){throw Error('FORBIDDEN_POSTGRES');}export function workerDatabaseStatus(){throw Error('FORBIDDEN_POSTGRES_STATUS');}export async function closeDb(){}"}));}},d1BridgeSocket(bridge.address().port)]});
  writeFileSync(dir+'/cli.mjs',built.outputFiles[0].text);
  const environment={PATH:process.env.PATH,WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:origin+'/api/internal/d1',D1_WORKER_NAMESPACE:'fixture',D1_WORKER_SECRET:secret,D1_IMPORT_SNAPSHOT_ID:'fixture',YOUTUBE_API_KEYS:'fixture-key001',YOUTUBE_DAILY_QUOTA_LIMIT:'60000',TWITCH_CLIENT_ID:'fixture-client',TWITCH_CLIENT_SECRET:'fixture-secret'};
  const launch=(args,extra={})=>{const child=spawn(process.execPath,['--import',dir+'/preload.mjs',dir+'/cli.mjs',...args],{env:{...environment,...extra},stdio:['ignore','pipe','pipe']});children.push(child);const out={child,stdout:'',stderr:'',done:null};child.stdout.on('data',b=>out.stdout+=b);child.stderr.on('data',b=>out.stderr+=b);out.done=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('CLI timeout'));},20000);child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});child.once('error',reject);});return out;};
  const run=async(args,extra)=>{const proc=launch(args,extra),result=await proc.done;return {...result,stdout:proc.stdout,stderr:proc.stderr};};
  const insert=(table,row)=>db.prepare('INSERT INTO public__'+table+'('+Object.keys(row).join(',')+')VALUES('+Object.keys(row).map(()=>'?').join(',')+')').bind(...Object.values(row)).run();
  const count=async(sql,...params)=>(await db.prepare(sql).bind(...params).first()).n;
  const summary=(out,key)=>JSON.parse(out.stdout.split('\n').find(line=>line.includes(key)))[key];

  await t.test('cleanup-phantom-collabs: both lanes complete natively and delete only their phantoms',async()=>{
   for(const [n,slug,name,aliases] of [[1,'kogara-toto','小雀とと','["とと"]'],[2,'kaga-nazuna','花芽なずな','["花芽なずな"]'],[3,'kaga-sumire','花芽すみれ','["花芽すみれ"]']])await insert('channel',{id:id(n),slug,display_name:name,primary_platform:'youtube',review_status:'approved',aliases});
   const stream=(n,host,start,title,description=null)=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title,description,status:'ended',actual_start_at:start,created_at:at(1),updated_at:at(1)});
   await stream(101,2,at(20),'なずなの配信');await stream(102,3,at(20),'すみれの配信','コラボ相手 https://www.youtube.com/@real_guest\n\nBGM https://www.youtube.com/@bgm_maker');
   await stream(201,1,at(20,'11:00:00.000000'),'雑談');await stream(202,1,at(20,'12:00:00.000000'),'花芽すみれ とコラボ');
   for(const [n,name] of [[401,'real_guest'],[402,'bgm_maker']])await insert('external_streamer',{id:id(n),raw_name:name,platform:'youtube',platform_handle:name});
   const collab=(n,streamN,name,over)=>insert('stream_collaborator',{id:id(n),stream_id:id(streamN),raw_name:name,confidence:1,created_at:at(2,'00:00:0'+(n%10)+'.000000'),...over});
   await collab(301,101,'小雀とと',{matched_channel_id:id(1),review_status:'approved',source:'reverse_mention'}); // no source names なずな
   await collab(302,102,'小雀とと',{matched_channel_id:id(1),review_status:'approved',source:'reverse_mention'}); // title names すみれ
   await collab(303,102,'real_guest',{external_streamer_id:id(401),source:'regex'});
   await collab(304,102,'bgm_maker',{external_streamer_id:id(402),source:'regex'});                               // credit block

   const dry=await run(['cleanup-phantom-collabs','--reverse-mentions','--dry-run']);
   assert.equal(dry.code,0,dry.stderr);assert.doesNotMatch(dry.stderr,/FORBIDDEN_POSTGRES/);assert.match(dry.stdout,/completed/);
   assert.deepEqual(summary(dry,'cleanup_reverse_mention_phantoms_summary'),{total_audited:2,phantoms_found:1,deleted:0,dry_run:true,source_rows:2,source_bytes:Buffer.byteLength('雑談')+Buffer.byteLength('花芽すみれ とコラボ')});
   assert.equal(await count('SELECT count(*) n FROM public__stream_collaborator'),4);

   const reverse=await run(['cleanup-phantom-collabs','--reverse-mentions']);
   assert.equal(reverse.code,0,reverse.stderr);assert.doesNotMatch(reverse.stderr,/FORBIDDEN_POSTGRES/);
   assert.equal(summary(reverse,'cleanup_reverse_mention_phantoms_summary').deleted,1);
   assert.equal(await count('SELECT count(*) n FROM public__stream_collaborator WHERE id=?',id(301)),0);

   const regex=await run(['cleanup-phantom-collabs']);
   assert.equal(regex.code,0,regex.stderr);assert.doesNotMatch(regex.stderr,/FORBIDDEN_POSTGRES/);
   assert.deepEqual(summary(regex,'cleanup_phantom_collabs_summary'),{total_audited:2,phantoms_found:1,deleted:1,dry_run:false,by_review_status:{pending:1,approved:0,rejected:0}});
   assert.deepEqual((await db.prepare('SELECT id FROM public__stream_collaborator ORDER BY id').all()).results.map(row=>row.id),[id(302),id(303)]);

   const bad=await run(['cleanup-phantom-collabs','--limit','0']);assert.equal(bad.code,1);assert.match(bad.stderr,/Invalid --limit/);
  });
  await t.test('discover-clip-channels: mines, searches, verifies and queues through the shared ledger',async()=>{
   const licensed='ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=source00123';
   await insert('clip_channel',{id:id(500),platform_channel_id:uc(50),display_name:'known clipper',review_status:'approved'});
   await insert('clip_video',{id:id(501),clip_channel_id:id(500),platform_video_id:'clip501',title:'切り抜き',description:'sibling https://www.youtube.com/channel/'+uc(51)+' self https://www.youtube.com/channel/'+uc(50),published_at:at(10)});
   provider({search:{'ぶいすぽ 切り抜き':[{videoId:'s1',channelId:uc(52),channelTitle:'Searched clipper'},{videoId:'s2',channelId:uc(53),channelTitle:'Unlicensed'}]},
    uploads:{[uu(51)]:[1,2,3].map(n=>({videoId:'a'+n,description:licensed})),[uu(52)]:[1,2,3].map(n=>({videoId:'b'+n,description:licensed})),[uu(53)]:[1,2,3].map(n=>({videoId:'c'+n,description:'plain'}))}});
   const before=await spent(),dry=await run(['discover-clip-channels','--dry-run']);
   assert.equal(dry.code,0,dry.stderr);assert.doesNotMatch(dry.stderr,/FORBIDDEN_POSTGRES/);assert.equal(await count('SELECT count(*) n FROM public__clip_channel'),1);
   assert.equal(providerRequests().length,15,'fifteen planned search pages and no verification');
   assert.deepEqual(await spent(),{ordinary:before.ordinary,search:before.search+15});

   provider(JSON.parse(readFileSync(providerFile,'utf8')));const out=await run(['discover-clip-channels','--max-units','300']);
   assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);assert.match(out.stdout,/completed/);
   const requests=providerRequests();assert.equal(requests.filter(x=>x==='/search').length,3,'the unit ceiling stops the sweep');
   assert.deepEqual(await spent(),{ordinary:before.ordinary+requests.length-3,search:before.search+18},'every provider request was admitted on the ledger');
   assert.deepEqual((await db.prepare("SELECT platform_channel_id,discovered_via,license_number,review_status FROM public__clip_channel WHERE id<>? ORDER BY platform_channel_id").bind(id(500)).all()).results,
    [{platform_channel_id:uc(51),discovered_via:'description-link',license_number:'12712',review_status:'pending'},{platform_channel_id:uc(52),discovered_via:'search',license_number:'12712',review_status:'pending'}]);
  });
  await t.test('seed-vspo: seeds the roster through the ledger and a second run adds nothing',async()=>{
   provider({seedRoster:true});const channels=await count('SELECT count(*) n FROM public__channel'),before=await spent();
   const out=await run(['seed-vspo']);assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);// Three roster slugs already exist from the cleanup fixture above: they are refreshed, not duplicated.
   assert.match(out.stdout,/"channelsAdded":29,"channelsUpdated":3,"twitchLinksAdded":29,"failed":0/);
   assert.equal(await count('SELECT count(*) n FROM public__channel'),channels+29);assert.equal(await count("SELECT count(*) n FROM public__channel WHERE slug='kaga-sumire' AND review_status='approved'"),1);assert.equal(await count("SELECT count(*) n FROM public__channel_platform_link WHERE platform='youtube'"),32);assert.equal(await count("SELECT count(*) n FROM public__channel_platform_link WHERE platform='twitch'"),29);
   assert.equal(providerRequests().filter(x=>x==='/channels').length,32);assert.deepEqual(await spent(),{ordinary:before.ordinary+32,search:before.search});
   provider({seedRoster:true});const again=await run(['seed-vspo']);assert.equal(again.code,0,again.stderr);assert.match(again.stdout,/"channelsAdded":0,"channelsUpdated":32,"twitchLinksAdded":0,"failed":0/);
   assert.equal(await count('SELECT count(*) n FROM public__channel'),channels+29);assert.equal(await count('SELECT count(*) n FROM public__channel_platform_link'),61);
  });
  await t.test('detect-events: groups tagged streams natively; the overlap sweep runs the shared native pass',async()=>{
   const tagged=(n,host,title,minutes)=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title,status:'ended',created_at:at(29,'0'+minutes+':00:00.000000'),updated_at:at(1)});
   await tagged(601,1,'#ぶいすぽ甲子園2026 本戦',1);await tagged(602,2,'＃ぶいすぽ甲子園2026 本戦',2);await tagged(603,3,'#ぶいすぽ甲子園2026',3);
   const out=await run(['detect-events']);assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);
   assert.match(out.stdout,/"created":1,"joined":0/);
   const event=await db.prepare("SELECT id,slug,detection_method FROM public__stream_event WHERE event_tag='ぶいすぽ甲子園2026'").first();assert.equal(event.detection_method,'hashtag');
   assert.equal(await count('SELECT count(*) n FROM public__stream_event_stream WHERE event_id=?',event.id),3);
   const again=await run(['detect-events']);assert.equal(again.code,0,again.stderr);assert.match(again.stdout,/"created":0,"joined":0/);
   const overlap=await run(['detect-events','--overlap-only']);assert.equal(overlap.code,0,overlap.stderr);assert.match(overlap.stdout,/collab-overlap sweep complete/);assert.doesNotMatch(overlap.stderr,/FORBIDDEN_POSTGRES/);
  });
  await t.test('seed-music: stages pending performances from ended streams and reclassifies them',async()=>{
   await insert('stream',{id:id(701),channel_id:id(1),platform:'youtube',platform_video_id:'music701',title:'【歌ってみた】テスト',status:'ended',actual_start_at:at(3,'01:00:00.000000'),actual_end_at:at(3,'02:00:00.000000'),created_at:at(3),updated_at:at(3)});
   const out=await run(['seed-music']);assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);assert.match(out.stdout,/"inserted":1/);
   const row=await db.prepare("SELECT performance_type,duration_seconds,review_status,classifier_reason FROM public__performance WHERE platform_video_id='music701'").first();
   assert.deepEqual(row,{performance_type:'cover_video',duration_seconds:3600,review_status:'pending',classifier_reason:'cover-utatte-mita'});
   const again=await run(['seed-music']);assert.equal(again.code,0,again.stderr);assert.match(again.stdout,/"inserted":0/);
   const reclassify=await run(['seed-music','--reclassify']);assert.equal(reclassify.code,0,reclassify.stderr);assert.match(reclassify.stdout,/"kept":1,"changed":0,"rejected":0/);
  });
  await t.test('backfill-archives: ingests every approved channel archive through the ledger',async()=>{
   const talents=(await db.prepare("SELECT c.slug,l.platform_channel_id FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE l.platform='youtube' AND c.is_active=1 AND c.review_status='approved' ORDER BY l.id").all()).results;
   const target=talents.find(row=>row.slug==='kaga-sumire');
   const videos={};for(let n=0;n<3;n++)videos['arch'+n+'xxxxxxx'.slice(0,7)]={id:'arch'+n+'xxxxxxx'.slice(0,7),snippet:{title:'アーカイブ '+n,description:'説明'},liveStreamingDetails:{actualStartTime:'2026-09-0'+(n+1)+'T10:00:00Z',actualEndTime:'2026-09-0'+(n+1)+'T12:00:00Z'}};
   provider({archiveChannels:{[target.platform_channel_id]:true},archive:{['UU'+target.platform_channel_id.slice(2)]:Object.keys(videos)},videos});
   const out=await run(['backfill-archives'],{ARCHIVE_CHANNEL_SLUG:'kaga-sumire'});assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);
   assert.match(out.stdout,/"inserted":3/);assert.equal(await count("SELECT count(*) n FROM public__stream WHERE platform_video_id LIKE 'arch%'"),3);
   assert.deepEqual(providerRequests(),['/channels','/playlistItems','/videos']);
   // A long archive is several ingest commands: they cross the signed transport as staging calls and
   // commit together in one apply batch, which leaves nothing staged.
   const long={};for(let n=0;n<300;n++){const v='long'+String(n).padStart(7,'0'),start=Date.parse('2026-08-01T00:00:00Z')+n*7200000;
    long[v]={id:v,snippet:{title:'長いアーカイブ '+n,description:'説明 "引用" \\ 改行\n'.repeat(40)},liveStreamingDetails:{actualStartTime:new Date(start).toISOString(),actualEndTime:new Date(start+3600000).toISOString()}};}
   provider({archiveChannels:{[target.platform_channel_id]:true},archive:{['UU'+target.platform_channel_id.slice(2)]:Object.keys(long)},videos:long});
   const staged=await run(['backfill-archives'],{ARCHIVE_CHANNEL_SLUG:'kaga-sumire'});assert.equal(staged.code,0,staged.stderr);assert.doesNotMatch(staged.stderr,/FORBIDDEN_POSTGRES/);
   assert.match(staged.stdout,/"inserted":300[,}]/);assert.equal(await count("SELECT count(*) n FROM public__stream WHERE platform_video_id LIKE 'long%'"),300);
   assert.equal(await count('SELECT count(*) n FROM app_archive_stage'),0);
  });
  await t.test('backfill-external-streams: records live-queue demand natively and refuses without the permanent queue',async()=>{
   await db.prepare('UPDATE public__external_live_control SET enabled=1 WHERE id=1').run();
   for(const n of [801,802])await insert('external_streamer',{id:id(n),raw_name:'guest'+n,display_name:'Guest '+n,platform:'twitch',platform_handle:'guest'+n,review_status:'approved'});
   const refused=await run(['backfill-external-streams']);assert.equal(refused.code,1);assert.match(refused.stderr,/EXTERNAL_LIVE_PAGES_ENABLED=1/);assert.doesNotMatch(refused.stderr,/FORBIDDEN_POSTGRES/);
   provider({});const out=await run(['backfill-external-streams'],{EXTERNAL_LIVE_PAGES_ENABLED:'1'});assert.equal(out.code,0,out.stderr);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);
   assert.match(out.stdout,/"total":2/);assert.deepEqual(providerRequests(),[],'the daemon drain, not this command, calls providers');
   assert.equal(await count('SELECT count(DISTINCT external_streamer_id) n FROM public__external_streamer_live_state WHERE external_streamer_id IN (?,?)',id(801),id(802)),2);
  });
  await t.test('operator repairs: read-only by default, one atomic change with --apply, refusals exit non-zero',async()=>{
   const json=(out,key)=>{const found=out.stdout.split('\n').filter(line=>line.startsWith('{"'+key+'"'));assert.equal(found.length,1,out.stdout+out.stderr);return JSON.parse(found[0])[key];};
   const control=()=>db.prepare('SELECT mode,generation,dispatch_paused FROM public__youtube_status_control').first();
   const start=await control(),g=start.generation;
   const shown=await run(['youtube-status-mode']);assert.equal(shown.code,0,shown.stderr);assert.doesNotMatch(shown.stderr,/FORBIDDEN_POSTGRES/);
   assert.deepEqual({status:json(shown,'youtubeStatusMode').status,storage:json(shown,'youtubeStatusMode').storage,mode:json(shown,'youtubeStatusMode').current.mode},{status:'current',storage:'d1',mode:'fallback'});
   const plan=await run(['youtube-status-mode','--generation',String(g),'--mode','fallback','--paused']);assert.equal(plan.code,0,plan.stderr);
   assert.equal(json(plan,'youtubeStatusMode').status,'planned');assert.deepEqual(await control(),start,'a plan writes nothing');
   const pause=await run(['youtube-status-mode','--generation',String(g),'--mode','fallback','--paused','--apply']);assert.equal(pause.code,0,pause.stderr);
   assert.deepEqual(await control(),{mode:'fallback',generation:g+1,dispatch_paused:1});
   const legacy=await run(['youtube-status-mode','--generation',String(g+1),'--mode','legacy','--paused','--apply']);
   assert.equal(legacy.code,1);assert.equal(json(legacy,'youtubeStatusMode').refused.rule,'legacy-after-activation');assert.match(legacy.stderr,/never return to legacy/i);
   const resume=await run(['youtube-status-mode','--generation',String(g+1),'--mode','fallback','--unpaused','--drained','--apply']);assert.equal(resume.code,0,resume.stderr);
   assert.deepEqual(await control(),{mode:'fallback',generation:g+2,dispatch_paused:0});

   const enabled=await count('SELECT enabled n FROM public__external_live_control');
   const flip=await run(['external-live-control',enabled?'--disable':'--enable','--apply']);assert.equal(flip.code,0,flip.stderr);
   assert.equal(json(flip,'externalLiveControl').status,'applied');assert.equal(await count('SELECT enabled n FROM public__external_live_control'),enabled?0:1);
   const back=await run(['external-live-control',enabled?'--enable':'--disable','--apply']);assert.equal(back.code,0,back.stderr);assert.equal(await count('SELECT enabled n FROM public__external_live_control'),enabled);

   await insert('stream',{id:id(901),channel_id:id(1),platform:'youtube',platform_video_id:'ghost000901',title:'ghost live',status:'live',actual_start_at:at(30,'06:00:00.000000'),concurrent_viewers:219,youtube_evidence:1,created_at:at(30),updated_at:at(30)});
   const end=['end-and-hide-stream','--video-id','ghost000901','--end-at','2026-09-30T08:47:04Z','--evidence','watch page: isLiveNow=false, isUnlisted=true'];
   const planEnd=await run(end);assert.equal(planEnd.code,0,planEnd.stderr);assert.equal(json(planEnd,'endAndHideStream').status,'planned');
   assert.equal(await count("SELECT count(*) n FROM public__stream WHERE id=? AND status='live'",id(901)),1);
   const applyEnd=await run([...end,'--apply']);assert.equal(applyEnd.code,0,applyEnd.stderr);assert.equal(json(applyEnd,'endAndHideStream').status,'applied');
   assert.deepEqual(await db.prepare('SELECT status,actual_end_at,youtube_evidence,concurrent_viewers,is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(901)).first(),
    {status:'ended',actual_end_at:'2026-09-30T08:47:04.000000Z',youtube_evidence:2,concurrent_viewers:null,is_hidden:1,hidden_reason:'upstream_gone'});
   assert.equal(await count("SELECT count(*) n FROM public__stream_status_history WHERE stream_id=? AND from_status='live' AND to_status='ended'",id(901)),1);
   const again=await run([...end,'--apply']);assert.equal(again.code,1);assert.equal(json(again,'endAndHideStream').refused.rule,'not-live');

   await insert('stream_collaborator',{id:id(902),stream_id:id(901),raw_name:'phantom name',confidence:1,review_status:'pending',source:'llm',created_at:at(30)});
   const del=['collaborator-delete','--collaborator-id',id(902),'--reason','duplicate holds the unique index','--evidence','title and description read in full'];
   const planDel=await run(del);assert.equal(planDel.code,0,planDel.stderr);assert.equal(json(planDel,'collaboratorDelete').status,'planned');
   const applyDel=await run([...del,'--apply','--approved-by','stream-deletion-approver: description read']);assert.equal(applyDel.code,0,applyDel.stderr);
   assert.equal(await count('SELECT count(*) n FROM public__stream_collaborator WHERE id=?',id(902)),0);

   // Invalid arguments are refused before the import check or any other request.
   for(const args of [['youtube-status-mode','--apply'],['external-live-control','--on'],['end-and-hide-stream','--video-id','x'],['collaborator-delete','--collaborator-id','ABCDEF00-0000-4000-8000-000000000902','--reason','duplicate holds the unique index','--evidence','title and description read in full']]){
    const before=calls,out=await run(args);assert.equal(out.code,1,args.join(' '));assert.equal(calls,before,args[0]+' performed I/O');assert.match(out.stderr,new RegExp(args[0]+' argument'));
   }
   // Without the native backend the same commands select PostgreSQL.
   for(const args of [['youtube-status-mode'],['external-live-control'],['end-and-hide-stream','--video-id','ghost000901'],del]){
    const before=calls,out=await run(args,{WORKER_DATABASE_BACKEND:undefined});assert.equal(out.code,1,args[0]);assert.equal(calls,before);assert.match(out.stderr,/FORBIDDEN_POSTGRES/);
   }
  });
  await t.test('commands without a verified native implementation refuse before any I/O',{skip:NOT_PORTED.length===0&&'every operator command is ported'},async()=>{
   for(const command of NOT_PORTED){const before=calls,out=await run([command]);assert.equal(out.code,1,command);assert.equal(calls,before,command+' performed I/O');assert.match(out.stderr,/no verified native database implementation/);assert.doesNotMatch(out.stderr,/FORBIDDEN_POSTGRES/);}
  });
  await t.test('without the native backend the same commands still select PostgreSQL',async()=>{
   for(const command of PORTED){const before=calls,out=await run([command],{WORKER_DATABASE_BACKEND:undefined});assert.equal(out.code,1,command);assert.equal(calls,before);assert.match(out.stderr,/FORBIDDEN_POSTGRES/);}
  });
  t.diagnostic(JSON.stringify({ported:PORTED,calls,rows_read:reads,rows_written:writes,receiptBytes:bytes,syntheticProviderRequests:providerTotal,postgresCalls:0}));
 }finally{for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');bridge?.closeAllConnections();if(bridge)await new Promise(r=>bridge.close(r));await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
