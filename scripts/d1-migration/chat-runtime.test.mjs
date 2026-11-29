import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const sources=Object.fromEntries(Object.entries({ingest:'b2f27cd8989c25232e77586c6429f5bacf9160633a5254fdde0eda75ba3161cd',persistence:'70374b261acaba1162d469f4856057913316eb90282c89f21ebbc36dfd8051c0','roster-cache':'679aa94916ba409802e1ceae5f8fb3be192632f19e779baa9f2b266c1769b6bc',pool:'3252beb74f58629f9381ed71703ddba2b859f7aa76494aac5bbd6c9ed2f273d0','freechat-sweep':'84865d7fdd686bc9227af1cbeabd51fa00d9e4a2896128bcd91b5b1861e52f71',runner:'5563322a1a9cff493752b74b50ecbadd0fb82804fe9ad8bb3df2cd6840705d89'}).map(([name,sha])=>{
 const text=readFileSync(new URL('./fixtures/chat-'+name+'-source.ts',import.meta.url),'utf8');assert.equal(createHash('sha256').update(text).digest('hex'),sha);return[name,text];
}));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)",id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const snap=(n,last=new Date(NOW))=>({aggregate:{totalMessagesSeen:n,uniqueChattersSeen:Math.min(n,3),peakMessagesPerMinute:n,scTotalsByCurrency:{JPY:45000000000}},lastEventTs:last});
const event=(n,extra={})=>({streamId:id(1001),actionId:'action-'+n,eventType:'owner_message',authorChannelId:'UCtalent1',authorDisplayName:'藍沢 エマ',message:'こんにちは 🥞',tsEmitted:new Date(NOW),rawJson:{v:1,message:[{text:'こんにちは 🥞'}]},...extra});
const photo={thumbnails:[{url:'https://example.invalid/avatar.png'}]};
const message=(n,author='UCtalent1',badge)=>({addChatItemAction:{item:{liveChatTextMessageRenderer:{id:'message-'+n,timestampUsec:String((NOW+n)*1000),authorExternalChannelId:author,authorName:{simpleText:'Chatter'},authorPhoto:photo,message:{runs:[{text:'hello '+n}]},contextMenuEndpoint:{liveChatItemContextMenuEndpoint:{params:'fixture'}},...(badge?{authorBadges:[{liveChatAuthorBadgeRenderer:badge}]}:{})}}}});
const page=actions=>({continuationContents:{liveChatContinuation:{continuations:[{playerSeekContinuationData:{continuation:"end"}}],actions}}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('actual native chat pool, freechat sweep and reconcile runner',async t=>{
 const f=globalThis.__chatRuntime={now:NOW,db:null,allowPg:false,pgCalls:0,logs:[],captures:[],requests:[],post:null,sleeps:[],sleeper:null,enabled:'true',pgBefore:null,pgSelections:[]};
 const dir=mkdtempSync(tmpdir()+'/d1-chat-runtime-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {createD1ChatStore} from './apps/worker/src/lib/chat/d1-store.ts';",
   "export {ingestStream,persistEvents} from './apps/worker/src/lib/chat/ingest.ts';",
   "export {RosterCache} from './apps/worker/src/lib/chat/roster-cache.ts';",
   "export {createChatFlusher} from './apps/worker/src/lib/chat/flush.ts';",
   "export {ingestStream as sourceIngest,persistEvents as sourcePersist} from 'original-chat-ingest';",
   "export {chatFlushStatement as sourceFlush} from 'original-chat-persistence';",
   "export {RosterCache as SourceRoster} from 'original-chat-roster-cache';",
   "export {ChatIngestPool} from './apps/worker/src/lib/chat/pool.ts';",
   "export {createFreechatSweep} from './apps/worker/src/lib/chat/freechat-sweep.ts';",
   "export {runChatReconcileLoop} from './apps/worker/src/lib/chat/runner.ts';",
   "export {ChatIngestPool as SourcePool} from 'original-chat-pool';",
   "export {createFreechatSweep as sourceSweep} from 'original-chat-freechat-sweep';",
   "export {PgDialect} from 'drizzle-orm/pg-core';",
   "export {Masterchat} from 'masterchat';export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],define:{'process.env.CHAT_ITERATE_RETRY_BASE_MS':'"0"','process.env.ENABLE_CHAT_INGEST':'globalThis.__chatRuntime.enabled'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__chatRuntime.now]));}static now(){return globalThis.__chatRuntime.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},
   plugins:[{name:'offline-chat',setup(b){
    b.onResolve({filter:/^original-chat-/},a=>({path:a.path.replace('original-chat-',''),namespace:'oracle'}));
    b.onResolve({filter:/^\.\/(?:persistence|roster-cache|ingest|pool|freechat-sweep|runner)$/},a=>a.namespace==='oracle'?{path:a.path.slice(2),namespace:'oracle'}:undefined);
    b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:sources[a.path],loader:'ts',resolveDir:root+'apps/worker/src/lib/chat'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log|sentry)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.replace(/^.*\//,''),namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__chatRuntime;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":a.path==='sentry'?"export function captureWorkerError(msg,err,fields,fingerprint){globalThis.__chatRuntime.captures.push({msg,err,fields,fingerprint});}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__chatRuntime.logs.push({k,a})]));export async function sleep(ms,signal){globalThis.__chatRuntime.sleeps.push(ms);await globalThis.__chatRuntime.sleeper?.(ms,signal);}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  r.Masterchat.prototype.post=async function(url,body){f.requests.push({url,video:this.videoId,channel:this.channelId});return f.post(this,url,body);};
  r.Masterchat.prototype.get=async()=>{throw Error('Unexpected watch metadata HTTP');};
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'chat-storage',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'chat-storage-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'")).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','channel_platform_link','stream','chat_event','chat_ingest_state'];
  for(const name of names){
   const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+quote(name)+'('+defs.join(',')+')');
   for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);
  }
  for(const name of names)for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===name).constraints.filter(c=>c.kind==='f'&&names.includes(c.refTable)))await pg.exec('ALTER TABLE '+quote(name)+' ADD '+c.definition);
  const pgDb=r.drizzle(pg),sourceDb=new Proxy(pgDb,{get(target,key){if(key==='execute')return async(query)=>{const c=new r.PgDialect().sqlToQuery(query);await f.pgBefore?.(c.sql);const rows=(await pg.query(c.sql.replace(/\bnow\(\)/gi,"'"+stamp(f.now)+"'::timestamptz"),c.params)).rows;if(/^\s*SELECT/i.test(c.sql))f.pgSelections.push({sql:c.sql,rows});return rows;};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});f.db=sourceDb;
  let calls=0,bytes=0,reads=0,writes=0,before=null,after=null,mutate=null,store;
  const raw=new WeakMap(),texts=new WeakMap();
  const record=out=>{bytes+=Buffer.byteLength(JSON.stringify(out));for(const v of Array.isArray(out)?out:[out]){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}};
  const wrap=(s,sql)=>{const v={bind:(...args)=>{assert.ok(args.length<=100);return wrap(s.bind(...args),sql);},all:async()=>{calls++;await before?.(sql);const out=await s.all();record(out);await after?.(sql);return mutate?mutate(out,sql):out;},run:async()=>{calls++;await before?.(sql);const out=await s.run();record(out);await after?.(sql);return mutate?mutate(out,sql):out;},raw:async()=>{calls++;const out=await s.all();record(out);return out.results.map(Object.values);}};raw.set(v,s);texts.set(v,sql);return v;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(MS,'(SELECT ms FROM fixture_clock)').replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'")),sql),batch:async statements=>{calls++;const sql=statements.map(s=>texts.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>raw.get(s)));record(out);await after?.(sql);return mutate?mutate(out,sql):out;}};
  const put=async(table,values,target='both')=>{
   const keys=Object.keys(values),definition=catalog.tables.find(t=>t.schema==='public'&&t.name===table),native=Object.entries(values).map(([key,v])=>{const type=definition.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;});
   if(target!=='pg')await d1.prepare('INSERT INTO public__'+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();
   if(target!=='d1')await pg.query('INSERT INTO '+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));
  };
  const person=async(n,extra={})=>{await put('channel',{id:id(n),slug:'talent'+n,display_name:'Talent'+n,primary_platform:'youtube',review_status:'approved',aliases:[],...extra});await put('channel_platform_link',{id:id(500+n),channel_id:id(n),platform:'youtube',platform_channel_id:'UCtalent'+n});};
  const oracle=async fn=>{f.allowPg=true;try{return await fn();}finally{f.allowPg=false;}};
  const logical=async native=>{
   const out={};for(const table of ['chat_event','chat_ingest_state']){
    const rows=native?(await d1.prepare('SELECT * FROM public__'+table).all()).results:(await pg.query('SELECT * FROM '+table)).rows;
    out[table]=rows.map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>!(table==='chat_event'&&k==='id')).map(([k,v])=>{
     const type=catalog.tables.find(t=>t.schema==='public'&&t.name===table).columns.find(c=>c.name===k).type;
     return[k,v===null?null:type==='boolean'?Boolean(v):type==='timestamp with time zone'?new Date(v).toISOString():type==='jsonb'&&typeof v==='string'?JSON.parse(v):type==='bigint'?String(v):v];
    }))).sort((a,b)=>(a.action_id??a.stream_id).localeCompare(b.action_id??b.stream_id));
   }return out;
  };
  const opts=store=>({streamId:id(1001),videoId:'video-1',youtubeChannelId:'UCtalent1',actualStartAt:new Date(NOW-60000),mode:'live',rosterCache:new r.RosterCache(300000,store),signal:new AbortController().signal,...(store?{store}:{})});
  const state=()=>d1.prepare('SELECT * FROM public__chat_ingest_state WHERE stream_id=?').bind(id(1001)).first();
  const pools=[];
  const reset=async()=>{
   for(const p of pools.splice(0))await p.shutdown();
   before=after=mutate=null;f.db=sourceDb;
   for(const table of ['chat_event','chat_ingest_state','stream','channel_platform_link','channel']){await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('DELETE FROM '+table);}
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();f.now=NOW;f.pgCalls=0;f.allowPg=false;f.logs=[];f.captures=[];f.requests=[];f.sleeps=[];f.pgBefore=null;f.pgSelections=[];f.sleeper=null;f.enabled='true';f.post=async()=>page([]);
   await person(1);await put('stream',{id:id(1001),channel_id:id(1),platform:'youtube',platform_video_id:'video-1',title:'Chat',status:'live',actual_start_at:stamp(NOW-60000)});
   store=r.createD1ChatStore(binding);calls=bytes=reads=writes=0;
  };
  // Fail the red run before starting loops when native composition is absent.
  await reset();
  assert.equal(typeof store.live,'function','native chat selection not implemented');
  const signal=()=>new AbortController().signal;
  const update=async(n,values,target='both')=>{
   const keys=Object.keys(values),table=catalog.tables.find(t=>t.name==='stream'&&t.schema==='public');
   const native=Object.entries(values).map(([k,v])=>typeof v==='boolean'?Number(v):v);
   if(target!=='pg')await d1.prepare('UPDATE public__stream SET '+keys.map(k=>quote(k)+'=?').join(',')+' WHERE id=?').bind(...native,id(1000+n)).run();
   if(target!=='d1')await pg.query('UPDATE stream SET '+keys.map((k,i)=>quote(k)+'=$'+(i+1)).join(',')+' WHERE id=$'+(keys.length+1),[...Object.values(values),id(1000+n)]);
  };
  const stream=async(n,extra={})=>{
   const values={channel_id:id(1),platform:'youtube',platform_video_id:'video-'+n,title:'Room '+n,status:'scheduled',scheduled_start_at:null,...extra};
   if(n===1)return update(1,values);
   await put('stream',{id:id(1000+n),...values});
  };
  const roster=async()=>{const cache=new r.RosterCache(300000,store);await cache.refresh();return cache;};
  const pool=cache=>{const p=new r.ChatIngestPool(cache,signal(),()=>[],store);pools.push(p);return p;};
  const window={leadMinutes:60,lagMinutes:120};
  const normalized=rows=>rows.map(row=>({...row,actual_start_at:row.actual_start_at===null?null:new Date(row.actual_start_at).toISOString()}));
  const sourceLive=async(promoted=[])=>oracle(()=>new r.SourcePool(new r.SourceRoster(),signal(),()=>promoted).queryLiveStreams());
  const sourceDormant=async()=>{
   f.pgSelections=[];const all=(await pg.query('SELECT id FROM stream')).rows.map(v=>v.id);
   await oracle(()=>r.sourceSweep({rosterCache:new r.SourceRoster(),onActivity(){},getActiveIngestIds:()=>new Set(all)}).sweepOnce(signal()));
   return f.pgSelections.find(v=>v.sql.includes('cis.status AS ingest_status')).rows;
  };
  const settleUntil=async condition=>{for(let n=0;n<1000;n++){if(await condition())return;await new Promise(resolve=>setTimeout(resolve,2));}throw Error('Local operation did not settle');};

  await t.test('native selection methods exist and aborted/mixed callers remain inert',async()=>{
   await reset();assert.equal(typeof store.live,'function');assert.equal(typeof store.dormant,'function');assert.equal(typeof store.heal,'function');
   const cache=await roster();calls=0;
   assert.throws(()=>new r.ChatIngestPool(new r.RosterCache(),signal(),()=>[],store),/roster/i);
   assert.throws(()=>r.createFreechatSweep({rosterCache:new r.RosterCache(),onActivity(){},store}),/roster/i);
   await assert.rejects(store.live([],window,AbortSignal.abort()));await assert.rejects(store.dormant(window,AbortSignal.abort()));
   await assert.rejects(store.live(Array.from({length:1001},()=>id(1001)),window,signal()),/bound/i);
   await assert.rejects(store.live([], {...window,leadMinutes:NaN},signal()),/window/i);
   f.enabled='false';const states=[];await r.runChatReconcileLoop({signal:signal(),store,onStateChange:x=>states.push(x)});assert.deepEqual(states,['disabled']);assert.equal(calls+f.pgCalls+f.requests.length,0);
   f.enabled='true';await assert.rejects(r.runChatReconcileLoop({signal:signal(),store:{storage:'d1'}}),/store/i);assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('live/window/promotion/visibility and six-hour precision agree with original PostgreSQL',async()=>{
   await reset();await stream(1,{status:'live',actual_start_at:stamp(NOW-30000)});await person(2,{is_active:false});await person(3,{review_status:'pending'});
   await stream(2,{status:'live',actual_start_at:stamp(NOW-60000)});await stream(3,{status:'live'});
   await stream(4,{scheduled_start_at:stamp(NOW+60000)});await stream(5,{scheduled_start_at:stamp(NOW+3600000)});await stream(6,{scheduled_start_at:stamp(NOW-7200000)});
   await stream(7,{scheduled_start_at:'2026-09-28T16:29:59.999999Z'});await stream(8,{scheduled_start_at:'2026-09-28T13:30:00.000001Z'});
   await stream(9,{scheduled_start_at:stamp(NOW),is_hidden:true});await stream(10,{status:'live',is_members_only:true});await stream(11,{status:'live',channel_id:id(2)});await stream(12,{status:'live',channel_id:id(3)});await stream(13,{status:'live',platform:'twitch'});
   for(const n of [14,15,16,17])await stream(n,{scheduled_start_at:stamp(NOW)});
   await put('chat_ingest_state',{stream_id:id(1014),mode:'live',status:'completed',updated_at:stamp(NOW-21600000)});
   await put('chat_ingest_state',{stream_id:id(1015),mode:'live',status:'completed',updated_at:'2026-09-28T09:29:59.999999Z'});
   await put('chat_ingest_state',{stream_id:id(1016),mode:'live',status:'active',updated_at:stamp(NOW)});
   await put('chat_ingest_state',{stream_id:id(1017),mode:'live',status:'skipped',updated_at:stamp(NOW)});
   await stream(18);await stream(19,{is_hidden:true});
   const promoted=[id(1017),id(1018),id(1019)];const rows=await store.live(promoted,window,signal()),original=await sourceLive(promoted);
   assert.deepEqual(normalized(rows).slice(0,3),normalized(original).slice(0,3));assert.deepEqual(normalized(rows).sort((a,b)=>a.id.localeCompare(b.id)),normalized(original).sort((a,b)=>a.id.localeCompare(b.id)));
   assert.deepEqual(rows.slice(0,3).map(v=>v.id),[id(1002),id(1001),id(1003)]);assert.equal(rows.some(v=>v.id===id(1014)),false);assert.equal(rows.some(v=>v.id===id(1015)),true);assert.equal(f.pgCalls>0,true);
  });
  await t.test('continuous selection cost scales with live/scheduled rooms, not ended history',async()=>{
   // Production 2026-10-08: live() walked every YouTube stream through the
   // (platform, platform_video_id) index, ≈155K rows read per reconcile.
   await reset();
   for(let n=2;n<=301;n++)await stream(n,{status:'ended',actual_start_at:stamp(NOW-n*60000)});
   await stream(302,{status:'live',actual_start_at:stamp(NOW-30000)});await stream(303,{scheduled_start_at:stamp(NOW+60000)});
   reads=0;const rows=await store.live([],window,signal()),original=await sourceLive([]);
   const byId=(a,b)=>a.id.localeCompare(b.id);
   assert.deepEqual(normalized(rows).sort(byId),normalized(original).sort(byId));
   assert.ok(rows.some(v=>v.id===id(1302))&&rows.some(v=>v.id===id(1303))&&rows.length<=3);
   assert.ok(reads<100,'continuous selection read '+reads+' rows for '+rows.length+' candidate rooms');
  });
  await t.test('dormant complement, NULL-last order, skipped retry and 60-row cap match source',async()=>{
   await reset();for(let n=1;n<=65;n++)await stream(n,{scheduled_start_at:stamp(NOW-9000000-n*1000)});
   await stream(66,{scheduled_start_at:null});await stream(67,{scheduled_start_at:stamp(NOW+3600000)});await stream(68,{scheduled_start_at:stamp(NOW)});
   await put('chat_ingest_state',{stream_id:id(1001),mode:'live',status:'skipped',updated_at:stamp(NOW-21600000)});
   await put('chat_ingest_state',{stream_id:id(1002),mode:'live',status:'skipped',updated_at:'2026-09-28T09:29:59.999999Z'});
   const rows=await store.dormant(window,signal());assert.equal(rows.length,60);assert.deepEqual(normalized(rows),normalized(await sourceDormant()));assert.equal(rows[0].id,id(1065));
  });
  await t.test('actual freechat sweep persists, heals and promotes like PostgreSQL; duplicates stay quiet',async()=>{
   await reset();await stream(1);await stream(2);await put('chat_ingest_state',{stream_id:id(1001),mode:'live',status:'active',events_persisted:77});
   const cache=await roster();f.post=async client=>page([message(client.videoId==='video-1'?1:2)]);const activity=[];
   const actual=r.createFreechatSweep({rosterCache:cache,onActivity:x=>activity.push(x),store});const first=await actual.sweepOnce(signal());
   assert.deepEqual(first,{swept:2,eventsPersisted:2,promoted:2,deadListed:0,healed:1});assert.equal((await state()).events_persisted,77);assert.equal(f.pgCalls,0);
   const sourceCache=new r.SourceRoster(),sourceActivity=[];await oracle(()=>sourceCache.refresh());const original=r.sourceSweep({rosterCache:sourceCache,onActivity:x=>sourceActivity.push(x)});
   assert.deepEqual(await oracle(()=>original.sweepOnce(signal())),first);assert.deepEqual(activity,sourceActivity);assert.deepEqual(await logical(true),await logical(false));
   const repeat=await actual.sweepOnce(signal());assert.equal(repeat.eventsPersisted,0);assert.equal(repeat.promoted,0);assert.equal((await state()).events_persisted,77);
  });
  await t.test('actual stale history, excluded and owned rooms cause no false promotion or healing',async()=>{
   await reset();for(let n=1;n<=3;n++){await stream(n);await put('chat_ingest_state',{stream_id:id(1000+n),mode:'live',status:'active'});}
   const cache=await roster();f.post=async()=>{const a=message(1);a.addChatItemAction.item.liveChatTextMessageRenderer.timestampUsec=String((NOW-3600001)*1000);return page([a]);};
   const events=[];const sweep=r.createFreechatSweep({rosterCache:cache,onActivity:x=>events.push(x),getExcludedIds:()=>new Set([id(1002)]),getActiveIngestIds:()=>new Set([id(1003)]),store});
   const out=await sweep.sweepOnce(signal());assert.equal(out.swept,1);assert.equal(out.promoted,0);assert.equal(out.healed,1);assert.equal(events.length,0);assert.equal(f.requests.length,1);
   assert.equal(await d1.prepare("SELECT count(*) n FROM public__chat_ingest_state WHERE status='active'").first('n'),2);
  });
  await t.test('terminal dead-list retains 24-hour cooldown while transient failures retry next sweep',async()=>{
   await reset();await stream(1);await stream(2);const cache=await roster();const sweep=r.createFreechatSweep({rosterCache:cache,onActivity(){},store});
   f.post=async client=>{if(client.videoId==='video-1')return{contents:{messageRenderer:{text:{runs:[{text:'Chat is disabled for this live stream.'}]}}}};throw Error('temporary network failure');};
   const first=await sweep.sweepOnce(signal());assert.equal(first.deadListed,1);assert.equal(first.swept,0);assert.equal(f.requests.length,2);
   f.requests=[];f.post=async()=>page([]);await sweep.sweepOnce(signal());assert.deepEqual(f.requests.map(v=>v.video),['video-2']);
   f.now+=86400000;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();f.requests=[];await sweep.sweepOnce(signal());assert.equal(f.requests.length,2);assert.equal(f.pgCalls,0);
  });
  await t.test('actual sweep heals an ended orphan once per pass and leaves the pool\'s running session alone',async()=>{
   await reset();await stream(1,{status:'ended'});await stream(2,{status:'ended'});const old=stamp(NOW-7200000);
   for(const n of [1,2])await put('chat_ingest_state',{stream_id:id(1000+n),mode:'live',status:'active',updated_at:old});
   const statements=[];before=async sql=>{statements.push(sql);};
   const out=await r.createFreechatSweep({rosterCache:await roster(),onActivity(){},getActiveIngestIds:()=>new Set([id(1002)]),store}).sweepOnce(signal());before=null;
   assert.equal(out.healed,1);assert.equal(statements.filter(v=>v.includes("status='completed'")).length,1);assert.equal(f.requests.length,0,'ended rooms are never probed');
   assert.deepEqual((await d1.prepare('SELECT stream_id,status FROM public__chat_ingest_state ORDER BY stream_id').all()).results,[{stream_id:id(1001),status:'completed'},{stream_id:id(1002),status:'active'}]);
   assert.deepEqual(f.logs.filter(v=>v.a[0]==='chat.store: healing orphan active ingest states').map(v=>v.a[1]),[{streamIds:[id(1001)]}],'the IDs a replay would need');
   assert.deepEqual(f.logs.filter(v=>v.a[0]==='chat.freechat: healed orphan active ingest states').map(v=>v.a[1]),[{healed:1}],'the count; the store already named them');assert.equal(f.pgCalls,0);
  });
  // Review r1: a committed heal with a lost acknowledgement leaves the rows out of
  // every later pass. Failure modes: the IDs gone with the receipt; the failure
  // stopping the room probes; a success line for rows the receipt never confirmed.
  await t.test('a committed orphan heal with a lost acknowledgement keeps its IDs in the log and the sweep still probes its rooms',async()=>{
   await reset();await stream(1);await stream(2,{status:'ended'});await put('chat_ingest_state',{stream_id:id(1002),mode:'live',status:'active',updated_at:stamp(NOW-7200000)});
   const sweep=r.createFreechatSweep({rosterCache:await roster(),onActivity(){},store});let updates=0;
   after=async sql=>{if(sql.includes("status='completed'")){updates++;throw Error('lost heal acknowledgement');}};
   const out=await sweep.sweepOnce(signal());after=null;const lines=name=>f.logs.filter(v=>v.a[0]===name);
   assert.equal(updates,1,'sent once, never resubmitted');assert.equal(out.healed,0);assert.equal(out.swept,1,'the room is still probed');assert.equal(f.requests.length,1);
   assert.equal((await d1.prepare('SELECT status FROM public__chat_ingest_state WHERE stream_id=?').bind(id(1002)).first('status')),'completed','it committed');
   assert.deepEqual(lines('chat.store: healing orphan active ingest states').map(v=>[v.k,v.a[1]]),[['info',{streamIds:[id(1002)]}]]);
   assert.equal(lines('chat.freechat: healed orphan active ingest states').length,0);const warned=lines('chat.freechat: orphan active-state heal failed');assert.equal(warned.length,1);assert.equal(warned[0].k,'warn');assert.match(warned[0].a[1].error,/lost heal acknowledgement/);
   const again=await sweep.sweepOnce(signal());assert.equal(again.healed,0);assert.equal(again.swept,1);assert.equal(updates,1,'nothing left to write');assert.equal(f.requests.length,2);
   assert.equal(lines('chat.store: healing orphan active ingest states').length,1,'no later pass can name them');assert.equal(f.pgCalls,0);
  });
  await t.test('late healed state cannot overwrite a session already finalized by another owner',async()=>{
   await reset();await stream(1);await store.active(id(1001),'live');await store.finish(id(1001),'error','keep verdict');await store.heal(id(1001),signal());
   assert.equal((await state()).status,'error');assert.equal((await state()).error_message,'keep verdict');
  });
  await t.test('unknown heal receipt does not replay the update and sweep still makes one source-compatible probe',async()=>{
   await reset();await stream(1);await store.active(id(1001),'live');const cache=await roster();let updates=0;
   after=async sql=>{if(sql.includes("status = 'completed'")){updates++;throw Error('lost heal acknowledgement');}};
   const out=await r.createFreechatSweep({rosterCache:cache,onActivity(){},store}).sweepOnce(signal());assert.equal(out.healed,0);assert.equal(out.swept,1);assert.equal(updates,1);assert.equal(f.requests.length,1);assert.equal((await state()).status,'completed');
  });
  await t.test('pool uses actual native ingestion and holds an unsubscribed final flush through shutdown',async()=>{
   await reset();await stream(1,{status:'live'});const cache=await roster(),p=pool(cache);let release,resumeFetch;
   const hold=new Promise(resolve=>release=resolve);before=async sql=>{if(sql.includes('INSERT INTO public__chat_event'))await hold;};
   let posts=0;f.post=async client=>{if(++posts===1)return{continuationContents:{liveChatContinuation:{continuations:[{timedContinuationData:{continuation:'next',timeoutMs:0}}],actions:[message(1)]}}};return new Promise(resolve=>{resumeFetch=resolve;});};
   try{
    await p.reconcile();await settleUntil(()=>posts===2);await update(1,{status:'scheduled',scheduled_start_at:null});await p.reconcile();assert.equal(p.size(),0);assert.equal(p.activeIds().has(id(1001)),true);resumeFetch({});
    const sweep=r.createFreechatSweep({rosterCache:cache,onActivity(){},getActiveIngestIds:()=>p.activeIds(),store});const out=await sweep.sweepOnce(signal());assert.equal(out.swept+out.healed,0);
    await update(1,{status:'live'});await p.reconcile();assert.equal(posts,2);let done=false;const stopping=p.shutdown().then(()=>done=true);await tick();assert.equal(done,false);
    release();await stopping;assert.equal(p.activeIds().size,0);assert.equal((await state()).status,'completed');assert.equal((await state()).events_persisted,1);assert.equal(f.pgCalls,0);
   }finally{resumeFetch?.({});release();await p.shutdown();}
  });
  await t.test('actual pool cooldown and candidate priority remain unchanged',async()=>{
   await reset();await stream(1,{status:'live'});await stream(2,{scheduled_start_at:stamp(NOW)});const cache=await roster(),p=pool(cache);f.post=async()=>page([]);
   await p.reconcile();await settleUntil(()=>p.size()===0);assert.deepEqual(f.requests.map(v=>v.video),['video-1','video-2']);
   await p.reconcile();assert.equal(f.requests.length,2);f.now+=120001;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();await p.reconcile();await settleUntil(()=>p.size()===0);
   assert.equal(f.requests.filter(v=>v.video==='video-1').length,2);assert.equal(f.requests.filter(v=>v.video==='video-2').length,1,'source scheduled completed cooldown is six hours');
  });
  await t.test('abort during selection and over-limit projections cannot start provider work',async()=>{
   await reset();const cache=await roster(),control=new AbortController(),p=new r.ChatIngestPool(cache,control.signal,()=>[],store);pools.push(p);
   after=async sql=>{if(sql.includes('public__stream s'))control.abort();};await p.reconcile().catch(()=>{});assert.equal(f.requests.length,0);assert.equal(p.size(),0);
   after=null;await d1.prepare('UPDATE public__channel_platform_link SET platform_channel_id=?').bind('x'.repeat(140000)).run();bytes=0;
   await assert.rejects(store.live([],window,signal()),/bound|receipt/i);assert.ok(bytes<1000);assert.equal(f.requests.length,0);
  });
  await t.test('actual runner retries initial roster with bounded backoff before starting producers',async()=>{
   await reset();const control=new AbortController(),states=[];let attempts=0;
   before=async sql=>{if(sql.includes('FROM public__channel_platform_link cpl')&&++attempts<=6)throw Error('initial roster unavailable');};
   f.sleeper=async ms=>{if(f.sleeps.length>8)throw Error('Unexpected bootstrap retry loop');if(ms===30000&&attempts>=7)control.abort();};
   await r.runChatReconcileLoop({signal:control.signal,store,onStateChange:s=>states.push(s)});
   assert.deepEqual(f.sleeps.slice(0,6),[30000,60000,120000,240000,300000,300000]);assert.equal(attempts,7);assert.equal(states[0],'starting');assert.equal(states.at(-1),'stopped');assert.equal(f.pgCalls,0);assert.ok(f.requests.length<=1);
  });
  await t.test('actual complete runner promotes dormant activity, keeps the sweep cadence and joins shutdown',async()=>{
   await reset();await stream(1,{status:'live'});await stream(2);const control=new AbortController(),states=[];
   f.post=async client=>page(client.videoId==='video-2'?[message(1)]:[]);let ticks=0;
   f.sleeper=async ms=>{assert.equal(ms,30000);const started=f.logs.filter(v=>v.a[0]==='chat.pool: subscribe').length;await settleUntil(()=>f.logs.filter(v=>v.a[0]==='chat.pool: slot released, will retry').length===started);if(++ticks===3){control.abort();return;}f.now+=ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();};
   calls=bytes=reads=writes=0;await r.runChatReconcileLoop({signal:control.signal,store,onStateChange:s=>states.push(s)});
   assert.equal(states.at(-1),'stopped');assert.equal(f.logs.some(v=>v.k==='error'),false);assert.equal(f.requests.length,3);assert.equal(f.logs.filter(v=>v.a[0]==='chat.freechat: sweep done').length,1);assert.equal(f.logs.filter(v=>v.a[0]==='chat.pool: subscribe').length,2);
   assert.equal(await d1.prepare("SELECT count(*) n FROM public__chat_ingest_state WHERE status='active'").first('n'),0);assert.equal(f.pgCalls,0);
   assert.ok(calls<=16);assert.ok(bytes<15000);t.diagnostic(JSON.stringify({case:'three-tick-actual-chat-runner',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,syntheticMasterchatHTTP:f.requests.length}));
  });
  await t.test('runner abort during initial roster does not create a pool or sweep',async()=>{
   await reset();const control=new AbortController();after=async sql=>{if(sql.includes('FROM public__channel_platform_link cpl'))control.abort();};
   await r.runChatReconcileLoop({signal:control.signal,store});assert.equal(f.requests.length,0);assert.equal((await logical(true)).chat_ingest_state.length,0);
  });
  await t.test('malformed selection receipt fails without treating it as an empty candidate set',async()=>{
   await reset();mutate=out=>({...out,results:[]});await assert.rejects(store.live([],window,signal()),/receipt/i);assert.equal(f.requests.length,0);
  });
  // Review r2 #1(1): after an unknown flush the pool resubscribed once the
  // ordinary cooldown passed, and activation reset the state the operator has
  // to reconcile (error/100/USD 100/100 became completed/0/{}/0, 100 rows kept).
  const paid=n=>({addChatItemAction:{item:{liveChatPaidMessageRenderer:{id:'paid-'+n,timestampUsec:String((NOW+n)*1000),authorExternalChannelId:'UCviewer'+n,authorName:{simpleText:'Viewer'},authorPhoto:{thumbnails:[{url:'https://example.invalid/avatar.png'}]},purchaseAmountText:{simpleText:'$1.00'},message:{runs:[{text:'thanks '+n}]},headerBackgroundColor:4279592384,headerTextColor:4294967295,bodyBackgroundColor:4280191205,bodyTextColor:4294967295,authorNameTextColor:3019898879,timestampColor:2164260863}}}});
  const flushSQL='total_messages_seen=json_extract',activationSQL='INSERT INTO public__chat_ingest_state';
  const quarantines=async()=>(await d1.prepare('SELECT stream_id,reason FROM app_chat_quarantine').all()).results;
  const advance=async ms=>{f.now+=ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();};
  // One live session whose only flush commits but loses its acknowledgement.
  const unknownLiveFlush=async()=>{
   await stream(1,{status:'live'});const p=pool(await roster()),seen={flushes:0,activations:0};f.post=async()=>page([paid(1),paid(2),paid(3)]);
   before=async sql=>{if(sql.includes(activationSQL))seen.activations++;};
   after=async sql=>{if(sql.includes(flushSQL)&&++seen.flushes===1)throw Error('lost chat commit acknowledgement');};
   await p.reconcile();await settleUntil(()=>p.size()===0&&p.activeIds().size===0);
   return {p,seen,saved:await state()};
  };
  await t.test('unknown committed flush quarantines a live stream: past the cooldown there is no resubscription, reset or flush',async()=>{
   await reset();const {p,seen,saved}=await unknownLiveFlush();
   assert.equal(saved.status,'error');assert.match(saved.error_message,/unknown chat commit outcome/i);assert.match(saved.error_message,/lost chat commit acknowledgement/);
   assert.equal(saved.total_messages_seen,3);assert.deepEqual(JSON.parse(saved.sc_totals_by_currency),{USD:3000000});assert.equal(saved.events_persisted,3);
   // Past the 2-minute cooldown but inside the 5-minute automatic release delay (the hold past it is covered below).
   for(const ms of [120001,120000]){await advance(ms);await p.reconcile();await settleUntil(()=>p.size()===0&&p.activeIds().size===0);}
   assert.equal(f.requests.length,1,'no further Masterchat client');assert.equal(seen.activations,1,'no reactivation');assert.equal(seen.flushes,1,'no further flush');
   assert.deepEqual(await state(),saved,'persisted aggregates are preserved');assert.equal((await logical(true)).chat_event.length,3);
   await assert.rejects(store.active(id(1001),'live'),/quarantined/i);assert.deepEqual(await state(),saved,'a direct activation is refused, not reset');
   assert.deepEqual((await quarantines()).map(v=>v.stream_id),[id(1001)]);assert.equal(f.pgCalls,0);
   assert.equal(f.captures.length,1,'Sentry hears of the quarantine once, not per reconcile');
   assert.deepEqual({...f.captures[0].fields,quarantineId:undefined},{streamId:id(1001),quarantineId:undefined,durable:true,reason:saved.error_message,inspect:'tsukimi-worker chat-quarantine --stream-id '+id(1001),autoReleaseAfterMinutes:5});
   assert.equal(f.captures[0].fields.quarantineId,(await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine').first('quarantine_id')));
  });
  await t.test('the quarantine survives a restarted process: fresh store and pool, promotion, dormant sweep and archived backfill exclude it',async()=>{
   await reset();const {seen,saved}=await unknownLiveFlush();
   const fresh=r.createD1ChatStore(binding),cache=new r.RosterCache(300000,fresh);await cache.refresh();
   const restarted=new r.ChatIngestPool(cache,signal(),()=>[id(1001)],fresh);pools.push(restarted);
   await advance(120001);await restarted.reconcile();await tick();
   assert.equal(restarted.size(),0);assert.equal(f.requests.length,1);assert.equal(seen.activations,1);assert.equal(seen.flushes,1);
   await assert.rejects(fresh.active(id(1001),'replay'),/quarantined/i);
   await update(1,{status:'scheduled',scheduled_start_at:stamp(f.now)});assert.deepEqual(await fresh.live([id(1001)],window,signal()),[],'promotion cannot bypass it');
   await update(1,{scheduled_start_at:null});assert.deepEqual(await fresh.dormant(window,signal()),[],'the dormant sweep neither probes nor heals it');
   await update(1,{status:'ended',has_archive:true});assert.deepEqual(await fresh.archived({sinceDays:90,redo:true},signal()),[],'automatic replay backfill skips it');
   assert.equal((await fresh.archived({streamId:id(1001),sinceDays:90,redo:false},signal())).length,1,'an explicit target is still listed; activation refuses it');
   assert.deepEqual(await state(),saved);assert.equal(f.pgCalls,0);
  });
  await t.test('a quarantine that cannot be recorded is held in memory, honoured, and recorded by a later reconcile',async()=>{
   await reset();await stream(1,{status:'live'});const p=pool(await roster());f.post=async()=>page([paid(1)]);
   let flushes=0,refused=0;after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1)throw Error('lost chat commit acknowledgement');};
   before=async sql=>{if(sql.includes('INSERT INTO app_chat_quarantine')&&++refused<=2)throw Error('quarantine write unavailable');};
   await p.reconcile();await settleUntil(()=>p.size()===0&&p.activeIds().size===0);
   await advance(120001);await p.reconcile();await settleUntil(()=>p.size()===0&&p.activeIds().size===0);
   assert.equal(f.requests.length,1,'held in memory: not resubscribed');assert.equal((await state()).total_messages_seen,1,'not reset');
   assert.ok(f.logs.some(v=>v.k==='error'&&/not recorded durably/.test(v.a[0])),'logged loudly');assert.equal(refused,2,'the next selection retried the record');
   assert.deepEqual(await quarantines(),[]);assert.equal((await state()).status,'active','the error state and quarantine are one batch; neither landed');
   await assert.rejects(store.active(id(1001),'live'),/quarantined/i);
   await p.reconcile();assert.equal(refused,3);assert.deepEqual((await quarantines()).map(v=>v.stream_id),[id(1001)]);assert.equal((await state()).status,'error');
   assert.ok(f.logs.some(v=>v.k==='info'&&/quarantine recorded/.test(v.a[0])));assert.equal(f.requests.length,1);
   assert.deepEqual(await r.createD1ChatStore(binding).live([],window,signal()),[],'a restart now sees the durable record');assert.equal(f.pgCalls,0);
   // Three record attempts (two refused, one recorded) and three selections: one Sentry event, at the first failure.
   assert.equal(f.captures.length,1,'never per retry');assert.equal(f.captures[0].fields.durable,false);assert.equal(f.captures[0].fields.streamId,id(1001));
   assert.match(f.captures[0].fields.recordError,/quarantine write unavailable/);
   assert.equal(f.captures[0].fields.quarantineId,(await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine').first('quarantine_id')),'the event names the quarantine that was recorded later');
  });
  // The operator command is bundled on first use so the earlier cases fail on behaviour, not on a missing module.
  let command=null;
  const quarantineCommand=async()=>command??=await(async()=>{
   const out=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {runChatQuarantine,parseChatQuarantineArgs} from './apps/worker/src/cli/chat-quarantine.ts';export {createD1ChatQuarantineStore} from './apps/worker/src/lib/commands/d1-chat-quarantine.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}});
   writeFileSync(dir+'/quarantine.mjs',out.outputFiles[0].text);return import(pathToFileURL(dir+'/quarantine.mjs'));
  })();
  const recordSQL='INSERT INTO app_chat_quarantine(',UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const releaseArgs=quarantineId=>['--stream-id',id(1001),'--release','--quarantine-id',quarantineId];
  await t.test('explicit operator release clears one quarantine after inspection; the stream is then eligible for a new session',async()=>{
   await reset();const {p,seen}=await unknownLiveFlush();const cli=await quarantineCommand();
   const commands=cli.createD1ChatQuarantineStore(binding),run=args=>cli.runChatQuarantine({store:commands,args,signal:signal()});
   for(const bad of [[],['--stream-id','not-a-uuid'],['--stream-id',id(1001),'--release','--release'],['--stream-id',id(1001),'--force'],
     ['--stream-id',id(1001),'--release'],['--stream-id',id(1001),'--quarantine-id',id(5)],['--stream-id',id(1001),'--release','--quarantine-id','not-a-uuid'],
     ['--stream-id',id(1001),'--release','--quarantine-id',id(5),'--quarantine-id',id(6)]])assert.throws(()=>cli.parseChatQuarantineArgs(bad),/Invalid chat-quarantine argument/);
   calls=0;await assert.rejects(cli.runChatQuarantine({args:['--stream-id',id(1001)],signal:signal()}),/native D1/);await assert.rejects(run(['--stream-id',id(999)]),/No stream/);assert.equal(calls,1,'refusals write nothing');
   calls=writes=0;const report=await run(['--stream-id',id(1001)]);assert.equal(writes,0,'inspection is read-only');assert.equal(calls,1);
   assert.equal(report.status,'quarantined');assert.equal(report.openQuarantines,1);assert.equal(report.quarantines.length,1);const [open]=report.quarantines;
   assert.match(open.reason,/lost chat commit acknowledgement/);assert.equal(report.storedEvents,3);
   assert.match(open.quarantineId,UUID,'each quarantine has its own identifier');assert.equal(open.release,'tsukimi-worker chat-quarantine '+releaseArgs(open.quarantineId).join(' '),'each listed quarantine carries its own release command');
   assert.ok(report.next.includes(releaseArgs(open.quarantineId).join(' ')),'the report names the exact release command');
   assert.equal(report.state.status,'error');assert.equal(report.state.eventsPersisted,3);assert.equal(report.state.totalMessagesSeen,3);assert.deepEqual(report.state.scTotalsByCurrency,{USD:3000000});
   assert.equal((await quarantines()).length,1);
   calls=writes=0;const mistyped=await run(releaseArgs(id(7))).then(()=>null,e=>e);
   assert.match(mistyped?.message??'',/refused/i);assert.equal(mistyped.report.status,'refused');assert.equal(mistyped.report.requestedQuarantineId,id(7));
   assert.deepEqual(mistyped.report.quarantines.map(q=>q.quarantineId),[open.quarantineId],'the open quarantine is listed for review');assert.doesNotMatch(mistyped.report.next,/was released/);
   assert.equal(writes,0,'an ID that is not the current quarantine releases nothing');assert.equal((await quarantines()).length,1);
   const released=await run(releaseArgs(open.quarantineId));assert.equal(released.status,'released');assert.equal(released.quarantineId,open.quarantineId);assert.equal(released.openQuarantines,0,'none remains open');assert.deepEqual(await quarantines(),[]);
   calls=writes=0;const again=await run(releaseArgs(open.quarantineId));assert.equal(again.status,'already-released','a repeated release is a no-op');assert.equal(again.quarantineId,open.quarantineId);assert.equal(again.openQuarantines,0);assert.equal(writes,0);
   await advance(120001);await p.reconcile();await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);
   assert.equal(seen.activations,2,'eligible again: a new session');const s=await state();assert.equal(s.status,'completed');assert.equal(s.total_messages_seen,3);
   assert.equal(s.events_persisted,0,'the new session counts only rows it inserted');assert.equal((await logical(true)).chat_event.length,3);assert.equal(f.pgCalls,0);
  });
  // Review r3 #1: release deleted by stream only and told the operator to rerun
  // the same command after an unknown outcome, so a retry of an earlier,
  // committed release deleted a newer quarantine nobody had reviewed.
  await t.test('retrying a release whose outcome was unknown never deletes a newer quarantine of the same stream',async()=>{
   await reset();const {p,seen}=await unknownLiveFlush();const cli=await quarantineCommand();
   const commands=cli.createD1ChatQuarantineStore(binding),run=args=>cli.runChatQuarantine({store:commands,args,signal:signal()});
   const first=(await run(['--stream-id',id(1001)])).quarantines[0];assert.match(first.quarantineId,UUID);
   let releaseLost=true,flushLost=false;
   after=async sql=>{
    if(sql.includes('DELETE FROM app_chat_quarantine')&&releaseLost){releaseLost=false;throw Error('lost release acknowledgement');}
    if(sql.includes(flushSQL)&&flushLost){flushLost=false;throw Error('second lost chat acknowledgement');}
   };
   const lost=await run(releaseArgs(first.quarantineId)).then(()=>null,e=>e);
   assert.ok(lost instanceof Error);assert.match(lost.message,/release outcome is unknown/);assert.match(lost.message,/lost release acknowledgement/);
   const retry=lost.message.match(/rerun exactly: tsukimi-worker chat-quarantine (.+)$/)?.[1].split(' ');
   assert.deepEqual(retry,releaseArgs(first.quarantineId),'the printed retry names the reviewed quarantine');
   assert.deepEqual(await quarantines(),[],'the release committed although its acknowledgement was lost');
   // The daemon resumes the stream, and a new unknown outcome quarantines it again.
   flushLost=true;f.post=async()=>page([paid(4)]);await advance(120001);await p.reconcile();
   await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);assert.equal(seen.activations,2);
   const second=(await quarantines());assert.equal(second.length,1);assert.match(second[0].reason,/second lost chat acknowledgement/);
   const newerReport=await run(['--stream-id',id(1001)]);assert.equal(newerReport.status,'quarantined');assert.equal(newerReport.openQuarantines,1);
   const newer=newerReport.quarantines[0];assert.match(newer.quarantineId,UUID);assert.notEqual(newer.quarantineId,first.quarantineId);
   const saved=await state();assert.equal(saved.status,'error');assert.match(saved.error_message,/second lost chat acknowledgement/);
   // The operator reruns the exact printed command for the first quarantine:
   // it was released already, and the newer one stays open and is reported.
   calls=writes=0;const retried=await run(retry);
   assert.equal(retried.status,'already-released','the earlier release had committed');assert.equal(retried.quarantineId,first.quarantineId);assert.equal(writes,0,'nothing written');
   assert.equal(retried.openQuarantines,1);assert.deepEqual(retried.quarantines.map(q=>q.quarantineId),[newer.quarantineId],'the newer quarantine is reported for review');
   assert.match(retried.quarantines[0].reason,/second lost chat acknowledgement/);assert.equal(retried.state.status,'error');
   assert.match(retried.next,/still quarantined/i);assert.ok(retried.next.includes(releaseArgs(newer.quarantineId).join(' ')),'it names the newer quarantine for review');
   assert.deepEqual(await quarantines(),second,'the newer quarantine is intact');assert.deepEqual(await state(),saved);
   assert.deepEqual(await r.createD1ChatStore(binding).live([],window,signal()),[],'and still excluded from selection');
   // Releasing the newer quarantine by its own identifier works; the old retry stays a no-op.
   const last=await run(releaseArgs(newer.quarantineId));assert.equal(last.status,'released');assert.equal(last.openQuarantines,0);assert.deepEqual(await quarantines(),[]);
   calls=writes=0;const stale=await run(retry);assert.equal(stale.status,'already-released');assert.equal(stale.quarantineId,first.quarantineId);assert.equal(stale.openQuarantines,0);assert.equal(writes,0);assert.equal(f.pgCalls,0);
  });
  // Review r3 #2: quarantine() held the stream before awaiting its record, and
  // an overlapping reconcile started a second record for every held stream. A
  // duplicate that reached D1 after the operator's release re-inserted it.
  await t.test('an overlapping reconcile never duplicates an in-flight record, so a late duplicate cannot recreate a released quarantine',async()=>{
   await reset();await stream(1,{status:'live'});const p=pool(await roster());f.post=async()=>page([paid(1)]);
   const cli=await quarantineCommand(),commands=cli.createD1ChatQuarantineStore(binding);
   let flushes=0,records=0,firstAcked=false,ack,resume;const acknowledged=new Promise(v=>ack=v),resumed=new Promise(v=>resume=v);
   // A second record request reaches D1 only after the release.
   before=async sql=>{if(sql.includes(recordSQL)&&++records>1)await resumed;};
   // The initial record commits; its acknowledgement waits.
   after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1)throw Error('lost chat commit acknowledgement');if(sql.includes(recordSQL)&&!firstAcked){firstAcked=true;await acknowledged;}};
   try{
    await p.reconcile();await settleUntil(async()=>firstAcked&&(await quarantines()).length===1);
    const overlapping=p.reconcile();await Promise.race([overlapping,settleUntil(()=>records>1)]);
    ack();await settleUntil(()=>p.activeIds().size===0);
    assert.ok(f.logs.some(v=>v.k==='error'&&/stream quarantined until an operator releases it/.test(v.a[0])&&v.a[2]?.durable===true),'reported durable');
    const report=await commands.inspect(id(1001),signal());
    assert.ok(await commands.release(id(1001),report.quarantines[0].quarantineId,signal()),'released with its identifier');assert.deepEqual(await quarantines(),[]);
    resume();await overlapping;await tick();
    assert.equal(records,1,'exactly one record request was issued');
    assert.deepEqual(await quarantines(),[],'the released quarantine does not reappear');
    await p.reconcile();await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);
    assert.equal((await state()).status,'completed','eligible again: a new session ran');assert.deepEqual(await quarantines(),[]);assert.equal(records,1);assert.equal(f.pgCalls,0);
    assert.match(report.quarantines[0].quarantineId,UUID);
   }finally{ack();resume();}
  });
  await t.test('a record attempt abandoned in flight and arriving after the release is refused by the release marker',async()=>{
   await reset();await store.active(id(1001),'live');const cli=await quarantineCommand(),commands=cli.createD1ChatQuarantineStore(binding);
   let records=0,landed=0,resume;const resumed=new Promise(v=>resume=v);
   before=async sql=>{if(!sql.includes(recordSQL))return;const n=++records;if(n===1)throw Error('quarantine write unavailable');if(n===2)await resumed;};
   after=async sql=>{if(sql.includes(recordSQL))landed++;};
   try{
    await assert.rejects(store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost'),/unavailable/);
    // A reconcile's retry is still on its way to D1 when the reconcile is aborted.
    const control=new AbortController(),abandoned=store.live([],window,control.signal);await settleUntil(()=>records===2);control.abort();await assert.rejects(abandoned);
    assert.deepEqual(await store.live([],window,signal()),[],'the next reconcile records it and the stream stays excluded');assert.equal(records,3);assert.equal(landed,1);
    const report=await commands.inspect(id(1001),signal());const quarantineId=report.quarantines[0].quarantineId;
    assert.ok(await commands.release(id(1001),quarantineId,signal()));assert.deepEqual(await quarantines(),[]);
    await store.active(id(1001),'live');const session=await state();assert.equal(session.status,'active','a new session after the release');
    resume();await settleUntil(()=>landed===2);
    assert.deepEqual(await quarantines(),[],'the late attempt does not recreate the released quarantine');assert.deepEqual(await state(),session,'nor finish the new session in error');
    assert.match(quarantineId,UUID);assert.deepEqual((await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine_release').all()).results.map(v=>v.quarantine_id),[quarantineId],'every attempt carried the one released identifier');
   }finally{resume();}
  });
  // Review r4 #1: a record that found another quarantine ID on the stream
  // returned "superseded" and ended its hold, although that outcome had been
  // neither recorded nor released. Two processes (the daemon and a separately
  // launched backfill-chat) both activated before the first quarantine existed;
  // releasing the first one then unblocked a stream whose second outcome nobody
  // had reconciled, and the next session reset its counters.
  const operator=async()=>{const cli=await quarantineCommand(),commands=cli.createD1ChatQuarantineStore(binding);return args=>cli.runChatQuarantine({store:commands,args,signal:signal()});};
  await t.test('competing processes: a distinct unknown outcome keeps its own quarantine, so releasing the first never unblocks the stream',async()=>{
   await reset();const run=await operator();
   const daemon=r.createD1ChatStore(binding),backfill=r.createD1ChatStore(binding);
   await daemon.active(id(1001),'live');await backfill.active(id(1001),'replay');
   const open=async()=>(await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine WHERE stream_id=? ORDER BY quarantine_id').bind(id(1001)).all()).results.map(v=>v.quarantine_id);
   await daemon.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: daemon lost');
   const [q1]=await open();assert.match(q1,UUID);
   await backfill.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: backfill lost');
   assert.equal(f.logs.some(v=>/hold ended/.test(v.a[0])),false,'the distinct outcome is not discarded');
   const q2=(await open()).find(v=>v!==q1);assert.equal((await open()).length,2,'one durable row per unknown outcome');assert.match(q2??'',UUID);
   const both=await run(['--stream-id',id(1001)]);assert.equal(both.status,'quarantined');assert.equal(both.openQuarantines,2);
   assert.deepEqual(both.quarantines.map(q=>q.quarantineId).sort(),[q1,q2].sort(),'the report lists both');
   assert.equal((await state()).status,'error');assert.match((await state()).error_message,/backfill lost/);
   // The operator releases only the quarantine they reviewed.
   const released=await run(releaseArgs(q1));
   assert.equal(released.status,'released');assert.equal(released.quarantineId,q1);assert.equal(released.openQuarantines,1,'another quarantine is still open');
   assert.match(released.next,/still quarantined/i);assert.ok(released.next.includes('tsukimi-worker chat-quarantine --stream-id '+id(1001)),'it says to inspect the stream again');
   // Both processes and a restarted one still exclude and refuse the stream.
   const restarted=r.createD1ChatStore(binding);
   for(const s of [daemon,backfill,restarted]){assert.deepEqual(await s.live([id(1001)],window,signal()),[]);await assert.rejects(s.active(id(1001),'live'),/quarantined/i);}
   const remaining=await run(['--stream-id',id(1001)]);assert.equal(remaining.status,'quarantined');assert.equal(remaining.openQuarantines,1);
   assert.deepEqual(remaining.quarantines.map(q=>q.quarantineId),[q2],'the unreconciled outcome is reported');assert.match(remaining.quarantines[0].reason,/backfill lost/);
   assert.equal(remaining.quarantines[0].release,'tsukimi-worker chat-quarantine '+releaseArgs(q2).join(' '),'with its own release command');
   assert.ok(remaining.next.includes(releaseArgs(q2).join(' ')));
   const last=await run(releaseArgs(q2));assert.equal(last.status,'released');assert.equal(last.openQuarantines,0);assert.match(last.next,/new session/);
   assert.deepEqual((await restarted.live([],window,signal())).map(v=>v.id),[id(1001)],'eligible again only after both are released');
   await restarted.active(id(1001),'live');assert.equal((await state()).status,'active');assert.deepEqual(await quarantines(),[]);assert.equal(f.pgCalls,0);
  });
  await t.test('one process: a second unknown outcome while the first record is in flight is recorded as its own quarantine, not joined',async()=>{
   await reset();const run=await operator();await store.active(id(1001),'live');
   let records=0,resume;const resumed=new Promise(v=>resume=v);
   before=async sql=>{if(sql.includes(recordSQL)&&++records===1)await resumed;};
   try{
    const first=store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: first lost');await settleUntil(()=>records===1);
    const second=store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: second lost');
    resume();await Promise.all([first,second]);assert.equal(records,2,'each outcome sends its own record');
    const report=await run(['--stream-id',id(1001)]);assert.equal(report.openQuarantines,2);
    const [a,b]=report.quarantines.map(q=>q.quarantineId);assert.match(a,UUID);assert.match(b,UUID);assert.notEqual(a,b);
    assert.equal((await run(releaseArgs(a))).openQuarantines,1);
    assert.deepEqual(await r.createD1ChatStore(binding).live([],window,signal()),[]);await assert.rejects(store.active(id(1001),'live'),/quarantined/i);
    assert.equal((await run(releaseArgs(b))).openQuarantines,0);await store.active(id(1001),'live');assert.equal(f.pgCalls,0);
   }finally{resume();}
  });
  await t.test('the report lists a bounded page of open quarantines with their total, and any open one releases by its ID',async()=>{
   await reset();const run=await operator();
   for(let n=0;n<21;n++){f.now+=1;await store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost '+n);}
   calls=bytes=0;const report=await run(['--stream-id',id(1001)]);assert.equal(calls,1,'one bounded read');
   assert.equal(report.status,'quarantined');assert.equal(report.openQuarantines,21);assert.equal(report.quarantines.length,20);
   assert.deepEqual(report.quarantines.map(q=>q.reason.replace(/^.*: /,'')),Array.from({length:20},(_,n)=>'lost '+n),'oldest first');
   assert.match(report.next,/first 20 of 21/);for(const q of report.quarantines)assert.equal(q.release,'tsukimi-worker chat-quarantine '+releaseArgs(q.quarantineId).join(' '));
   const unlisted=await d1.prepare("SELECT quarantine_id FROM app_chat_quarantine WHERE reason LIKE '%: lost 20'").first('quarantine_id');
   const released=await run(releaseArgs(unlisted));assert.equal(released.status,'released');assert.equal(released.openQuarantines,20);
   assert.deepEqual(await r.createD1ChatStore(binding).live([],window,signal()),[],'still blocked by the rest');
   const rest=await run(['--stream-id',id(1001)]);assert.equal(rest.openQuarantines,20);assert.doesNotMatch(rest.next,/first 20/);assert.equal(f.pgCalls,0);
   assert.equal(new Set(f.captures.map(v=>v.fields.quarantineId)).size,21,'one Sentry event per quarantine ID');assert.equal(f.captures.length,21);
  });
  // S4: a quarantine was visible only as a log line. /monitor reads this
  // in-memory status; its durable count rides the continuous selection's own
  // statement, because every D1 statement or batch is a billed Worker request.
  await t.test('quarantine visibility: the open count rides the continuous selection, holds are reported, Sentry hears once per ID',async()=>{
   await reset();assert.equal(typeof store.quarantineStatus,'function','quarantine visibility not implemented');
   assert.deepEqual(store.quarantineStatus(),{open:null,held:0,countedAt:null},'nothing counted before the first selection');assert.equal(calls,0,'the status is memory only');
   const statements=[];before=async sql=>{statements.push(sql);};
   calls=reads=0;assert.deepEqual((await store.live([],window,signal())).map(v=>v.id),[id(1001)]);
   assert.equal(calls,1,'one request, as before the count existed');assert.equal(statements.length,1);
   assert.match(statements[0],/public__stream s/);assert.match(statements[0],/\(SELECT count\(\*\) FROM app_chat_quarantine\)/,'the count is part of the selection statement');
   assert.deepEqual(store.quarantineStatus(),{open:0,held:0,countedAt:f.now});const emptyReads=reads;
   // Two durable quarantines (another process, or before a restart).
   for(const n of [2,3]){await stream(n,{status:'live'});await d1.prepare('INSERT INTO app_chat_quarantine(quarantine_id,stream_id,reason,quarantined_at) VALUES(?,?,?,?)').bind(id(9000+n),id(1000+n),'Unknown chat commit outcome; reconcile before any retry: fixture',stamp(NOW)).run();}
   await advance(30000);calls=reads=0;statements.length=0;
   assert.deepEqual((await store.live([],window,signal())).map(v=>v.id),[id(1001)],'quarantined streams stay excluded');assert.equal(calls,1);
   assert.deepEqual(store.quarantineStatus(),{open:2,held:0,countedAt:f.now});const twoReads=reads;
   // A record that fails is held until a later selection's existing retry lands it.
   let refused=0;before=async sql=>{if(sql.includes(recordSQL)&&++refused<=2)throw Error('quarantine write unavailable');};
   await assert.rejects(store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost'),/unavailable/);
   const countedAt=f.now;assert.deepEqual(store.quarantineStatus(),{open:2,held:1,countedAt},'held, not yet durable; open is as of the last count');
   await advance(30000);calls=0;assert.deepEqual(await store.live([],window,signal()),[]);assert.equal(calls,2,'the existing record retry plus the one selection');
   assert.deepEqual(store.quarantineStatus(),{open:2,held:1,countedAt:f.now});
   await advance(30000);calls=0;assert.deepEqual(await store.live([],window,signal()),[]);assert.equal(calls,2);
   assert.deepEqual(store.quarantineStatus(),{open:3,held:0,countedAt:f.now},'recorded by the retry, counted by the same selection');
   assert.equal(f.captures.length,1,'one Sentry event across three record attempts and three selections');
   const [held]=f.captures;assert.equal(held.fields.streamId,id(1001));assert.equal(held.fields.durable,false);assert.match(held.fields.quarantineId,UUID);
   assert.equal(held.fields.quarantineId,await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine WHERE stream_id=?').bind(id(1001)).first('quarantine_id'));
   // A failed selection keeps the last count and its time.
   const last=store.quarantineStatus();before=async sql=>{if(sql.includes('public__stream s'))throw Error('selection unavailable');};
   await advance(30000);await assert.rejects(store.live([],window,signal()),/unavailable/);assert.deepEqual(store.quarantineStatus(),last);
   before=null;assert.equal(f.pgCalls,0);
   t.diagnostic(JSON.stringify({case:'quarantine-count-on-continuous-selection',requestsPerSelection:1,rowsReadNoQuarantine:emptyReads,rowsReadTwoQuarantines:twoReads}));
  });
  // Review round 1 on #1379: a hold ended by a successful record must not read
  // as cleared before a count that includes it, or a failed selection after the
  // record leaves {open:0,held:0} and /monitor reports nothing with a quarantine open.
  await t.test('a recorded quarantine stays held until a selection sent after its record counts it, whatever selections fail in between',async()=>{
   const clear=()=>{const {open,held}=store.quarantineStatus();return !open&&!held;};
   const failSelection=sql=>{if(sql.includes('public__stream s'))throw Error('selection unavailable');};
   // The reviewer's sequence: counted 0, the first record attempt fails, the retry lands, its selection fails.
   await reset();await store.live([],window,signal());assert.deepEqual(store.quarantineStatus(),{open:0,held:0,countedAt:f.now});
   let refused=0;before=async sql=>{if(sql.includes(recordSQL)&&++refused<=1)throw Error('quarantine write unavailable');};
   await assert.rejects(store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost'),/unavailable/);
   assert.equal(clear(),false,'held before the record lands');
   before=async sql=>failSelection(sql);
   await advance(30000);await assert.rejects(store.live([],window,signal()),/unavailable/);
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_chat_quarantine').first('n'),1,'the retry recorded it');
   assert.deepEqual(store.quarantineStatus(),{open:0,held:1,countedAt:f.now-30000},'recorded, not yet counted: still held');assert.equal(clear(),false);
   await advance(30000);await assert.rejects(store.live([],window,signal()),/unavailable/);assert.equal(clear(),false,'stays held across failed selections');
   before=null;await advance(30000);assert.deepEqual(await store.live([],window,signal()),[]);
   assert.deepEqual(store.quarantineStatus(),{open:1,held:0,countedAt:f.now},'counted by a selection sent after the record');
   // A record that lands on its first attempt is held until counted too.
   await reset();await store.live([],window,signal());assert.equal(clear(),true);
   await store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost');
   assert.deepEqual(store.quarantineStatus(),{open:0,held:1,countedAt:f.now},'recorded at once, not yet counted');
   before=async sql=>failSelection(sql);await advance(30000);await assert.rejects(store.live([],window,signal()),/unavailable/);assert.equal(clear(),false);
   before=null;await advance(30000);await store.live([],window,signal());assert.deepEqual(store.quarantineStatus(),{open:1,held:0,countedAt:f.now});
   // A released quarantine leaves the count at the next selection.
   await d1.prepare('DELETE FROM app_chat_quarantine').run();await advance(30000);await store.live([],window,signal());assert.equal(clear(),true);
   before=null;assert.equal(f.pgCalls,0);
  });
  // Review round 2 on #1379: guards the sequence fence in live(). A selection
  // that read its count before a record landed, but answers after it, has not
  // counted that quarantine, so its answer must not retire the hold.
  await t.test('a selection sent before a record lands does not retire it, even when its answer arrives after the record',async()=>{
   const clear=()=>{const {open,held}=store.quarantineStatus();return !open&&!held;};
   await reset();await store.live([],window,signal());assert.equal(clear(),true);
   let release,read;const answered=new Promise(resolve=>release=resolve),counted=new Promise(resolve=>read=resolve);
   // The count is read in D1 before the record; its answer is held until the record has landed.
   after=async sql=>{if(sql.includes('public__stream s')){read();await answered;}};
   await advance(30000);const pending=store.live([],window,signal());await counted;after=null;
   await store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost');
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_chat_quarantine').first('n'),1,'the record landed while the selection was in flight');
   release();await pending;
   assert.deepEqual(store.quarantineStatus(),{open:0,held:1,countedAt:f.now},'counted 0 before the record: the recorded quarantine stays held');assert.equal(clear(),false);
   // A failed selection afterwards still cannot clear it; the next successful one counts it.
   before=async sql=>{if(sql.includes('public__stream s'))throw Error('selection unavailable');};
   await advance(30000);await assert.rejects(store.live([],window,signal()),/unavailable/);assert.equal(clear(),false);
   before=null;await advance(30000);await store.live([],window,signal());
   assert.deepEqual(store.quarantineStatus(),{open:1,held:0,countedAt:f.now},'counted by a selection sent after the record');
   assert.equal(f.pgCalls,0);
  });
  // Automatic release (Oct 15). A quarantined batch carries a deadline
  // statement, so once that deadline has passed it has either committed or
  // never will: the outcome is settled and an operator release only clears the
  // row. About five a day stopped live chat until someone noticed. The daemon
  // now releases each quarantine itself once it is older than
  // CHAT_QUARANTINE_AUTO_RELEASE_MINUTES (default 5), through the operator's
  // release batch. Oct 30: after 3 releases of a stream in 24 hours its next
  // quarantine used to stay open for up to a day and stopped a live broadcast's
  // chat; it now waits 30 minutes instead.
  const releasedRows=async()=>(await d1.prepare('SELECT stream_id,quarantine_id FROM app_chat_quarantine_release ORDER BY quarantine_id').all()).results;
  const marker=(n,at,stream=1)=>d1.prepare('INSERT INTO app_chat_quarantine_release(stream_id,quarantine_id,reason,quarantined_at,released_at) VALUES(?,?,?,?,?)')
   .bind(id(1000+stream),id(9100+10*stream+n),'Unknown chat commit outcome; reconcile before any retry: earlier',stamp(at-60000),stamp(at)).run();
  const durable=(n,at=NOW,stream=1)=>d1.prepare('INSERT INTO app_chat_quarantine(quarantine_id,stream_id,reason,quarantined_at) VALUES(?,?,?,?)')
   .bind(id(9000+n),id(1000+stream),'Unknown chat commit outcome; reconcile before any retry: other process',stamp(at)).run();
  const releaseSQL='DELETE FROM app_chat_quarantine';
  await t.test('the daemon releases a quarantine once it is older than the delay, with the operator release batch; the stream then gets a new session',async()=>{
   await reset();const {p,seen,saved}=await unknownLiveFlush();
   const [open]=(await d1.prepare('SELECT quarantine_id,quarantined_at FROM app_chat_quarantine').all()).results;
   const statements=[],counting=before;before=async sql=>{statements.push(sql);await counting(sql);};
   await advance(240000);await p.reconcile();await tick();
   assert.equal(statements.filter(v=>v.includes('public__stream s')).length,1);assert.equal(statements.filter(v=>v.includes(releaseSQL)).length,0,'not yet due: no release request');
   assert.equal((await quarantines()).length,1);assert.equal(f.requests.length,1);
   statements.length=0;await advance(60001);await p.reconcile();await tick();before=counting;
   assert.equal(statements.filter(v=>v.includes('public__stream s')).length,1,'the due quarantine rides the one selection');
   assert.equal(statements.filter(v=>v.includes(releaseSQL)).length,1,'one release batch');
   assert.deepEqual(await quarantines(),[]);assert.deepEqual(await releasedRows(),[{stream_id:id(1001),quarantine_id:open.quarantine_id}],'the operator release marker');
   assert.deepEqual(await state(),saved,'the release touches no chat state');assert.equal((await logical(true)).chat_event.length,3);
   const line=f.logs.find(v=>v.k==='info'&&v.a[0]==='chat.store: quarantine released automatically');
   assert.deepEqual(line?.a[1],{streamId:id(1001),quarantineId:open.quarantine_id,quarantinedAt:open.quarantined_at,afterMinutes:5,openQuarantines:0});
   await advance(30000);await p.reconcile();await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);
   assert.equal(seen.activations,2,'eligible again: a new session');const s=await state();assert.equal(s.status,'completed');assert.equal(s.total_messages_seen,3);
   assert.equal((await logical(true)).chat_event.length,3,'the replayed page deduplicates');
   assert.equal(f.captures.length,1,'no further Sentry event');assert.equal(f.pgCalls,0);
  });
  // Failure modes: a capped quarantine released before the 30 minutes; one still
  // open after them; a capped stream holding back another stream's due quarantine;
  // one pass releasing more than 2, or a stream's second release in a pass
  // skipping the cap.
  await t.test('a stream released 3 times in 24 hours waits 30 minutes and then gets a new session; a stream this process still holds stays quarantined',async()=>{
   await reset();const {p,seen,saved}=await unknownLiveFlush();
   const [open]=(await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine').all()).results;
   for(const n of [1,2,3])await marker(n,NOW-3600000*n);
   await advance(600000);await p.reconcile();await tick();
   assert.equal((await quarantines()).length,1,'10 minutes old: past the 5-minute delay, inside the capped one');assert.equal(f.requests.length,1);
   await advance(1260001);await p.reconcile();await tick();
   assert.deepEqual(await quarantines(),[],'31 minutes old: released');
   assert.equal(f.logs.find(v=>v.a[0]==='chat.store: quarantine released automatically')?.a[1].afterMinutes,31,'the wait it had, not the usual delay');
   assert.ok((await releasedRows()).some(v=>v.quarantine_id===open.quarantine_id),'the operator release marker');assert.equal((await releasedRows()).length,4);
   assert.deepEqual(await state(),saved,'the release touches no chat state');
   await advance(30000);await p.reconcile();await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);
   assert.equal(seen.activations,2,'eligible again: a new session');
   // At most 2 per pass, oldest first, and a stream's second release in one pass still meets the cap.
   await reset();for(const n of [2,3])await stream(n,{status:'live'});
   for(const k of [1,2])for(const n of [1,2,3])await marker(n,NOW-60000*n,k);
   await durable(1,NOW-3600000,1);await durable(2,NOW-3500000,2);await durable(3,NOW-1800000,3);
   await marker(1,NOW-60000,3);await marker(2,NOW-120000,3);await durable(4,NOW-1700000,3);
   await store.live([],window,signal());
   assert.deepEqual((await quarantines()).map(v=>v.stream_id),[id(1003),id(1003)],'the two capped streams past 30 minutes');
   await store.live([],window,signal());
   assert.deepEqual((await quarantines()).map(v=>v.stream_id),[id(1003)],'2 earlier releases: one more, not two');
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_chat_quarantine_release WHERE stream_id=?').bind(id(1003)).first('n'),3);
   await advance(100001);await store.live([],window,signal());
   assert.deepEqual(await quarantines(),[],'the last one is capped now, and past 30 minutes');
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_chat_quarantine_release WHERE stream_id=?').bind(id(1003)).first('n'),4);
   // A capped stream inside its 30 minutes never holds back another stream's due quarantine.
   await reset();await stream(2,{status:'live'});for(const n of [1,2,3])await marker(n,NOW-60000*n,1);
   await durable(1,NOW-600000,1);await durable(2,NOW-400000,2);
   await store.live([],window,signal());assert.deepEqual((await quarantines()).map(v=>v.stream_id),[id(1001)]);
   // This process holds the stream in memory (its newest record has not landed): its older durable quarantine stays.
   await reset();await stream(1,{status:'live'});await durable(1,NOW-3600000);
   let refused=true;before=async sql=>{if(sql.includes(recordSQL)&&refused)throw Error('quarantine write unavailable');};
   await assert.rejects(store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost'),/unavailable/);
   await advance(600000);assert.deepEqual(await store.live([],window,signal()),[]);
   assert.deepEqual((await quarantines()).length,1,'held here: nothing released');assert.deepEqual(await releasedRows(),[]);
   // Once its record lands, both are past the delay (the hold keeps its original time) and both are released.
   refused=false;await advance(30000);await store.live([],window,signal());before=null;
   assert.deepEqual(await quarantines(),[]);assert.equal((await releasedRows()).length,2);
   assert.equal(f.logs.filter(v=>v.a[0]==='chat.store: quarantine released automatically').length,2);assert.equal(f.pgCalls,0);
  });
  // The cap counts 24 hours, not a stream's whole history. Failure modes: the
  // selection or the batch reading every marker, which would hold each later
  // quarantine of a once-capped stream for 30 minutes (or list it at 5 and refuse it).
  await t.test('release markers older than 24 hours do not count toward the cap, in the selection or the batch',async()=>{
   const run=async ages=>{await reset();await stream(1,{status:'live'});await durable(1,NOW-360000);for(const [n,age] of ages.entries())await marker(n+1,NOW-age);await store.live([],window,signal());};
   const day=86400000;
   await run([day+60000,day+120000,day+180000]);
   assert.deepEqual(await quarantines(),[],'three markers just past 24 hours: a 6-minute-old quarantine is released');
   assert.equal((await releasedRows()).length,4,'through the real batch, marker included');
   await run([3600000,day+60000,day+120000]);
   assert.deepEqual(await quarantines(),[],'one marker inside the window and two outside');assert.equal((await releasedRows()).length,4);
   await run([3600000,7200000,day+60000]);
   assert.deepEqual(await quarantines(),[],'two inside and one outside: not at the cap yet');assert.equal((await releasedRows()).length,4);
   await run([3600000,7200000,day-60000]);
   assert.equal((await quarantines()).length,1,'the third marker inside the window, by a minute: capped');assert.equal((await releasedRows()).length,3);
   assert.equal(f.logs.some(v=>v.k==='warn'),false);assert.equal(f.pgCalls,0);
  });
  // Review r1 #2: the cap came from the selection's snapshot only, so a release
  // landing between the selection and the automatic batch made a fourth. Both
  // sides: the batch refuses a quarantine younger than the capped delay, and
  // releases one older than it.
  await t.test('a release landing between the selection and the automatic batch: a young quarantine waits, one past the capped delay is released',async()=>{
   const race=async age=>{
    await reset();await stream(1,{status:'live'});await durable(1,NOW-age);for(const n of [1,2])await marker(n,NOW-60000*n);
    let raced=false;before=async sql=>{if(sql.includes(releaseSQL)&&!raced){raced=true;await marker(3,f.now-1000);}};
    assert.deepEqual(await store.live([],window,signal()),[]);before=null;assert.equal(raced,true,'the selection listed it');
   };
   const marked=()=>d1.prepare('SELECT count(*) n FROM app_chat_quarantine_release WHERE quarantine_id=?').bind(id(9001)).first('n');
   await race(600000);
   assert.equal((await quarantines()).length,1,'the third release landed first: nothing deleted');
   assert.equal(await marked(),0,'no marker written');
   assert.equal(f.logs.some(v=>v.a[0]==='chat.store: quarantine released automatically'),false);
   assert.equal(f.logs.some(v=>v.k==='warn'),false,'a refused release is a definite outcome, not an unknown one');
   await race(1860000);
   assert.deepEqual(await quarantines(),[],'past the capped delay the cap no longer holds it');
   assert.equal(await marked(),1,'marker and delete stay one batch');
   assert.equal(f.logs.some(v=>v.a[0]==='chat.store: quarantine released automatically'),true);assert.equal(f.pgCalls,0);
  });
  await t.test('an automatic release whose outcome is unknown is logged, never fails the reconcile, and the next selection settles it',async()=>{
   // Committed, acknowledgement lost: nothing is due at the next selection.
   await reset();const {p,seen}=await unknownLiveFlush();
   after=async sql=>{if(sql.includes(releaseSQL)){after=null;throw Error('lost release acknowledgement');}};
   await advance(300001);await p.reconcile();await tick();
   assert.deepEqual(await quarantines(),[],'it committed');
   const warned=f.logs.find(v=>v.k==='warn'&&v.a[0]==='chat.store: automatic quarantine release outcome unknown; the next selection retries it if it is still open');
   assert.equal(warned?.a[1].streamId,id(1001));assert.match(warned?.a[1].error??'',/lost release acknowledgement/);
   await advance(30000);await p.reconcile();await settleUntil(()=>f.requests.length===2&&p.size()===0&&p.activeIds().size===0);assert.equal(seen.activations,2);
   // Never sent: the next selection lists it again and releases it.
   await reset();await stream(1,{status:'live'});await durable(1);await durable(2);
   let refusals=0;before=async sql=>{if(sql.includes(releaseSQL)&&++refusals===1)throw Error('release unavailable');};
   await advance(300001);assert.deepEqual(await store.live([],window,signal()),[]);
   assert.equal(refusals,1,'one failure ends the pass');assert.equal((await quarantines()).length,2);
   await advance(30000);await store.live([],window,signal());before=null;assert.equal(refusals,3);assert.deepEqual(await quarantines(),[]);
   assert.equal(f.captures.length,0,'release failures only log');
   // Review r2: a receipt that reports changes but drops its RETURNING rows is an unknown outcome, not a no-op.
   await reset();await stream(1,{status:'live'});await durable(1);
   mutate=(out,sql)=>sql.includes(releaseSQL)?out.map((v,i)=>i<2?{...v,results:[]}:v):out;
   await advance(300001);assert.deepEqual(await store.live([],window,signal()),[]);mutate=null;
   assert.deepEqual(await quarantines(),[],'it committed');assert.equal(f.logs.some(v=>v.a[0]==='chat.store: quarantine released automatically'),false);
   assert.match(f.logs.find(v=>v.k==='warn'&&/automatic quarantine release outcome unknown/.test(v.a[0]))?.a[1].error??'',/receipt/);
   assert.equal(f.pgCalls,0);
  });
  await t.test('CHAT_QUARANTINE_AUTO_RELEASE_MINUTES sets the delay; off or an invalid value keeps every quarantine for an operator',async()=>{
   const run=async value=>{
    process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES=value;
    try{await reset();}finally{delete process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES;}
    await stream(1,{status:'live'});await durable(1);
   };
   await run('2');await advance(120001);await store.live([],window,signal());assert.deepEqual(await quarantines(),[]);
   assert.equal(f.logs.find(v=>v.a[0]==='chat.store: quarantine released automatically')?.a[1].afterMinutes,2);
   // Review r1 #1: an empty value is invalid too, not the default.
   for(const value of ['off','0','1441','5m','',' 5']){
    await run(value);await advance(86400000);const statements=[];before=async sql=>{statements.push(sql);};
    await store.live([],window,signal());before=null;
    assert.equal((await quarantines()).length,1,value+': kept');assert.equal(statements.filter(v=>v.includes(releaseSQL)).length,0);
    assert.equal(f.logs.some(v=>v.k==='warn'&&/CHAT_QUARANTINE_AUTO_RELEASE_MINUTES/.test(v.a[0])),value!=='off','an invalid value is logged once');
   }
   // The capped delay never undercuts a longer setting.
   await run('60');for(const n of [1,2,3])await marker(n,f.now-60000*n);await advance(1860001);await store.live([],window,signal());assert.equal((await quarantines()).length,1,'31 minutes old under a 60-minute setting');
   await advance(1740000);await store.live([],window,signal());assert.deepEqual(await quarantines(),[]);
   process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES='off';
   try{await reset();}finally{delete process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES;}
   await stream(1,{status:'live'});await store.quarantine(id(1001),'Unknown chat commit outcome; reconcile before any retry: lost');
   assert.equal(f.captures.at(-1).fields.autoReleaseAfterMinutes,null,'Sentry says no automatic release is coming');assert.equal(f.pgCalls,0);
   // Off means off for a capped stream too: Math.max(null,30) is 30, so a capped
   // cutoff computed without the explicit null check would release this one.
   process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES='off';
   try{await reset();}finally{delete process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES;}
   await stream(1,{status:'live'});await durable(1,NOW-86400000);for(const n of [1,2,3])await marker(n,NOW-60000*n);
   const statements=[];before=async sql=>{statements.push(sql);};await store.live([],window,signal());before=null;
   assert.equal((await quarantines()).length,1,'off, three markers and a day old: kept');assert.equal(statements.filter(v=>v.includes(releaseSQL)).length,0);assert.equal((await releasedRows()).length,3);
  });
  // Sentry is bounded per stream, not per quarantine: a stream looping at the
  // capped delay would otherwise send 48 events a day from the shared 5K/month
  // quota. Failure modes: a capped quarantine sending the regular event too, a
  // second capped event, or silence while automatic release is off.
  const regular='chat.store: chat stream quarantined after an unknown commit outcome',capped='chat.store: chat stream reached the automatic quarantine release cap';
  const lost='Unknown chat commit outcome; reconcile before any retry: lost',sent=()=>f.captures.map(v=>v.msg===regular?'regular':v.msg===capped?'capped':v.msg);
  await t.test('Sentry hears of the first 3 quarantines of a stream in 24 hours one by one, of the 4th as one capped event, and of later ones not at all',async()=>{
   await reset();const ids=[];
   for(const wait of [300001,300001,300001,1800001,1800001]){
    await store.quarantine(id(1001),lost);ids.push(await d1.prepare('SELECT quarantine_id FROM app_chat_quarantine').first('quarantine_id'));
    await advance(wait);await store.live([],window,signal());assert.deepEqual(await quarantines(),[],'released after its delay');await advance(30000);
   }
   assert.deepEqual(sent(),['regular','regular','regular','capped'],'the 5th sends nothing');
   assert.deepEqual(f.captures[3].fields,{streamId:id(1001),quarantineId:ids[3],cappedAfterMinutes:30,inspect:'tsukimi-worker chat-quarantine --stream-id '+id(1001),autoReleaseAfterMinutes:5});
   assert.equal(f.captures[3].err.message,'Chat stream quarantine waits for the capped release delay');
   assert.deepEqual(f.captures[3].fingerprint,['chat-quarantine-capped',id(1001)],'per stream, or the SDK drops a second stream\'s event as a duplicate');
   assert.equal(f.captures[0].fingerprint,undefined,'regular events keep their one Sentry issue');
   // Another stream keeps its own count, and an emptied window starts over.
   await stream(2,{status:'live'});await store.quarantine(id(1002),lost);assert.equal(sent().at(-1),'regular');assert.equal(f.captures.at(-1).fields.streamId,id(1002));
   await advance(86400000);await store.quarantine(id(1001),lost);assert.deepEqual(sent().slice(4),['regular','regular']);
   // A first record that fails reports its failure as before, even at the cap.
   await reset();for(const n of [1,2,3,4])await marker(n,NOW-60000*n);
   let refused=true;before=async sql=>{if(sql.includes(recordSQL)&&refused)throw Error('quarantine write unavailable');};
   await assert.rejects(store.quarantine(id(1001),lost),/unavailable/);assert.deepEqual(sent(),['regular']);assert.equal(f.captures[0].fields.durable,false);
   refused=false;await store.live([],window,signal());before=null;assert.equal((await quarantines()).length,1);assert.deepEqual(sent(),['regular'],'its retry sends nothing');
   // With automatic release off every quarantine waits for an operator, so each one is reported.
   process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES='off';
   try{await reset();}finally{delete process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES;}
   for(const n of [1,2,3,4,5])await marker(n,NOW-60000*n);
   await store.quarantine(id(1001),lost);await store.quarantine(id(1001),lost);
   assert.deepEqual(sent(),['regular','regular']);assert.equal(f.captures[1].fields.autoReleaseAfterMinutes,null);assert.equal(f.pgCalls,0);
  });
  // Failure mode: a hold whose record has not landed, on a stream the pool no
  // longer runs. Finished 'completed' here, its row outlives a restart that loses
  // the hold, and default backfill then skips a stream it would have replayed.
  await t.test('orphan heal leaves a stream this process holds in memory, alongside the running sessions it is given',async()=>{
   await reset();await stream(1,{status:'ended'});for(const n of [2,3])await stream(n,{status:'ended'});
   for(const n of [1,2,3])await put('chat_ingest_state',{stream_id:id(1000+n),mode:'live',status:'active',updated_at:stamp(NOW-7200000)});
   let refused=true;before=async sql=>{if(sql.includes(recordSQL)&&refused)throw Error('quarantine write unavailable');};
   await assert.rejects(store.quarantine(id(1001),lost),/unavailable/);
   assert.deepEqual(await store.healOrphans([id(1002)],signal()),[id(1003)]);
   assert.equal((await state()).status,'active','held: not finished');
   refused=false;await store.live([],window,signal());before=null;
   assert.equal((await state()).status,'error','its record lands as usual');assert.equal(f.pgCalls,0);
  });
  await t.test('a quarantine receipt without a valid release count is an unknown outcome: the hold stays and the next selection records it',async()=>{
   for(const recent of [undefined,'3',-1,5,1.5]){
    await reset();
    mutate=(out,sql)=>sql.includes(recordSQL)?out.map((v,i)=>i===2?{...v,results:v.results.map(row=>{const copy={...row,recent};if(recent===undefined)delete copy.recent;return copy;})}:v):out;
    await assert.rejects(store.quarantine(id(1001),lost),/unknown chat commit outcome/i);mutate=null;
    assert.equal(store.quarantineStatus().held,1,String(recent)+': still held');assert.deepEqual(sent(),['regular']);assert.equal(f.captures[0].fields.durable,false);
    assert.deepEqual(await store.live([],window,signal()),[]);assert.equal(store.quarantineStatus().held,0);assert.equal(store.quarantineStatus().open,1);assert.equal((await quarantines()).length,1);
   }
   assert.equal(f.pgCalls,0);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
