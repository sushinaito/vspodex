import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild'),dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url)),{PGlite}=dbRequire('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',NOW6=NOW.replace('.000Z','.000000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const names=['clip_video_talent','clip_video','clip_channel','stream_collaborator','stream','channel_platform_link','channel'];
const row={id:id(1),platformChannelId:'UCabcdefghijklmnopqrstuv',uploadsPlaylistId:'UUabcdefghijklmnopqrstuv',language:null,languageSource:null};
const upload={videoId:'clip0000001',title:'切り抜き',description:'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=source00123',thumbnailUrl:null,publishedAt:'2026-09-12T00:00:00Z'};
const detail=(over={})=>({...upload,channelId:row.platformChannelId,channelTitle:'clipper',durationSeconds:45,aspectRatio:9/16,defaultLanguage:'ja',defaultAudioLanguage:'ja',isLivestream:false,viewCount:null,...over});
async function oracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=t.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll(/\b(?:clock_timestamp|now)\(\)/g,"'"+NOW+"'::timestamptz"):''}`);for(const c of t.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);await pg.exec(`CREATE TABLE ${q(t.name)} (${defs.join(',')})`);for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}
  return pg;
}catch(e){await pg.close();throw e;}}

test('real clip ingest with explicit native storage, compared with PostgreSQL and no real providers',async t=>{
  const fixture={db:null,forbidPg:false,pgCalls:0,requests:[],details:new Map(),profiles:new Map(),uploads:[],mode:'normal'};globalThis.__clipIngestFixture=fixture;
  const dir=mkdtempSync(join(tmpdir(),'d1-clip-ingest-'));let mf,pg;
  try{
    const code=await build({stdin:{resolveDir:root,contents:`export * from './apps/worker/src/lib/clip/ingest.ts';export {resetClipAliasCache} from './apps/worker/src/lib/clip/talent.ts';export {resetClipQuotaAllowance,createClipQuotaBudget} from './apps/worker/src/lib/clip/quota.ts';export {createPostgresClipIngestWriter} from './apps/worker/src/lib/clip/store.ts';export {createD1ClipIngestStore} from './apps/worker/src/lib/clip/d1-store.ts';export {drizzle} from 'drizzle-orm/pglite';`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[${JSON.stringify(NOW)}]));}static now(){return ${Date.parse(NOW)};}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`},plugins:[{name:'offline-clip',setup(b){
      b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
      b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
      b.onResolve({filter:/^\.\.\/quota$/},a=>(a.importer.endsWith('/clip/quota.ts')||a.importer.endsWith('/clip/d1-store.ts'))?{path:'quota',namespace:'fixture'}:undefined);
      b.onResolve({filter:/clip-language-model$/},()=>({path:'model',namespace:'fixture'}));
      b.onResolve({filter:/^@tsukimi\/platform$/},()=>({path:'platform',namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='db'?`export function db(){const f=globalThis.__clipIngestFixture;f.pgCalls++;if(f.forbidPg)throw Error('PostgreSQL fallback forbidden');return f.db;}export function closeDb(){}`:a.path==='log'?`export const log={info(){},warn(){},error(){},debug(){}};`:a.path==='quota'?`export async function getQuotaSnapshot(){const f=globalThis.__clipIngestFixture;return {mode:f.mode,limit:60000,unitsUsed:f.mode==='normal'?0:60000,usageDate:'2026-09-28'};}export function createQuotaSnapshotGetter(){return getQuotaSnapshot;}`:a.path==='model'?`export async function predictClipLanguage(){return [];}`:`export * from './packages/platform/src/index.ts';export const youtubeAdapter={async fetchVideosByIds(ids,opts){const f=globalThis.__clipIngestFixture;opts.signal?.throwIfAborted();await opts.beforeRequest?.(1);f.requests.push(ids);return new Map(ids.flatMap(id=>f.details.has(id)?[[id,f.details.get(id)]]:[]));},async fetchUploads(id,opts){const f=globalThis.__clipIngestFixture;opts.signal?.throwIfAborted();await opts.beforeRequest?.(1);f.requests.push(['uploads']);return f.uploads;},async fetchChannelProfiles(ids,opts){const f=globalThis.__clipIngestFixture;opts.signal?.throwIfAborted();await opts.beforeRequest?.(1);f.requests.push(['profiles']);return f.profiles;}};`}));
    }}]});writeFileSync(join(dir,'runtime.mjs'),code.outputFiles[0].text);const runtime=await import(pathToFileURL(join(dir,'runtime.mjs')).href);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'clip-ingest',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'clip-ingest-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();pg=await oracle();fixture.db=runtime.drizzle(pg);
    let metrics=[],calls=0,lostAck=false,missingAck=false,delayAck=0,failPlatformLookup=false;const originals=new WeakMap();
    const wrap=(s,query)=>{const w={bind:(...v)=>wrap(s.bind(...v),query),all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);return r;},run:async()=>{calls++;const r=await s.run();metrics.push(r.meta);return r;},raw:async()=>{calls++;if(failPlatformLookup&&query.includes('from "public__channel_platform_link"'))throw Error('fixture native channel lookup unavailable');const r=await s.all();metrics.push(r.meta);return r.results.map(Object.values);}};originals.set(w,s);return w;};
    const binding={prepare:q=>wrap(d1.prepare(q),q),batch:async stmts=>{calls++;const r=await d1.batch(stmts.map(s=>originals.get(s)));metrics.push(...r.map(x=>x.meta));if(delayAck)await new Promise(resolve=>setTimeout(resolve,delayAck));if(lostAck)throw Error('fixture lost clip commit acknowledgement');return missingAck?[]:r;}};
    let store;
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setup=async()=>{for(const table of names)await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('TRUNCATE '+names.join(','));metrics=[];calls=0;lostAck=false;missingAck=false;delayAck=0;failPlatformLookup=false;fixture.forbidPg=false;fixture.pgCalls=0;fixture.requests=[];fixture.details.clear();fixture.profiles.clear();fixture.uploads=[];fixture.mode='normal';runtime.resetClipAliasCache();runtime.resetClipQuotaAllowance();store=runtime.createD1ClipIngestStore(binding);
      for(const [n,slug,name] of [[2,'yumeno-akari','夢野あかり'],[3,'approved-talent','Approved'],[4,'pending-talent','Pending']])await both("INSERT INTO channel(id,slug,display_name,primary_platform,review_status)VALUES($1,$2,$3,'youtube','approved')",[id(n),slug,name]);
      await pg.query("UPDATE channel SET aliases=ARRAY['夢野あかり','あかり','もか'] WHERE id=$1",[id(2)]);await d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind('["夢野あかり", "あかり", "もか"]',id(2)).run();
      await both("INSERT INTO clip_channel(id,platform_channel_id,updated_at)VALUES($1,$2,$3)",[row.id,row.platformChannelId,NOW]);await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube','source00123','Source','ended')",[id(5),id(2)]);
    };
    const native=async(entries=[upload],options={},input=row)=>{fixture.forbidPg=true;return runtime.ingestClipEntries(input,entries,{...options,store});};
    const compare=async()=>{
      const cols=catalog.tables.find(t=>t.name==='clip_video'&&t.schema==='public').columns.filter(c=>!['id','created_at','updated_at'].includes(c.name));
      const pgcols=cols.map(c=>c.type==='timestamp with time zone'?`to_char(${q(c.name)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${q(c.name)}`:c.type==='bigint'?`${q(c.name)}::float8 AS ${q(c.name)}`:q(c.name));
      const expected=(await pg.query('SELECT '+pgcols.join(',')+' FROM clip_video ORDER BY platform_video_id')).rows;
      const actual=(await d1.prepare('SELECT '+cols.map(c=>q(c.name)).join(',')+' FROM public__clip_video ORDER BY platform_video_id').all()).results.map(r=>({...r,is_short:!!r.is_short}));assert.deepEqual(actual,expected);
      const talents=(await d1.prepare('SELECT v.platform_video_id,t.channel_id,t.is_primary,t.published_at FROM public__clip_video_talent t JOIN public__clip_video v ON v.id=t.clip_video_id ORDER BY v.platform_video_id,t.channel_id').all()).results.map(r=>({...r,is_primary:!!r.is_primary}));
      assert.deepEqual(talents,(await pg.query(`SELECT v.platform_video_id,t.channel_id,t.is_primary,to_char(t.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at FROM clip_video_talent t JOIN clip_video v ON v.id=t.clip_video_id ORDER BY v.platform_video_id,t.channel_id`)).rows);
    };
    const same=async(entries=[upload],options={},input=row)=>{fixture.forbidPg=false;const expected=await runtime.ingestClipEntries(input,entries,options);const requests=fixture.requests.slice();fixture.requests=[];const actual=await native(entries,options,input);assert.deepEqual(actual,expected);assert.deepEqual(fixture.requests,requests);await compare();return actual;};
    await t.test('supplied metadata and approved collaborators match the actual PostgreSQL caller without provider requests',async()=>{
      await setup();await both("INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,confidence,review_status)VALUES($1,'approved',$2,1,'approved'),($1,'pending',$3,1,'pending')",[id(5),id(3),id(4)]);const r=await same([upload],{videoDetails:new Map([[upload.videoId,detail()]])});assert.equal(r.inserted,1);assert.deepEqual(fixture.requests,[]);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,2);
    });
    await t.test('degraded ingestion then enrichment preserves moderation, frozen counts and title',async()=>{
      await setup();await same([upload],{skipEnrichment:true});await both("UPDATE clip_video SET status='hidden',title='Editorial title',view_count=1234,view_count_updated_at=$1",[NOW]);fixture.details.set(upload.videoId,detail());fixture.requests=[];const r=await same();assert.equal(r.updated,1);const v=await d1.prepare('SELECT title,status,view_count,duration_seconds,is_short FROM public__clip_video').first();assert.deepEqual(v,{title:'Editorial title',status:'hidden',view_count:1234,duration_seconds:45,is_short:1});
    });
    await t.test('current classification and license do not rewrite a video or clear its legacy field',async()=>{
      await setup();await same([upload],{videoDetails:new Map([[upload.videoId,detail()]])});await both("UPDATE clip_video SET language='en',updated_at='2026-09-01T00:00:00.000000Z'");fixture.requests=[];const r=await same();assert.equal(r.updated,0);assert.deepEqual(fixture.requests,[]);assert.deepEqual(await d1.prepare('SELECT language,updated_at FROM public__clip_video').first(),{language:'en',updated_at:'2026-09-01T00:00:00.000000Z'});
    });
    await t.test('source platform separates matching numeric IDs and Twitch misses never call YouTube',async()=>{
      await setup();await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'twitch','2870300563','Twitch','ended'),($3,$4,'youtube','2870300563','collision','ended')",[id(6),id(2),id(7),id(4)]);const u={...upload,description:'ぶいすぽっ！許諾番号：12712\nhttps://www.twitch.tv/videos/2870300563'};await same([u],{skipEnrichment:true});assert.equal((await d1.prepare('SELECT source_stream_id FROM public__clip_video').first()).source_stream_id,id(6));assert.deepEqual(fixture.requests,[]);
      await setup();const named={...u,title:'夢野あかりの切り抜き'};assert.equal((await same([named],{skipEnrichment:true})).keptByTitle,1);assert.deepEqual(fixture.requests,[]);
      await setup();const unreviewed={...u,title:'もか unrelated'};assert.equal((await same([unreviewed],{skipEnrichment:true})).skippedNotRoster,1);assert.deepEqual(fixture.requests,[]);
    });
    await t.test('quota-deferred attribution keeps the video uninserted and poll completion pending',async()=>{
      await setup();fixture.mode='full';const u={...upload,description:'https://www.youtube.com/watch?v=missing0123'};const r=await same([u],{skipEnrichment:true});assert.deepEqual(r.deferredVideoIds,[upload.videoId]);assert.equal(r.inserted,0);fixture.mode='normal';fixture.uploads=[u];fixture.details.clear();let reservations=0;
      fixture.forbidPg=true;reservations=0;fixture.mode='normal';const localBudget={async beforeRequest(){if(++reservations>1){fixture.mode='full';const {createClipQuotaBudget}=runtime;await createClipQuotaBudget().beforeRequest(1);}}};
      const out=await runtime.ingestClipChannel(row,{store,budget:localBudget});assert.deepEqual(out.deferredVideoIds,[upload.videoId]);assert.equal((await d1.prepare('SELECT last_polled_at FROM public__clip_channel').first()).last_polled_at,null);
    });
    await t.test('native roster lookup failure must not turn a source into a non-roster rejection',async()=>{
      await setup();const u={...upload,description:'https://www.youtube.com/watch?v=missing0123'};fixture.details.set('missing0123',detail({videoId:'missing0123',channelId:'UCsourceabcdefghijklmnop'}));failPlatformLookup=true;
      await assert.rejects(native([u],{skipEnrichment:true}),e=>String(e.cause??e).includes('native channel lookup unavailable'));assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,0);assert.equal((await d1.prepare('SELECT updated_at FROM public__clip_channel').first()).updated_at,NOW6);
    });
    await t.test('talent constraint failure rolls back the new video and the successful-channel stamp',async()=>{
      await setup();await d1.prepare("CREATE TRIGGER fail_clip_link BEFORE INSERT ON public__clip_video_talent BEGIN SELECT RAISE(ABORT,'fixture talent failure');END").run();try{await assert.rejects(native([upload],{skipEnrichment:true}),/fixture talent failure/);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,0);assert.equal((await d1.prepare('SELECT updated_at FROM public__clip_channel').first()).updated_at,NOW6);}finally{await d1.prepare('DROP TRIGGER fail_clip_link').run();}
    });
    await t.test('concurrent duplicate inserts cannot attach losing attribution to the winning clip',async()=>{
      await setup();const values={clipChannelId:row.id,platform:'youtube',platformVideoId:upload.videoId,title:'clip',status:'visible',publishedAt:new Date(NOW)};const r=await Promise.all([store.insertVideoWithTalents({...values,sourceChannelId:id(2)},[{channelId:id(2),isPrimary:true}]),store.insertVideoWithTalents({...values,sourceChannelId:id(3)},[{channelId:id(3),isPrimary:true}])]);assert.equal(r.filter(Boolean).length,1);const v=await d1.prepare('SELECT source_channel_id FROM public__clip_video').first();const talents=(await d1.prepare('SELECT channel_id FROM public__clip_video_talent').all()).results;assert.deepEqual(talents,[{channel_id:v.source_channel_id}]);
    });
    await t.test('lost or missing commit acknowledgement never reports success or automatically retries',async()=>{
      for(const kind of ['lost','missing']){await setup();lostAck=kind==='lost';missingAck=kind==='missing';await assert.rejects(native([upload],{skipEnrichment:true}),/acknowledgement|outcome/i);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,1);lostAck=false;missingAck=false;assert.equal((await native([upload],{skipEnrichment:true})).inserted,0);}
    });
    await t.test('a late native acknowledgement cannot finish the caller or stamp the channel',async()=>{
      await setup();delayAck=5100;await assert.rejects(native([upload],{skipEnrichment:true}),/exceeded 5000ms/);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,1);assert.equal((await d1.prepare('SELECT updated_at FROM public__clip_channel').first()).updated_at,NOW6);delayAck=0;
    });
    await t.test('abort and count/byte bounds stop before database or provider dispatch',async()=>{
      await setup();const ctl=new AbortController();ctl.abort(Error('fixture shutdown'));await assert.rejects(native([upload],{signal:ctl.signal}),/shutdown/);assert.equal(calls,0);await assert.rejects(native(Array.from({length:51},(_,n)=>({...upload,videoId:'x'+n}))),/bound|limit/i);assert.equal(calls,0);await assert.rejects(native([{...upload,description:'x'.repeat(262145)}],{skipEnrichment:true}),/bound|limit/i);assert.equal(calls,0);assert.deepEqual(fixture.requests,[]);
    });
    await t.test('channel manual language and profile omissions retain their prior values',async()=>{
      await setup();await both("UPDATE clip_channel SET language='en',language_source='manual',display_name='Existing title',description='Existing description',uploads_playlist_id='Existing playlist'");await same([upload],{videoDetails:new Map([[upload.videoId,detail()]])},{...row,language:'en',languageSource:'manual'});assert.equal((await d1.prepare('SELECT language FROM public__clip_channel').first()).language,'en');fixture.profiles.set(row.platformChannelId,{avatarUrl:'https://example.invalid/avatar.png',title:null,description:null,uploadsPlaylistId:null});fixture.forbidPg=true;assert.equal(await runtime.backfillClipChannelProfiles({store}),1);assert.deepEqual(await d1.prepare('SELECT display_name,description,uploads_playlist_id,avatar_url FROM public__clip_channel').first(),{display_name:'Existing title',description:'Existing description',uploads_playlist_id:'Existing playlist',avatar_url:'https://example.invalid/avatar.png'});
    });
    await t.test('PostgreSQL real precision is preserved for video and channel confidence writes',async()=>{
      await setup();const pgWriter=runtime.createPostgresClipIngestWriter();const values=[0.123456789123,0.999999999,1/3,2/3,0.8999999999999998,0.100000001,1e-38,1.401298464324817e-45];
      for(let n=0;n<values.length;n++){const v={clipChannelId:row.id,platform:'youtube',platformVideoId:'f'+n,title:'precision',languageConfidence:values[n],spanConfidence:values[n]};await pgWriter.insertVideoWithTalents(v,[]);await store.insertVideoWithTalents(v,[]);}
      await compare();await pgWriter.updateChannel(row.id,{languageConfidence:1/3});await store.updateChannel(row.id,{languageConfidence:1/3});assert.deepEqual(await d1.prepare('SELECT language_confidence FROM public__clip_channel').first(),(await pg.query('SELECT language_confidence FROM clip_channel')).rows[0]);
      await pgWriter.updateVideo(row.id,'f0',{languageConfidence:1/7});await store.updateVideo(row.id,'f0',{languageConfidence:1/7});await compare();
    });
    await t.test('fifty-entry local pass has bounded calls and keeps names cached for the next pass',async()=>{
      await setup();const entries=Array.from({length:50},(_,n)=>({...upload,videoId:'c'+String(n).padStart(10,'0')}));const r=await native(entries,{skipEnrichment:true});assert.equal(r.inserted,50);assert.equal(fixture.pgCalls,0);assert.ok(calls<=153);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,50);t.diagnostic(JSON.stringify({case:'50-clip-ingest',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),resultBytes:Buffer.byteLength(JSON.stringify(r))}));const before=calls;await native(entries,{skipEnrichment:true});assert.ok(calls-before<=2);assert.deepEqual(fixture.requests,[]);
    });
  }finally{await mf?.dispose();await pg?.close();delete globalThis.__clipIngestFixture;rmSync(dir,{recursive:true,force:true});}
});
