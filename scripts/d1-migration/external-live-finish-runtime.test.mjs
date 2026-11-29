import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=dr('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T14:30:00Z'),M=60000,H=60*M;
const exactStamp=value=>{const v=String(value);const m=/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|\+00(?::00)?)$/.exec(v);assert.ok(m,'UTC timestamp '+v);return m[1]+'T'+m[2]+'.'+(m[3]??'').padEnd(6,'0')+'Z';};
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const names=['channel','stream','external_streamer','external_stream','stream_collaborator','external_live_control','external_streamer_live_state','external_refresh_viewer_budget','youtube_live_refresh_budget','external_twitch_archive_budget','external_live_cup_schedule','external_live_cup_account'];
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const signatures={external_live_accounts:'uuid',external_live_start_window_until:'uuid',reserve_external_twitch:'integer,boolean,boolean',request_external_live:'uuid,text',request_external_live_event:'uuid,text',external_live_signal:'',external_live_preserve_archive:'',reserve_external_refresh:'text,integer,boolean',external_live_observation:'',
 external_live_cup_start_until:'text[],text,timestamptz',request_external_live_cup_start:'uuid,text,text[],text',external_live_fast_cadence:'',open_external_live_cup_windows:'timestamptz'};

test('external-live completion and observation triggers match actual PostgreSQL transactions',async t=>{
 const f={now:NOW};globalThis.__externalFinish=f;const dir=mkdtempSync(tmpdir()+'/d1-external-finish-');let mf,pg;
 try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {requestExternalLive,claimExternalLive,admitExternalTwitch,finishExternalLive,openScheduledCupWindows,releaseExternalLive} from './packages/db/src/external-live.ts';export {createD1ExternalLiveQueue} from './packages/db/src/d1/external-live-queue.ts';export {createD1ExternalLiveFinisher} from './packages/db/src/d1/external-live-finish.ts';export * as d1 from './packages/db/src/d1/index.ts';import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__externalFinish.now]));}static now(){return globalThis.__externalFinish.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`}});
  writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'external-live-queue',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'external-live-queue-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(id INTEGER PRIMARY KEY,stamp TEXT,epoch INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(1,?,?)').bind(stamp(NOW),NOW).run();
  const clock=sql=>sql.replaceAll(YOUTUBE_CLOCK_MS,'(SELECT epoch FROM fixture_clock WHERE id=1)').replaceAll(INGEST_CLOCK_SQL,'(SELECT stamp FROM fixture_clock WHERE id=1)');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.startsWith('CREATE TABLE')?s.sql.replaceAll(YOUTUBE_CLOCK_MS,String(NOW)).replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'"):clock(s.sql)).run();
  pg=new PGlite({parsers:{1184:v=>v,1082:v=>v}});await pg.exec(`CREATE TABLE fixture_clock(stamp timestamptz);INSERT INTO fixture_clock VALUES('${stamp(NOW)}');CREATE FUNCTION fixture_now()RETURNS timestamptz LANGUAGE SQL STABLE AS $$SELECT stamp FROM fixture_clock$$`);
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM(${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
   const defs=table.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()','fixture_now()').replaceAll('current_date','fixture_now()::date'):''}`);
   for(const c of table.constraints.filter(c=>c.kind==='p'||c.kind==='u'))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'}(${c.columns.map(quote).join(',')})`);
   await pg.exec(`CREATE TABLE ${quote(table.name)}(${defs.join(',')})`);
  }
  await pg.exec('CREATE UNIQUE INDEX external_stream_platform_video_unique ON external_stream(platform,platform_video_id)');
  await pg.exec("ALTER TABLE external_streamer_live_state ADD CHECK(jsonb_typeof(pending_archives)='array' AND jsonb_array_length(pending_archives)<=5 AND octet_length(pending_archives::text)<=1024)");
  const definitions={};for(const filename of ['0080_external_live_destinations.sql','0081_external_live_preserve_pending_refresh.sql','0083_external_live_pending_archives.sql','0084_external_refresh_viewer_budget.sql','0085_external_live_interest.sql','0101_external_live_start_window.sql','0102_external_twitch_budget.sql','0117_external_live_cup_start.sql','0118_external_live_cup_schedule.sql']){
   const source=readFileSync(root+'packages/db/migrations/'+filename,'utf8');
   for(const name of Object.keys(signatures)){
    const found=source.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$fn\\$;'));if(found)definitions[name]=found[0];
   }
  }
  for(const name of Object.keys(signatures)){
   const sql=definitions[name];assert.ok(sql,'source definition '+name);await pg.exec(sql);
   assert.equal((await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(${signatures[name]})'::regprocedure)) AS hash`)).rows[0].hash,catalog.functions.find(x=>x.name===name).definitionMd5,name);
   await pg.exec(sql.replaceAll('now()','fixture_now()').replaceAll('current_date','fixture_now()::date'));
  }
  for(const table of catalog.tables.filter(t=>names.includes(t.name)))for(const trigger of table.triggers.filter(x=>['external_live_identity_signal','external_live_collaborator_signal','external_live_host_signal','external_live_preserve_archive','external_live_broadcast_observation','external_live_fast_cadence'].includes(x.name)))await pg.exec(trigger.definition.replaceAll('now()','fixture_now()'));
  let calls,bytes,requestBytes,reads,writes,loss,malformed,late;
  const record=rows=>{for(const x of Array.isArray(rows)?rows:[rows]){bytes+=Buffer.byteLength(JSON.stringify(x));reads+=x.meta.rows_read;writes+=x.meta.rows_written;}};
  const metadata=new WeakMap();const raw=new WeakMap();const wrap=(s,sql,params=[])=>{const w={bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v),sql,v);},all:async()=>{calls++;const v=await s.all();record(v);return v;}};raw.set(w,s);metadata.set(w,{sql,params});return w;};
  const binding={prepare:sql=>wrap(d1.prepare(clock(late&&sql.startsWith('UPDATE app_external_live_finish')?sql.replaceAll(YOUTUBE_CLOCK_MS,'('+YOUTUBE_CLOCK_MS+'+5000)'):sql)),sql),batch:async ss=>{calls++;requestBytes+=Buffer.byteLength(JSON.stringify(ss.map(s=>metadata.get(s))));const v=await d1.batch(ss.map(s=>raw.get(s)));record(v);if(loss)throw Error('lost external queue acknowledgement');if(malformed)return v.map((x,i)=>i===1?{...x,results:[{wire:'[]',request_id:'wrong'}]}:x);return v;}};
  let queue,finisher;
  const dbi={execute:async query=>{const q=r.dialect.sqlToQuery(query);return(await pg.query(q.sql.replaceAll('now()','fixture_now()'),q.params)).rows;}};
  dbi.transaction=async callback=>pg.transaction(async tx=>callback({execute:async query=>{const q=r.dialect.sqlToQuery(query);return(await tx.query(q.sql.replaceAll('now()','fixture_now()'),q.params)).rows;}}));
  const clockAt=async value=>{f.now=value;await pg.query('UPDATE fixture_clock SET stamp=$1',[stamp(value)]);await d1.prepare('UPDATE fixture_clock SET stamp=?,epoch=? WHERE id=1').bind(stamp(value),value).run();};
  const insert=async(table,values)=>{const keys=Object.keys(values),vals=Object.values(values);await pg.query(`INSERT INTO ${table}(${keys.map(quote)})VALUES(${vals.map((_,i)=>'$'+(i+1))})`,vals);await d1.prepare(`INSERT INTO public__${table}(${keys.map(quote)})VALUES(${vals.map(()=>'?')})`).bind(...vals.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const update=async(table,values,where)=>{const keys=Object.keys(values),vals=Object.values(values);await pg.query(`UPDATE ${table} SET ${keys.map((k,i)=>quote(k)+'=$'+(i+1))} WHERE ${where}`,vals);await d1.prepare(`UPDATE public__${table} SET ${keys.map(k=>quote(k)+'=?')} WHERE ${where}`).bind(...vals.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const person=(n,extra={})=>insert('external_streamer',{id:id(n),raw_name:'person'+n,display_name:'外部 '+n,platform:'twitch',platform_handle:'person'+n,platform_channel_id:String(n+1000),channel_url:'https://www.twitch.tv/person'+n,review_status:'approved',...extra});
  const broadcast=(n,personId,extra={})=>insert('external_stream',{id:id(n),external_streamer_id:id(personId),platform:'twitch',platform_video_id:'broadcast'+n,title:'配信',status:'live',expires_at:stamp(f.now+H),...extra});
  const collab=(n,personId,extra={})=>insert('stream_collaborator',{id:id(n),stream_id:id(10),raw_name:'person'+personId,external_streamer_id:id(personId),confidence:1,source:'regex',review_status:'pending',...extra});
  const state=(n,extra={})=>insert('external_streamer_live_state',{external_streamer_id:id(n),platform:'twitch',account_key:String(n+1000),requested_at:stamp(f.now-H),next_check_at:stamp(f.now-H),wanted_until:stamp(f.now+H),...extra});
  const reset=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['external_live_cup_account','external_live_cup_schedule','stream_collaborator','external_streamer_live_state','external_stream','external_streamer','stream','channel','external_live_control','external_refresh_viewer_budget','youtube_live_refresh_budget','external_twitch_archive_budget'])await d1.prepare('DELETE FROM public__'+n).run();await clockAt(NOW);await insert('channel',{id:id(1),slug:'host',display_name:'Host',is_active:true,primary_platform:'youtube',review_status:'approved'});await insert('stream',{id:id(10),channel_id:id(1),platform:'youtube',platform_video_id:'video000010',title:'Host',status:'live',actual_start_at:stamp(NOW-H)});await insert('external_live_control',{id:true,enabled:true,twitch_day:'2026-09-28',twitch_requests:0});calls=bytes=requestBytes=reads=writes=0;loss=malformed=late=false;queue=r.createD1ExternalLiveQueue(binding);finisher=r.createD1ExternalLiveFinisher(binding);};
  const normalized=(rows,table)=>rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>{const c=catalog.tables.find(t=>t.name===table).columns.find(c=>c.name===k);if(k==='lease_token')return[k,v?'leased':null];return[k,v===null?null:c.type==='boolean'?Boolean(v):c.type==='timestamp with time zone'?exactStamp(v):c.type==='bigint'?String(v):c.type==='jsonb'?(typeof v==='string'?JSON.parse(v):v):v];})));

  const snapshot=async(native)=>{
   const exec=async(table)=>native?(await d1.prepare('SELECT '+catalog.tables.find(t=>t.name===table).columns.map(c=>c.type==='bigint'?'CAST('+quote(c.name)+' AS TEXT) AS '+quote(c.name):quote(c.name)).join(',')+' FROM public__'+table).all()).results:(await pg.query('SELECT * FROM '+table)).rows;
   const broadcasts=normalized(await exec('external_stream'),'external_stream');
   const ids=new Map(broadcasts.map(x=>[x.id,`${x.platform}:${x.platform_video_id}`]));
   const ref=v=>v===null?null:ids.get(v)??v;
   const rows=normalized(await exec('external_streamer_live_state'),'external_streamer_live_state').map(x=>({...x,current_stream_id:ref(x.current_stream_id),pending_archives:x.pending_archives.map(w=>({...w,streamId:ref(w.streamId),expiresAt:w.expiresAt?exactStamp(w.expiresAt):w.expiresAt}))}));
   const collabs=normalized(await exec('stream_collaborator'),'stream_collaborator').map(x=>({...x,external_youtube_stream_id:ref(x.external_youtube_stream_id),external_twitch_stream_id:ref(x.external_twitch_stream_id)}));
   return{states:rows.sort((a,b)=>a.external_streamer_id.localeCompare(b.external_streamer_id)||a.platform.localeCompare(b.platform)),broadcasts:broadcasts.map(x=>({...x,id:ref(x.id)})).sort((a,b)=>a.id.localeCompare(b.id)),collabs:collabs.sort((a,b)=>a.id.localeCompare(b.id))};
  };
  const compare=async()=>{const p=await snapshot(false),d=await snapshot(true);assert.deepEqual(d,p);return d;};
  const removeState=async n=>{await pg.query('DELETE FROM external_streamer_live_state WHERE external_streamer_id=$1',[id(n)]);await d1.prepare('DELETE FROM public__external_streamer_live_state WHERE external_streamer_id=?').bind(id(n)).run();};
  const ready=async(n=20,extra={},viewer=false)=>{
   await removeState(n);await state(n,{lease_token:id(999),lease_until:stamp(f.now+3*M),revision:'9',...extra});
   return{external_streamer_id:id(n),platform:extra.platform??'twitch',account_key:extra.account_key??String(n+1000),lease_token:id(999),revision:extra.revision??'9',handle:'person'+n,current_stream_id:extra.current_stream_id??null,broadcast_id:extra.broadcast_id??null,archive_pending:extra.archive_pending??false,has_pending_archives:false,viewer_only:viewer,video_id:null,broadcast_status:null};
  };
  const stream=(video='live0000020',extra={})=>({platformVideoId:video,broadcastId:null,title:'配信タイトル',description:'ignored',status:'live',scheduledStartAt:null,actualStartAt:new Date(f.now-H),actualEndAt:null,thumbnailUrl:'https://img.example/'+video,concurrentViewers:100,isMembersOnly:false,hasArchive:true,gameNameRaw:null,...extra});
  const observed=(streams,ms=f.now)=>({streams,observedAt:new Date(ms)});
  const finish=async(claim,result,expected=true)=>{const p=await r.finishExternalLive(dbi,claim,result),d=await r.finishExternalLive(finisher,claim,result);assert.equal(p,expected);assert.equal(d,p);return compare();};
  const rejectBoth=async(claim,result)=>{const before=await compare();await assert.rejects(()=>r.finishExternalLive(dbi,claim,result));await assert.rejects(()=>r.finishExternalLive(finisher,claim,result));assert.deepEqual(await compare(),before);};

  await t.test('source observation and archive function drift is refused',()=>{for(const name of ['external_live_observation','external_live_preserve_archive']){const changed=structuredClone(catalog);changed.functions.find(x=>x.name===name).definitionMd5='wrong';assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/definition drift/i);}});
  await t.test('first public live result preserves trigger revisions and approved host binding on both platforms',async()=>{for(const platform of ['youtube','twitch']){await reset();await person(20,{platform});await collab(100,20);const claim=await ready(20,{platform});calls=bytes=requestBytes=reads=writes=0;const result=await finish(claim,observed([stream('live0000020',{broadcastId:platform==='twitch'?'12345':null,hasArchive:platform==='youtube'})]));assert.equal(result.states[0].revision,'11');assert.equal(result.states[0].state,'live');assert.equal(result.states[0].next_check_at,stamp(NOW+20*M));assert.equal(result.collabs[0][platform==='twitch'?'external_twitch_stream_id':'external_youtube_stream_id'],platform+':live0000020');assert.equal(result.broadcasts[0].description,null);t.diagnostic(JSON.stringify({case:platform+'-first-live',calls,bytes,requestBytes,reads,writes}));}});
  await t.test('scheduled selection chooses earliest public start and offline result keeps event versus viewer rules',async()=>{for(const viewer of [false,true]){await reset();await person(20,{platform:'youtube'});const claim=await ready(20,{platform:'youtube'},viewer);const result=await finish(claim,observed([stream('private',{isMembersOnly:true}),stream('later',{status:'scheduled',actualStartAt:null,scheduledStartAt:new Date(NOW+H)}),stream('earliest',{status:'scheduled',actualStartAt:null,scheduledStartAt:new Date(NOW+M)})]));assert.equal(result.states[0].state,'offline');assert.equal(result.states[0].current_stream_id,'youtube:earliest');assert.equal(result.states[0].wanted_until,stamp(viewer?NOW:NOW+H));assert.equal(result.states[0].next_check_at,stamp(NOW+20*M));}});
  await t.test('empty provider evidence becomes offline and unavailable preserves prior rows with bounded failures',async()=>{for(const unavailable of [false,true]){await reset();await person(20);await broadcast(50,20,{platform_video_id:'123',actual_start_at:stamp(NOW-H)});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'123',archive_pending:true,state:'live',failures:100,checked_at:stamp(NOW-M),pending_archives:JSON.stringify([{streamId:id(50),broadcastId:'123',expiresAt:stamp(NOW)}])});const result=await finish(claim,unavailable?{unavailable:true}:observed([]));assert.equal(result.states[0].archive_pending,false);assert.equal(result.states[0].state,unavailable?'unavailable':'offline');assert.equal(result.states[0].failures,unavailable?100:0);assert.deepEqual(result.states[0].pending_archives,[]);}});
  await t.test('deferred attempts keep original state, evidence and destination while releasing with backoff',async()=>{
   for(const platform of ['twitch','youtube'])for(const prior of ['checking','live','offline','unavailable']){
    await reset();await person(20,{platform});await broadcast(50,20,{platform,actual_start_at:stamp(NOW-H)});await collab(100,20,{[platform==='twitch'?'external_twitch_stream_id':'external_youtube_stream_id']:id(50)});
    const claim=await ready(20,{platform,current_stream_id:id(50),state:prior,checked_at:stamp(NOW-M),last_attempt_at:stamp(NOW),failures:1});
    const result=await finish(claim,{deferred:true});assert.equal(result.states[0].state,prior);assert.equal(result.states[0].checked_at,stamp(NOW-M));assert.equal(result.states[0].current_stream_id,platform+':broadcast50');assert.equal(result.states[0].next_check_at,stamp(NOW+20*M));assert.equal(result.states[0].failures,2);assert.equal(result.states[0].lease_token,null);
   }
  });
  await t.test('successful result schedules thirty seconds only inside original eligible startup window',async()=>{
   for(const age of [M,10*M-30001,10*M-30000,10*M])for(const platform of ['twitch','youtube']){
    await reset();await person(20,{platform});await collab(100,20);await update('stream',{actual_start_at:stamp(NOW-age)},`id='${id(10)}'`);
    const result=await finish(await ready(20,{platform,last_attempt_at:stamp(NOW)}),observed([]));assert.equal(result.states[0].next_check_at,stamp(NOW+(age<10*M-30000?30000:20*M)));
   }
  });
  await t.test('a last attempt whose thirty-second retry passes year 9999 (PostgreSQL still represents it) is outside the startup window',async()=>{
   for(const platform of ['twitch','youtube']){
    await reset();await person(20,{platform});await collab(100,20);await update('stream',{actual_start_at:stamp(NOW-M)},`id='${id(10)}'`);
    const result=await finish(await ready(20,{platform,last_attempt_at:'9999-12-31T23:59:45.000000Z'}),observed([]));assert.equal(result.states[0].next_check_at,stamp(NOW+20*M),platform);
   }
  });
  await t.test('legacy ended evidence preserves failure backoff and current startup deadline',async()=>{
   for(const failures of [0,2])for(const age of [M,10*M]){
    await reset();await person(20);await collab(100,20);await update('stream',{actual_start_at:stamp(NOW-age)},`id='${id(10)}'`);await broadcast(50,20,{actual_start_at:stamp(NOW-H)});
    await ready(20,{current_stream_id:id(50),state:'live',checked_at:stamp(NOW-M),last_attempt_at:stamp(NOW-10000),failures,next_check_at:stamp(NOW+20*M)});
    await update('external_stream',{status:'ended',last_polled_at:stamp(NOW)},`id='${id(50)}'`);const result=await compare();assert.equal(result.states[0].next_check_at,stamp(NOW+(failures?20*M:age<10*M?20000:2*M)));
   }
  });
  await t.test('invalid claims clear only their original token and produce no observation writes',async()=>{for(const change of ['expiry','revision','account','review','control','token']){await reset();await person(20);const claim=await ready();if(change==='expiry')await update('external_streamer_live_state',{lease_until:stamp(NOW)},`external_streamer_id='${id(20)}'`);if(change==='revision')await update('external_streamer_live_state',{revision:'10'},`external_streamer_id='${id(20)}'`);if(change==='account')claim.account_key='different';if(change==='review')await update('external_streamer',{review_status:'rejected'},`id='${id(20)}'`);if(change==='control')await update('external_live_control',{enabled:false},'id=true');if(change==='token')await update('external_streamer_live_state',{lease_token:id(998)},`external_streamer_id='${id(20)}'`);const result=await finish(claim,observed([stream()]),false);assert.equal(result.broadcasts.length,0);assert.equal(result.states[0].lease_token,change==='token'?'leased':null);}});
  await t.test('observation age accepts exact60s boundary and rejects older evidence atomically',async()=>{for(const delta of [-60001,-60000,60000,60001]){await reset();await person(20);const claim=await ready();if(Math.abs(delta)>60000)await rejectBoth(claim,observed([],NOW+delta));else await finish(claim,observed([],NOW+delta));}});
  await t.test('older live starts release claim before any archive or ended mutation',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'new',actual_start_at:stamp(NOW-M)});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'123',archive_pending:true,state:'live'});const result=await finish(claim,observed([stream('old',{broadcastId:'122'})]),false);assert.equal(result.broadcasts[0].status,'live');assert.equal(result.states[0].next_check_at,stamp(NOW+2*M));assert.deepEqual(result.states[0].pending_archives,[]);});
  await t.test('Twitch restart ends throwaway A and retains its original archive work while B becomes current',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'111',actual_start_at:stamp(NOW-2*H),last_polled_at:stamp(NOW-M)});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:true,state:'live',checked_at:stamp(NOW-M)});const result=await finish(claim,observed([stream('222',{broadcastId:'222',hasArchive:false})]));assert.equal(result.states[0].current_stream_id,'twitch:222');assert.equal(result.states[0].broadcast_id,'222');assert.equal(result.states[0].pending_archives[0].broadcastId,'111');assert.equal(result.broadcasts.find(x=>x.platform_video_id==='111').expires_at,stamp(NOW));});
  await t.test('growing Twitch archive for exact live broadcast is never treated as ended',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'vod111',actual_start_at:stamp(NOW-H)});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:false,state:'live'});const result=await finish(claim,observed([stream('vod111',{broadcastId:'111'}),stream('vod111',{status:'ended',broadcastId:'111',actualEndAt:new Date(NOW)})]));assert.equal(result.broadcasts[0].status,'live');assert.equal(result.broadcasts[0].actual_end_at,null);});
  await t.test('delayed archives retarget historical bindings only for the original exact broadcast',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'111',actual_start_at:stamp(NOW-2*H),status:'ended',detected_via_stream_id:id(10)});await collab(100,20,{external_twitch_stream_id:id(50),review_status:'rejected'});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:true,state:'offline',pending_archives:JSON.stringify([{streamId:id(50),broadcastId:'111',expiresAt:stamp(NOW+H)}])});const result=await finish(claim,observed([stream('vod111',{status:'ended',broadcastId:'111',actualStartAt:new Date(NOW-2*H),actualEndAt:new Date(NOW-M)}),stream('wrong',{status:'ended',broadcastId:'999'})]));assert.equal(result.states[0].current_stream_id,'twitch:vod111');assert.equal(result.collabs[0].external_twitch_stream_id,'twitch:vod111');assert.equal(result.broadcasts.find(x=>x.platform_video_id==='vod111').detected_via_stream_id,id(10));assert.deepEqual(result.states[0].pending_archives,[]);});
  await t.test('archive collisions and missing originals preserve pending work without claiming a foreign VOD',async()=>{await reset();await person(20);await person(21);await broadcast(51,21,{platform_video_id:'foreign',status:'ended'});await broadcast(50,20,{platform_video_id:'111',status:'ended'});const claim=await ready(20,{state:'offline',pending_archives:JSON.stringify([{streamId:id(50),broadcastId:'111',expiresAt:stamp(NOW+H)},{streamId:id(59),broadcastId:'222',expiresAt:stamp(NOW+H)}])});const result=await finish(claim,observed([stream('foreign',{status:'ended',broadcastId:'111'}),stream('missing',{status:'ended',broadcastId:'222'})]));assert.equal(result.states[0].pending_archives.length,2);assert.equal(result.broadcasts.length,2);});
  await t.test('identity or newer-observation conflict rolls back all earlier archive/end work',async()=>{for(const foreign of [true,false]){await reset();await person(20);await person(21);await broadcast(50,20,{platform_video_id:'111',actual_start_at:stamp(NOW-2*H)});await broadcast(51,foreign?21:20,{platform_video_id:'collision',status:'ended',last_polled_at:stamp(NOW+M)});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:true,state:'live'});await rejectBoth(claim,observed([stream('collision',{broadcastId:'222'})]));}});
  await t.test('same-start Twitch observation preserves already matched VOD and later last-polled evidence',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'vod111',actual_start_at:stamp(NOW-H),last_polled_at:stamp(NOW+M),title:'curated'});const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',state:'live'});const result=await finish(claim,observed([stream('111',{broadcastId:'111',hasArchive:false})]));assert.equal(result.broadcasts.length,1);assert.equal(result.broadcasts[0].title,'curated');assert.equal(result.broadcasts[0].last_polled_at,stamp(NOW+M));});
  await t.test('concurrent YouTube lives choose newest without binding all siblings',async()=>{await reset();await person(20,{platform:'youtube'});await collab(100,20);const claim=await ready(20,{platform:'youtube'});const result=await finish(claim,observed([stream('old'),stream('new',{actualStartAt:new Date(NOW-M)})]));assert.equal(result.states[0].current_stream_id,'youtube:new');assert.equal(result.collabs[0].external_youtube_stream_id,null);assert.equal(result.broadcasts[0].detected_via_stream_id,null);});
  await t.test('host binding respects6h inclusive start, approval,visibility and rejection',async()=>{await reset();await person(20,{platform:'youtube'});for(let n=10;n<17;n++){if(n!==10)await insert('stream',{id:id(n),channel_id:id(1),platform:'youtube',platform_video_id:'host'+n,title:'Host',status:'live',actual_start_at:stamp(NOW-H+(n===11?6*H:n===12?6*H+1:0)),is_hidden:n===13});await collab(100+n,20,{stream_id:id(n),review_status:n===14?'rejected':'pending'});}await update('stream',{status:'ended'},`id='${id(15)}'`);await update('stream',{actual_start_at:null,scheduled_start_at:null},`id='${id(16)}'`);const result=await finish(await ready(20,{platform:'youtube'}),observed([stream()]));assert.equal(result.collabs.filter(x=>x.external_youtube_stream_id!==null).length,2);});
  await t.test('only first five independent ended observations reconcile existing rows',async()=>{await reset();await person(20,{platform:'youtube'});const records=[];for(let n=0;n<7;n++){await broadcast(50+n,20,{platform:'youtube',platform_video_id:'end'+n,status:'scheduled'});records.push(stream('end'+n,{status:'ended',actualEndAt:new Date(NOW)}));}const result=await finish(await ready(20,{platform:'youtube'}),observed(records));assert.equal(result.broadcasts.filter(x=>x.status==='ended').length,5);});
  await t.test('legacy observation preserves due refresh, rejects stale account/evidence and binds only detected host',async()=>{for(const delta of [-5*M-1,-5*M,M,M+1]){await reset();await person(20);await collab(100,20);await ready(20,{next_check_at:stamp(NOW-M)});await broadcast(50,20,{actual_start_at:stamp(NOW-H),last_polled_at:stamp(NOW+delta),detected_via_stream_id:id(10)});const result=await compare();const accepted=delta>=-5*M&&delta<=M;assert.equal(result.states[0].state,accepted?'live':'checking');assert.equal(result.states[0].next_check_at,stamp(NOW-M));}});
  await t.test('legacy pointer changes preserve old broadcast work and clear inherited broadcast identity',async()=>{await reset();await person(20);await broadcast(50,20,{actual_start_at:stamp(NOW-2*H)});await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:true,state:'live'});await broadcast(51,20,{actual_start_at:stamp(NOW-H),last_polled_at:stamp(NOW)});const result=await compare();assert.equal(result.states[0].broadcast_id,null);assert.equal(result.states[0].pending_archives[0].broadcastId,'111');});
  await t.test('archive normalization occurs before five-entry constraint and preserves newest source order',async()=>{await reset();await person(20);await ready();const work=Array.from({length:7},(_,n)=>({streamId:id(50+n),broadcastId:String(111+n),expiresAt:stamp(NOW+H)}));await update('external_streamer_live_state',{pending_archives:JSON.stringify(work)},`external_streamer_id='${id(20)}'`);const result=await compare();assert.deepEqual(result.states[0].pending_archives.map(x=>x.broadcastId),['113','114','115','116','117']);await update('external_live_control',{enabled:false},'id=true');await update('external_streamer_live_state',{account_key:'replaced',pending_archives:JSON.stringify(work)},`external_streamer_id='${id(20)}'`);assert.deepEqual((await compare()).states[0].pending_archives,[]);});
  await t.test('terminal archive expiry is retained across unavailable updates and bigint overflow rolls back',async()=>{await reset();await person(20);await broadcast(50,20);const claim=await ready(20,{current_stream_id:id(50),broadcast_id:'111',archive_pending:true,revision:'9223372036854775807',pending_archives:JSON.stringify([{streamId:id(50),broadcastId:'111',expiresAt:stamp(NOW)}])});await rejectBoth(claim,{unavailable:true});});

  await t.test('five simultaneous archive recoveries retain iteration order and historical owners',async()=>{await reset();await person(20);const work=[],records=[];for(let n=0;n<5;n++){await broadcast(50+n,20,{platform_video_id:'original'+n,status:'ended',actual_start_at:stamp(NOW-(n+1)*H)});work.push({streamId:id(50+n),broadcastId:String(111+n),expiresAt:stamp(NOW+H)});records.push(stream('archive'+n,{status:'ended',broadcastId:String(111+n),actualStartAt:new Date(NOW-(n+1)*H),actualEndAt:new Date(NOW-M)}));}const claim=await ready(20,{state:'offline',pending_archives:JSON.stringify(work)});calls=bytes=requestBytes=reads=writes=0;const result=await finish(claim,observed(records));assert.deepEqual(result.states[0].pending_archives,[]);assert.equal(result.broadcasts.length,10);t.diagnostic(JSON.stringify({case:'five-archives',calls,bytes,requestBytes,reads,writes}));});
  await t.test('a sixth captured broadcast keeps newest five without renewing original retry expiries',async()=>{await reset();await person(20);await broadcast(50,20,{actual_start_at:stamp(NOW-2*H)});await broadcast(51,20,{actual_start_at:stamp(NOW-H)});const work=Array.from({length:5},(_,n)=>({streamId:id(60+n),broadcastId:String(111+n),expiresAt:stamp(NOW+(n+1)*H)}));await ready(20,{state:'live',current_stream_id:id(50),archive_pending:true,broadcast_id:'200',pending_archives:JSON.stringify(work)});await update('external_streamer_live_state',{current_stream_id:id(51)},`external_streamer_id='${id(20)}'`);const result=await compare();assert.deepEqual(result.states[0].pending_archives.map(x=>x.broadcastId),['112','113','114','115','200']);assert.equal(result.states[0].pending_archives[0].expiresAt,stamp(NOW+2*H));});
  await t.test('archive byte constraint includes PostgreSQL JSON spacing and decoded Unicode bytes',async()=>{await reset();await person(20);await ready();const base={streamId:id(50),broadcastId:'111',expiresAt:stamp(NOW+H),extra:'字\\"\n'};const size=async value=>(await pg.query('SELECT octet_length($1::jsonb::text) AS n',[JSON.stringify(value)])).rows[0].n;const first=await size([base]);base.extra+='x'.repeat(1024-first);assert.equal(await size([base]),1024);await update('external_streamer_live_state',{pending_archives:JSON.stringify([base])},`external_streamer_id='${id(20)}'`);await compare();const value=JSON.stringify([{...base,extra:base.extra+'x'}]);await assert.rejects(()=>pg.query('UPDATE external_streamer_live_state SET pending_archives=$1 WHERE external_streamer_id=$2',[value,id(20)]),/check/i);await assert.rejects(()=>d1.prepare('UPDATE public__external_streamer_live_state SET pending_archives=? WHERE external_streamer_id=?').bind(value,id(20)).run(),/bound/i);await compare();});
  await t.test('fresh legacy evidence cannot replace a newer broadcast start or bypass an account mismatch',async()=>{for(const kind of ['start','checked','account','disabled','unapproved','expired']){await reset();await person(20);await broadcast(50,20,{actual_start_at:stamp(NOW-M)});await ready(20,{state:'live',current_stream_id:id(50),checked_at:kind==='checked'?stamp(NOW+M):null,account_key:kind==='account'?'other':'1020'});if(kind==='disabled')await update('external_live_control',{enabled:false},'id=true');if(kind==='unapproved')await update('external_streamer',{review_status:'pending'},`id='${id(20)}'`);await broadcast(51,20,{actual_start_at:stamp(kind==='start'?NOW-H:NOW),last_polled_at:stamp(NOW),expires_at:stamp(kind==='expired'?NOW:NOW+H)});const result=await compare();assert.equal(result.states[0].current_stream_id,'twitch:broadcast50');}});
  await t.test('unrelated legacy field changes do not synthesize an observation',async()=>{await reset();await person(20);await broadcast(50,20,{actual_start_at:stamp(NOW-H),last_polled_at:stamp(NOW)});await ready();await update('external_stream',{title:'changed'},`id='${id(50)}'`);const result=await compare();assert.equal(result.states[0].state,'checking');assert.equal(result.states[0].current_stream_id,null);});
  await t.test('caller mutation after dispatch cannot change the captured completion',async()=>{await reset();await person(20);const claim=await ready(),result=observed([stream('original')]);await r.finishExternalLive(dbi,claim,structuredClone(result));const pending=r.finishExternalLive(finisher,claim,result);claim.account_key='changed';result.streams[0].platformVideoId='mutated';result.streams[0].actualStartAt.setTime(NOW);result.observedAt.setTime(0);assert.equal(await pending,true);assert.equal((await compare()).states[0].current_stream_id,'twitch:original');});
  await t.test('oversized completion fails before any native dispatch and preserves the lease',async()=>{await reset();await person(20);const claim=await ready();const before=await snapshot(true);calls=0;await assert.rejects(()=>r.finishExternalLive(finisher,claim,observed(Array.from({length:201},()=>stream()))),/bound/i);await assert.rejects(()=>r.finishExternalLive(finisher,claim,observed([stream('large',{thumbnailUrl:'x'.repeat(262144)})])),/bound/i);assert.equal(calls,0);assert.deepEqual(await snapshot(true),before);});

  await t.test('native stale-start decisions use the same millisecond Date projection as the actual helper',async()=>{await reset();await person(20);await broadcast(50,20,{platform_video_id:'old',actual_start_at:stamp(NOW-H).replace('000000Z','000001Z')});const claim=await ready(20,{state:'live',current_stream_id:id(50),broadcast_id:null,archive_pending:false});const result=await finish(claim,observed([stream('new',{broadcastId:'222'})]));assert.equal(result.broadcasts.find(x=>x.platform_video_id==='old').status,'live');});
  await t.test('SQL archive expiry retains microseconds while JavaScript resolver expiry uses milliseconds',async()=>{await reset();await person(20);await broadcast(50,20);const work=[{streamId:id(50),broadcastId:'111',expiresAt:stamp(NOW).replace('000000Z','000600Z')}];await ready(20,{pending_archives:JSON.stringify(work)});await update('external_streamer_live_state',{state:'offline'},`external_streamer_id='${id(20)}'`);assert.equal((await compare()).states[0].pending_archives.length,1);const claim=await ready(20,{pending_archives:JSON.stringify(work)});assert.deepEqual((await finish(claim,observed([]))).states[0].pending_archives,[]);});
  await t.test('a completion without archives avoids empty per-archive bookkeeping writes',async()=>{await reset();await person(20);const claim=await ready();calls=bytes=requestBytes=reads=writes=0;await r.finishExternalLive(finisher,claim,observed([stream()]));assert.ok(writes<=25,`empty archive bookkeeping: ${writes} writes`);});

  await t.test('archive byte bound counts exact JSON numeric decimal text without IEEE754 truncation',async()=>{for(const numeric of ['0','-0.00','1.230e2','1e-20','1e20','123456789012345678901234567890','1e1000','1e-1000','-0e+1000']){await reset();await person(20);await ready();const make=padding=>'[{"streamId":"'+id(50)+'","broadcastId":"111","expiresAt":"'+stamp(NOW+H)+'","extra":'+numeric+',"pad":"'+'x'.repeat(padding)+'"}]';const size=(await pg.query('SELECT octet_length($1::jsonb::text) AS n',[make(0)])).rows[0].n;for(const over of size>1024?[true]:[false,true]){const value=make(Math.max(0,1024-size)+(over?1:0));const pgRun=()=>pg.query('UPDATE external_streamer_live_state SET pending_archives=$1 WHERE external_streamer_id=$2',[value,id(20)]);const d1Run=()=>d1.prepare('UPDATE public__external_streamer_live_state SET pending_archives=? WHERE external_streamer_id=?').bind(value,id(20)).run();if(over){await assert.rejects(pgRun,/check/i,numeric);await assert.rejects(d1Run,/bound/i,numeric);}else{await pgRun();await d1Run();}}}});

  const history=async count=>{
   await pg.query(`INSERT INTO stream_collaborator(id,stream_id,raw_name,external_streamer_id,confidence,source,review_status) SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'history'||n,$2,1,'regex','pending' FROM generate_series(2000,2000+$3-1)n`,[id(10),id(20),count]);
   await d1.prepare(`WITH RECURSIVE n(i) AS(SELECT 2000 UNION ALL SELECT i+1 FROM n WHERE i<2000+?-1) INSERT INTO public__stream_collaborator(id,stream_id,raw_name,external_streamer_id,confidence,source,review_status) SELECT '00000000-0000-4000-8000-'||printf('%012d',i),?,'history'||i,?,1,'regex','pending' FROM n`).bind(count,id(10),id(20)).run();
  };
  await t.test('unrelated historical collaborations do not exhaust the current completion mutation bound',async()=>{await reset();await person(20);await update('stream',{status:'ended'},`id='${id(10)}'`);await history(513);const claim=await ready();const result=await finish(claim,observed([stream()]));assert.equal(result.states[0].state,'live');assert.equal(result.collabs.filter(x=>x.external_twitch_stream_id!==null).length,0);});
  await t.test('more than512 candidate binding updates abort the whole completion with no partial state',async()=>{await reset();await person(20);await history(513);const claim=await ready(),before=await snapshot(true);await assert.rejects(()=>r.finishExternalLive(finisher,claim,observed([stream()])),/relationship bound/i);assert.deepEqual(await snapshot(true),before);});

  await t.test('legacy host time window and event retry deadline preserve microseconds without rounding carry',async()=>{await reset();await person(20);await update('stream',{actual_start_at:stamp(NOW-7*H)},`id='${id(10)}'`);await collab(100,20);await ready();await broadcast(50,20,{actual_start_at:stamp(NOW-H).replace('000000Z','000001Z'),last_polled_at:stamp(NOW),detected_via_stream_id:id(10)});assert.equal((await compare()).collabs[0].external_twitch_stream_id,null);await ready(20,{next_check_at:stamp(NOW+H),last_attempt_at:stamp(NOW-M).replace('000000Z','999999Z')});await r.requestExternalLive(dbi,id(20));await r.requestExternalLive(queue,id(20));assert.equal((await compare()).states[0].next_check_at,stamp(NOW+M).replace('000000Z','999999Z'));});

  await t.test('account replacement clears arbitrary JSON before the source archive shape constraint',async()=>{for(const payload of ['null','{}','1','"unused"']){await reset();await person(20);await ready();await update('external_streamer_live_state',{account_key:'replacement',pending_archives:payload},`external_streamer_id='${id(20)}'`);assert.deepEqual((await compare()).states[0].pending_archives,[]);await assert.rejects(()=>pg.query('UPDATE external_streamer_live_state SET pending_archives=$1 WHERE external_streamer_id=$2',[payload,id(20)]));await assert.rejects(()=>d1.prepare('UPDATE public__external_streamer_live_state SET pending_archives=? WHERE external_streamer_id=?').bind(payload,id(20)).run());await compare();}});
  // Migration 0118 with the actual worker transactions: the source hint, the
  // scheduled opener behind the worker's own wrapper (openScheduledCupWindows)
  // and 0117's BEFORE UPDATE cadence trigger with 0118's three-minute body,
  // against the native commands and trigger.
  // NOW is 23:30 JST on 2026-09-28; the default window runs 23:14-23:59 JST.
  const YT='UC'+'0'.repeat(20)+'20',W=stamp(NOW+29*M),DAY='2026-09-28';
  const yt=n=>'UC'+String(n).padStart(22,'0');
  const cupWindow=(opens=NOW-16*M,closes=NOW+29*M,day=DAY)=>insert('external_live_cup_schedule',{day,opens_at:stamp(opens),closes_at:stamp(closes)});
  const listed=async(...ns)=>{for(const n of ns)await insert('external_live_cup_account',{external_streamer_id:id(n)});};
  const viewer=async()=>{await pg.query("SELECT request_external_live($1::uuid,'youtube')",[id(20)]);await queue.requestViewer(id(20),'youtube');return compare();};
  /** The source hint and the native command on equal state. */
  const cupGrant=async(expected,n=20)=>{
   const p=(await pg.query("SELECT request_external_live_cup_start($1::uuid,'youtube',string_to_array('host',','),'CR\\s?CUP') AS early",[id(n)])).rows[0].early;
   const d=await r.d1.createD1ExternalLiveCupStart(binding).request({person:id(n),valid:true,viewer:false});
   assert.equal(d,p);assert.equal(p,expected);return compare();
  };
  /** The worker's opener: the shared wrapper on both backends, the same answer and the same rows. */
  const openBoth=async expected=>{const p=await r.openScheduledCupWindows(dbi),d=await r.openScheduledCupWindows(r.d1.createD1ExternalLiveCupWindows(binding));assert.deepEqual(d,p);assert.deepEqual(p,expected);return compare();};
  const claimBoth=async()=>{const p=await r.claimExternalLive(dbi,'youtube'),d=await r.claimExternalLive(queue,'youtube');assert.deepEqual(d.map(c=>[c.external_streamer_id,c.viewer_only]),p.map(c=>[c.external_streamer_id,c.viewer_only]));await compare();return[p,d];};
  const finishBoth=async([p,d],result)=>{assert.equal(await r.finishExternalLive(finisher,d[0],result),await r.finishExternalLive(dbi,p[0],result));return compare();};
  const schedule=row=>[row.next_check_at,row.wanted_until,row.event_until,row.cup_window_until,row.cup_window_day,row.state,row.failures];

  await t.test('cup-start (0118): an in-flight viewer claim finishing after the grant keeps the window demand and the three-minute event cadence',async()=>{
   await reset();await person(20,{platform:'youtube',platform_channel_id:YT});await listed(20);await cupWindow();
   await viewer();const inflight=await claimBoth();assert.equal(inflight[0][0].viewer_only,true);
   await clockAt(NOW+30000);const leased=(await cupGrant('opened')).states[0];
   assert.deepEqual(schedule(leased),[stamp(NOW),W,W,W,DAY,'checking',0],'a leased row receives the day and the demand, never a new deadline');
   await clockAt(NOW+M);const done=(await finishBoth(inflight,observed([]))).states[0];
   assert.deepEqual(schedule(done),[stamp(NOW+3*M),W,W,W,DAY,'offline',0],'the viewer finish cut wanted_until; the window restored it');
   await clockAt(NOW+3*M);const next=await claimBoth();assert.equal(next[0][0].viewer_only,false,'the next check is on the event lane');
  });

  // Rows created by a write (a broadcast, a collaborator) are created at NOW: the
  // native schema's column defaults are frozen at NOW in this harness.
  await t.test('cup-start (0118): checks return every three minutes inside the window, stop once found live, and leave a failure backoff alone',async()=>{
   const T=NOW-9*M,END=stamp(NOW+23*M);
   await reset();await person(20,{platform:'youtube',platform_channel_id:YT});await listed(20);await cupWindow(NOW-22*M,NOW+23*M);
   await clockAt(T);assert.deepEqual(schedule((await cupGrant('opened')).states[0]),[stamp(T),END,END,END,DAY,'checking',0]);
   for(let turn=0;turn<3;turn++){await clockAt(T+turn*3*M);const claims=await claimBoth();assert.equal(claims[0].length,1);assert.equal(claims[0][0].viewer_only,false);await clockAt(T+turn*3*M+10000);assert.equal((await finishBoth(claims,observed([]))).states[0].next_check_at,stamp(T+(turn+1)*3*M));}
   // Found live: the writer's twenty minutes stand and a replay reports live.
   await clockAt(NOW);let claims=await claimBoth();
   const live=(await finishBoth(claims,observed([stream('live0000020',{actualStartAt:new Date(NOW-M)})]))).states[0];assert.deepEqual([live.state,live.next_check_at],['live',stamp(NOW+20*M)]);
   await cupGrant('live');
   // Live evidence exactly twenty minutes old is not fresh: due again inside the window.
   await clockAt(NOW+21*M);await update('external_streamer_live_state',{next_check_at:stamp(NOW+H),checked_at:stamp(NOW+M)},`external_streamer_id='${id(20)}'`);
   assert.equal((await compare()).states[0].next_check_at,stamp(NOW+21*M));
   // A provider failure inside the window keeps its own backoff.
   claims=await claimBoth();const failed=(await finishBoth(claims,{unavailable:true})).states[0];assert.deepEqual([failed.failures,failed.state,failed.next_check_at],[1,'unavailable',stamp(NOW+41*M)]);
   // The three-minute candidate would land after the window's end: the writer's deadline stands, and past the window it is the writer's again.
   await update('external_streamer_live_state',{failures:0,next_check_at:END,wanted_until:stamp(NOW+H)},`external_streamer_id='${id(20)}'`);assert.equal((await compare()).states[0].next_check_at,END);
   await clockAt(NOW+23*M);claims=await claimBoth();assert.equal((await finishBoth(claims,observed([]))).states[0].next_check_at,stamp(NOW+43*M));
  });

  await t.test('cup-start (0118): event requests and the thirty-second collaborator start window keep their own, earlier deadlines inside a window',async()=>{
   await reset();await person(20,{platform:'youtube',platform_channel_id:YT});await listed(20);await cupWindow();await cupGrant('opened');
   await r.requestExternalLive(dbi,id(20));await r.requestExternalLive(queue,id(20));await compare();
   await insert('stream',{id:id(30),channel_id:id(1),platform:'youtube',platform_video_id:'cupstart030',title:'CR CUP day 1',status:'live',actual_start_at:stamp(NOW-M)});
   await collab(100,20,{stream_id:id(30)});const tagged=await compare();assert.equal(tagged.states[0].event_until,stamp(NOW+H));
   const claims=await claimBoth();await clockAt(NOW+20000);assert.equal((await finishBoth(claims,observed([]))).states[0].next_check_at,stamp(NOW+30000),'the 0101 thirty-second start window is earlier than the three-minute candidate');
  });

  await t.test('open_external_live_cup_windows (0118) through the worker\'s wrapper: listed YouTube accounts only, inside the window only, once per JST day, with the hint\'s invariants',async()=>{
   await reset();
   for(const n of [20,21,22,23,24,25,28,29])await person(n,{platform:'youtube',platform_channel_id:yt(n)});
   // 25 is not listed, 26 has only a Twitch account and 27 is not approved.
   await person(26);await person(27,{platform:'youtube',platform_channel_id:yt(27),review_status:'pending'});
   // external_live_accounts' YouTube row: a secondary account (30), a handle when the channel id is empty (31); none
   // for a primary YouTube identity without either (32) or for a secondary account when the primary platform is
   // unknown (33).
   await person(30,{secondary_platform:'youtube',secondary_channel_id:yt(30)});await person(31,{platform:'youtube',platform_channel_id:'',platform_handle:'@h31'});
   await person(32,{platform:'youtube',platform_channel_id:null,platform_handle:null});await person(33,{platform:null,secondary_platform:'youtube',secondary_channel_id:yt(33)});
   await listed(20,21,22,23,24,26,27,28,29,30,31,32,33);
   const yts=(n,extra)=>state(n,{platform:'youtube',account_key:yt(n),wanted_until:stamp(NOW-H),...extra});
   await yts(21,{state:'offline',checked_at:stamp(NOW-H),last_attempt_at:stamp(NOW-M),next_check_at:stamp(NOW+20*M),event_until:stamp(NOW+2*H)});
   await yts(22,{state:'live',checked_at:stamp(NOW),next_check_at:stamp(NOW+20*M)});
   await yts(23,{lease_token:id(999),lease_until:stamp(NOW+3*M),last_attempt_at:stamp(NOW),next_check_at:stamp(NOW+20*M)});
   await yts(24,{account_key:'UCreplacedAccount'});await yts(25);
   await yts(28,{failures:2,last_attempt_at:stamp(NOW-H),next_check_at:stamp(NOW+20*M)});
   await yts(29,{cup_window_day:'2026-09-29',cup_window_until:stamp(NOW-H)});
   const before=(await compare()).states,was=n=>before.find(x=>x.external_streamer_id===id(n));
   // No window at all; a window that opens in a minute, and a millisecond before it opens; a disabled control inside it.
   await openBoth({granted:0,open:false});
   await cupWindow(NOW+M,NOW+46*M);await openBoth({granted:0,open:false});
   await clockAt(NOW+M-1);await openBoth({granted:0,open:false});
   await clockAt(NOW+M);await update('external_live_control',{enabled:false},'id=true');assert.deepEqual((await openBoth({granted:0,open:true})).states,before,'disabled: nothing granted, but a window is open');
   await update('external_live_control',{enabled:true},'id=true');
   const opened=(await openBoth({granted:6,open:true})).states,row=n=>opened.find(x=>x.external_streamer_id===id(n)),E=stamp(NOW+46*M);
   assert.deepEqual(schedule(row(20)),[stamp(NOW+M),E,E,E,DAY,'checking',0],'a listed account without a row: created, due now, demand and window to the end');
   assert.deepEqual(schedule(row(21)),[stamp(NOW+2*M),E,stamp(NOW+2*H),E,DAY,'offline',0],'three minutes after the last attempt; larger event demand stays');
   assert.deepEqual(row(22),was(22),'fresh live evidence: skipped, no day recorded');
   assert.deepEqual(schedule(row(23)),[stamp(NOW+20*M),E,E,E,DAY,'checking',0],'leased: the day and the demand, never the deadline');
   assert.deepEqual(schedule(row(28)),[stamp(NOW+20*M),E,E,E,DAY,'checking',2],'backing off: the day and the demand, never the deadline');
   for(const n of [24,25,29])assert.deepEqual(row(n),was(n),'never granted: '+n);
   for(const [n,key] of [[30,yt(30)],[31,'@h31']])assert.deepEqual([row(n).account_key,...schedule(row(n))],[key,stamp(NOW+M),E,E,E,DAY,'checking',0],'account '+n);
   assert.equal(opened.length,before.length+3,'only the listed accounts with a YouTube account and no row were created');
   // A replay inside the window changes nothing; live evidence that has aged is granted on a later call.
   await openBoth({granted:0,open:true});
   await clockAt(NOW+20*M-1);await openBoth({granted:0,open:true});
   await clockAt(NOW+20*M);assert.deepEqual(schedule((await openBoth({granted:1,open:true})).states.find(x=>x.external_streamer_id===id(22))),[stamp(NOW+20*M),E,E,E,DAY,'live',0]);
   // At the window's end nothing is open; the next JST day's window grants every account again except the one already holding that day.
   await clockAt(NOW+46*M);await openBoth({granted:0,open:false});
   await cupWindow(Date.parse('2026-09-28T15:20:00Z'),Date.parse('2026-09-28T16:05:00Z'),'2026-09-29');
   await clockAt(Date.parse('2026-09-28T15:20:00Z'));const next=(await openBoth({granted:7,open:true})).states;
   assert.deepEqual(next.filter(x=>x.cup_window_day==='2026-09-29').map(x=>x.external_streamer_id).sort(),[20,21,22,23,28,29,30,31].map(id).sort());
   assert.equal(next.find(x=>x.external_streamer_id===id(29)).cup_window_until,stamp(NOW-H),'the day it already held is not granted again');
   // Overlapping windows: the earliest-opening one decides, and the later day's follows once it has ended.
   await reset();await person(20,{platform:'youtube',platform_channel_id:YT});await listed(20);
   await cupWindow(Date.parse('2026-09-28T14:50:00Z'),Date.parse('2026-09-28T15:35:00Z'),'2026-09-28');
   await cupWindow(Date.parse('2026-09-28T15:00:00Z'),Date.parse('2026-09-28T15:45:00Z'),'2026-09-29');
   await clockAt(Date.parse('2026-09-28T15:10:00Z'));const first=(await openBoth({granted:1,open:true})).states[0];
   assert.deepEqual([first.cup_window_day,first.cup_window_until],['2026-09-28','2026-09-28T15:35:00.000000Z']);
   await openBoth({granted:0,open:true});
   await clockAt(Date.parse('2026-09-28T15:35:00Z'));const second=(await openBoth({granted:1,open:true})).states[0];
   assert.deepEqual([second.cup_window_day,second.cup_window_until],['2026-09-29','2026-09-28T15:45:00.000000Z']);
  });

  await t.test('the opener among 5,000 other queue rows and 5,000 scheduled days reads the listed accounts and two schedule keys, not the tables',async()=>{
   await reset();const N=5000,ns=`WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<${N})`;
   for(let n=20;n<45;n++)await person(n,{platform:'youtube',platform_channel_id:yt(n)});
   await listed(...Array.from({length:25},(_,i)=>20+i));
   await pg.query(`INSERT INTO external_streamer(id,raw_name,platform,platform_channel_id,review_status)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk'||n,'youtube','UCb'||lpad(n::text,21,'0'),'approved' FROM generate_series(1,${N})n`);
   await pg.query(`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,next_check_at,wanted_until)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'youtube','UCb'||lpad(n::text,21,'0'),$1,$1 FROM generate_series(1,${N})n`,[stamp(NOW+H)]);
   await pg.query(`INSERT INTO external_live_cup_schedule(day,opens_at,closes_at)SELECT d,(d+time '11:00')::timestamp AT TIME ZONE 'UTC',(d+time '11:45')::timestamp AT TIME ZONE 'UTC' FROM(SELECT '2026-09-27'::date-n AS d FROM generate_series(0,${N-1})n)x`);
   await d1.prepare(`${ns}INSERT INTO public__external_streamer(id,raw_name,platform,platform_channel_id,review_status)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'bulk'||n,'youtube','UCb'||printf('%021d',n),'approved' FROM ns`).run();
   await d1.prepare(`${ns}INSERT INTO public__external_streamer_live_state(external_streamer_id,platform,account_key,next_check_at,wanted_until)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'youtube','UCb'||printf('%021d',n),?1,?1 FROM ns`).bind(stamp(NOW+H)).run();
   await d1.prepare(`${ns}INSERT INTO public__external_live_cup_schedule(day,opens_at,closes_at)SELECT date('2026-09-27','-'||(n-1)||' days'),date('2026-09-27','-'||(n-1)||' days')||'T11:00:00.000000Z',date('2026-09-27','-'||(n-1)||' days')||'T11:45:00.000000Z' FROM ns`).run();
   await cupWindow();const before=await compare();
   const measure=async expected=>{calls=reads=writes=0;const after=await openBoth(expected);const cost={calls,rows_read:reads,rows_written:writes};return{after,cost};};
   const first=await measure({granted:25,open:true});assert.equal(first.after.states.length,before.states.length+25);
   const replay=await measure({granted:0,open:true});
   await clockAt(NOW+29*M);const closed=await measure({granted:0,open:false});
   t.diagnostic(JSON.stringify({case:'opener among 5000 queue rows and 5000 scheduled days, 25 listed',first:first.cost,replay:replay.cost,outside:closed.cost}));
   // Per call: the 25 listed accounts by key (a few rows each, and their writes' indexes), never the 10,000 other rows.
   assert.ok(first.cost.rows_read<=1500,'opener rows read '+first.cost.rows_read);assert.ok(replay.cost.rows_read<=500,'replay rows read '+replay.cost.rows_read);
   assert.ok(closed.cost.rows_read<=100,'outside a window rows read '+closed.cost.rows_read);
   // The YouTube pass calls the opener every 30 seconds (2,880 calls a day), so its
   // recurring D1 cost is one round trip and a handful of writes outside a window
   // (all on the command row: its insert, the trigger's update, the final update
   // and the delete); scripts/d1-migration/README.md prices the day from these.
   for(const [name,cost] of Object.entries({first:first.cost,replay:replay.cost,outside:closed.cost}))assert.equal(cost.calls,1,name+' round trips');
   assert.ok(first.cost.rows_written<=200,'opener rows written '+first.cost.rows_written);assert.ok(replay.cost.rows_written<=8,'replay rows written '+replay.cost.rows_written);
   assert.ok(closed.cost.rows_written<=4,'outside a window rows written '+closed.cost.rows_written);
  });

  await t.test('the opener and the hint grant the same window: whichever runs first, the other replays it unchanged',async()=>{
   for(const order of ['opener','hint']){
    await reset();await person(20,{platform:'youtube',platform_channel_id:YT});await listed(20);await cupWindow();
    if(order==='opener'){const opened=await openBoth({granted:1,open:true});assert.deepEqual(await cupGrant('opened'),opened);}
    else{const granted=await cupGrant('opened');assert.deepEqual(await openBoth({granted:0,open:true}),granted);}
   }
  });

  await t.test('releaseExternalLive (#1363) hands back exactly the given leases; a repeated or replaced token releases nothing, and the cadence acts as on any write',async()=>{
   await reset();for(const n of [20,21,22])await person(n,{platform:'youtube',platform_channel_id:yt(n)});
   await listed(20);await cupWindow();await cupGrant('opened');
   for(const n of [21,22])await state(n,{platform:'youtube',account_key:yt(n),next_check_at:stamp(NOW-M),event_until:stamp(NOW+H)});
   const byId=list=>[...list].sort((a,b)=>a.external_streamer_id.localeCompare(b.external_streamer_id));
   const claimSorted=async()=>{const p=byId(await r.claimExternalLive(dbi,'youtube')),d=byId(await r.claimExternalLive(queue,'youtube'));assert.deepEqual(d.map(c=>c.external_streamer_id),p.map(c=>c.external_streamer_id));await compare();return[p,d];};
   const release=async(pick,[p,d],expected)=>{const a=await r.releaseExternalLive(dbi,pick(p)),b=await r.releaseExternalLive(finisher,pick(d));assert.equal(b,a);assert.equal(a,expected);return(await compare()).states;};
   const leases=rows=>rows.map(x=>[x.lease_token,x.lease_until,x.next_check_at]);
   await clockAt(NOW+10000);const first=await claimSorted();assert.equal(first[0].length,3);
   const notLast=c=>c.filter(x=>x.external_streamer_id!==id(22));
   let rows=await release(notLast,first,2);
   assert.deepEqual(leases(rows),[[null,null,stamp(NOW)],[null,null,stamp(NOW-M)],['leased',stamp(NOW+10000+3*M),stamp(NOW-M)]],'released rows stay due with the deadline they had');
   assert.deepEqual(await release(notLast,first,0),rows,'a repeated release finds none of its leases');
   // Claimed again under new tokens: the old claims release nothing, the new ones their own.
   const second=await claimSorted();assert.equal(second[0].length,2);
   await release(notLast,first,0);rows=await release(c=>c,second,2);
   assert.equal(rows.find(x=>x.external_streamer_id===id(22)).lease_token,'leased','a claim not handed back keeps its lease until it expires');
   // Nothing to release sends nothing; a list beyond the native bound is refused before any batch (the source would release it).
   calls=0;assert.equal(await r.releaseExternalLive(finisher,[]),0);assert.equal(calls,0);
   await assert.rejects(r.releaseExternalLive(finisher,Array.from({length:33},()=>first[1][2])),/bound/);assert.equal(calls,0);
  });

  await t.test('late final fence rolls back and uncertain acknowledgements never retry',async()=>{await reset();await person(20);let claim=await ready();let before=await snapshot(true);late=true;await assert.rejects(()=>r.finishExternalLive(finisher,claim,observed([stream()])),/expired/i);assert.deepEqual(await snapshot(true),before);late=false;for(const mode of ['loss','malformed']){await reset();await person(20);claim=await ready();calls=0;if(mode==='loss')loss=true;else malformed=true;await assert.rejects(()=>r.finishExternalLive(finisher,claim,observed([stream()])),/acknowledgement|receipt/i);assert.equal(calls,1);assert.equal((await snapshot(true)).states[0].state,'live');}});
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
