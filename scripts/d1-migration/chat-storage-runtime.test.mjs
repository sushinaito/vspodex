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
const sources=Object.fromEntries(Object.entries({ingest:'b2f27cd8989c25232e77586c6429f5bacf9160633a5254fdde0eda75ba3161cd',persistence:'70374b261acaba1162d469f4856057913316eb90282c89f21ebbc36dfd8051c0','roster-cache':'679aa94916ba409802e1ceae5f8fb3be192632f19e779baa9f2b266c1769b6bc'}).map(([name,sha])=>{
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
// Distinct USD 1 Super Chats and archived-replay pages; `next` keeps the replay walking.
const paid=(n,name='Viewer')=>({addChatItemAction:{item:{liveChatPaidMessageRenderer:{id:'paid-'+n,timestampUsec:String((NOW+n)*1000),authorExternalChannelId:'UCviewer'+n,authorName:{simpleText:name},authorPhoto:photo,purchaseAmountText:{simpleText:'$1.00'},message:{runs:[{text:'thanks '+n}]},headerBackgroundColor:4279592384,headerTextColor:4294967295,bodyBackgroundColor:4280191205,bodyTextColor:4294967295,authorNameTextColor:3019898879,timestampColor:2164260863}}}});
const replayPage=(actions,next)=>({continuationContents:{liveChatContinuation:{continuations:[next?{liveChatReplayContinuationData:{continuation:next}}:{playerSeekContinuationData:{continuation:'end'}}],actions:actions.map(a=>({replayChatItemAction:{actions:[a],videoOffsetTimeMsec:'0'}}))}}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('actual chat ingestion and roster: native workerd D1 with original PostgreSQL and installed Masterchat',async t=>{
 const f=globalThis.__chatStorage={now:NOW,db:null,allowPg:false,pgCalls:0,logs:[],requests:[],post:null,sleeps:[]};
 const dir=mkdtempSync(tmpdir()+'/d1-chat-storage-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {createD1ChatStore} from './apps/worker/src/lib/chat/d1-store.ts';",
   "export {ingestStream,persistEvents} from './apps/worker/src/lib/chat/ingest.ts';",
   "export {RosterCache} from './apps/worker/src/lib/chat/roster-cache.ts';",
   "export {createChatFlusher} from './apps/worker/src/lib/chat/flush.ts';",
   "export {ingestStream as sourceIngest,persistEvents as sourcePersist} from 'original-chat-ingest';",
   "export {chatFlushStatement as sourceFlush} from 'original-chat-persistence';",
   "export {RosterCache as SourceRoster} from 'original-chat-roster-cache';",
   "export {Masterchat} from 'masterchat';export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],define:{'process.env.CHAT_ITERATE_RETRY_BASE_MS':'"0"'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__chatStorage.now]));}static now(){return globalThis.__chatStorage.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const performance=new Proxy(globalThis.performance,{get(t,k){if(k==='now')return()=>t.now()+(globalThis.__chatStorage.monotonicSkew||0);const v=Reflect.get(t,k);return typeof v==='function'?v.bind(t):v;}});"},
   plugins:[{name:'offline-chat',setup(b){
    b.onResolve({filter:/^original-chat-/},a=>({path:a.path.replace('original-chat-',''),namespace:'oracle'}));
    b.onResolve({filter:/^\.\/(?:persistence|roster-cache)$/},a=>a.namespace==='oracle'?{path:a.path.slice(2),namespace:'oracle'}:undefined);
    b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:sources[a.path],loader:'ts',resolveDir:root+'apps/worker/src/lib/chat'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__chatStorage;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__chatStorage.logs.push({k,a})]));export async function sleep(ms,signal){globalThis.__chatStorage.sleeps.push(ms);}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  r.Masterchat.prototype.post=async function(url,body){f.requests.push({url,video:this.videoId,channel:this.channelId});return f.post(this,url,body);};
  r.Masterchat.prototype.get=async()=>{throw Error('Unexpected watch metadata HTTP');};
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','channel_platform_link','stream','chat_event','chat_ingest_state'];
  for(const name of names){
   const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+quote(name)+'('+defs.join(',')+')');
   for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);
  }
  for(const name of names)for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===name).constraints.filter(c=>c.kind==='f'&&names.includes(c.refTable)))await pg.exec('ALTER TABLE '+quote(name)+' ADD '+c.definition);
  const pgDb=r.drizzle(pg),sourceDb=new Proxy(pgDb,{get(target,key){if(key==='execute')return async(...args)=>(await target.execute(...args)).rows;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});f.db=sourceDb;
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'chat-storage',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'chat-storage-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'")).run();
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
  const reset=async()=>{
   before=after=mutate=null;f.db=sourceDb;
   for(const table of ['chat_event','chat_ingest_state','stream','channel_platform_link','channel']){await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('DELETE FROM '+table);}
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();f.now=NOW;f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.sleeps=[];f.post=async()=>page([]);
   await person(1);await put('stream',{id:id(1001),channel_id:id(1),platform:'youtube',platform_video_id:'video-1',title:'Chat',status:'live',actual_start_at:stamp(NOW-60000)});
   store=r.createD1ChatStore(binding);calls=bytes=reads=writes=0;
  };
  await t.test('native construction, empty persist and incomplete injection are inert',async()=>{
   await reset();assert.equal(store.storage,'d1');assert.equal(calls,0);assert.equal(await store.persistEvents([]),0);assert.equal(calls,0);
   assert.throws(()=>r.createD1ChatStore({}),/binding/i);await assert.rejects(r.ingestStream({...opts(store),store:{storage:'d1'}}),/store/i);
   assert.throws(()=>new r.RosterCache(300000,{storage:'d1'}),/store/i);assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('an explicitly native ingestion cannot use a PostgreSQL roster cache',async()=>{
   await reset();await assert.rejects(r.ingestStream({...opts(),store}),/roster/i);assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('final-state transitions preserve old errors, truncation and missing-row behavior',async()=>{
   await reset();await put('chat_ingest_state',{stream_id:id(1001),mode:'live',status:'error',error_message:'old error'});
   await store.finish(id(1001),'completed');assert.equal((await state()).error_message,'old error');
   await store.finish(id(1001),'error','x'.repeat(700));assert.equal((await state()).error_message.length,500);
   await store.finish(id(1001),'skipped','y'.repeat(700));assert.equal((await state()).error_message.length,700);
   await store.finish(id(9999),'completed');assert.equal(await d1.prepare('SELECT count(*) n FROM public__chat_ingest_state').first('n'),1);
  });
  await t.test('atomic CTE parity for duplicates, per-session counters and null timestamp preservation',async()=>{
   await reset();await put('chat_ingest_state',{stream_id:id(1001),mode:'live',status:'active',events_persisted:7,last_event_ts:stamp(NOW-1000)});
   const rows=[event(1),event(1),event(2,{eventType:'superchat',amountMicros:45000000000,currency:'JPY'})];
   await store.flush(id(1001),rows,snap(10,null));await pgDb.execute(r.sourceFlush(pgDb,id(1001),rows,snap(10,null)));
   assert.deepEqual(await logical(true),await logical(false));assert.equal((await state()).events_persisted,9);
   await store.flush(id(1001),[event(1),event(3)],snap(11));await pgDb.execute(r.sourceFlush(pgDb,id(1001),[event(1),event(3)],snap(11)));
   await store.flush(id(1001),[],snap(12));await pgDb.execute(r.sourceFlush(pgDb,id(1001),[],snap(12)));
   assert.deepEqual(await logical(true),await logical(false));assert.equal((await state()).events_persisted,10);assert.equal(f.pgCalls,0);
  });
  await t.test('missing state inserts events exactly like the original CTE',async()=>{
   await reset();await store.flush(id(1001),[event(1)],snap(1));await pgDb.execute(r.sourceFlush(pgDb,id(1001),[event(1)],snap(1)));
   assert.deepEqual(await logical(true),await logical(false));assert.equal(await state(),null);
  });
  await t.test('late state failure and late event FK failure roll back the whole flush',async()=>{
   await reset();await store.active(id(1001),'live');
   await d1.prepare("CREATE TRIGGER reject_chat_state BEFORE UPDATE ON public__chat_ingest_state BEGIN SELECT RAISE(ABORT,'fixture aggregate failure');END").run();
   try{await assert.rejects(store.flush(id(1001),[event(1)],snap(1)),/aggregate failure/);}finally{await d1.prepare('DROP TRIGGER reject_chat_state').run();}
   assert.equal((await logical(true)).chat_event.length,0);assert.equal((await state()).events_persisted,0);
   await assert.rejects(store.flush(id(1001),[event(1),event(2,{authorChannelUuid:id(999)})],snap(2)),/FOREIGN KEY/i);
   assert.equal((await logical(true)).chat_event.length,0);assert.equal((await state()).events_persisted,0);
  });
  await t.test('read-only final deadline check rolls back a transaction without guard-row writes',async()=>{
   await reset();await store.active(id(1001),'live');
   await d1.prepare('CREATE TRIGGER expire_chat AFTER INSERT ON public__chat_event BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   try{await assert.rejects(store.flush(id(1001),[event(1)],snap(1)),/malformed JSON|expired/i);}finally{await d1.prepare('DROP TRIGGER expire_chat').run();}
   assert.equal((await logical(true)).chat_event.length,0);assert.equal((await state()).events_persisted,0);
  });
  await t.test('lost commit acknowledgement retains the prefix and retry adds zero duplicates or counters',async()=>{
   await reset();await store.active(id(1001),'live');let n=1;
   const flusher=r.createChatFlusher(()=>snap(n),(rows,s)=>store.flush(id(1001),rows,s));flusher.add(event(1));
   after=async sql=>{if(sql.includes('INSERT INTO public__chat_event'))throw Error('lost chat receipt');};calls=0;
   await assert.rejects(flusher.flush(),/lost chat receipt/);assert.equal(calls,1);assert.equal(flusher.size,1);assert.equal((await state()).events_persisted,1);
   after=null;await flusher.flush();assert.equal(flusher.size,0);assert.equal((await state()).events_persisted,1);const saved=calls;await flusher.flush();assert.equal(calls,saved,'unchanged snapshot makes no SQL');
   n=2;await flusher.flush();assert.equal((await state()).total_messages_seen,2);assert.equal((await state()).events_persisted,1);
  });
  await t.test('concurrent duplicate flushes preserve exact inserted count',async()=>{
   await reset();await store.active(id(1001),'live');await Promise.all([store.flush(id(1001),[event(1),event(2)],snap(2)),store.flush(id(1001),[event(2),event(3)],snap(2))]);
   assert.equal((await state()).events_persisted,3);assert.equal((await logical(true)).chat_event.length,3);
  });
  await t.test('standalone sweep dedup keeps aggregate state unchanged and preserves optional fields',async()=>{
   await reset();await store.active(id(1001),'live');const saved=await state();const rows=[event(1,{id:id(701),isOwner:true,isModerator:false,isVerified:true,authorChannelUuid:id(1),authorPhotoUrl:'https://example.invalid/photo.png',bodyBackgroundColor:'#123456',tsOffsetSeconds:6,createdAt:new Date(NOW-3000)}),event(2,{eventType:'super_sticker',amountMicros:-1000000,currency:'USD'})];
   assert.equal(await r.persistEvents(rows,store),2);assert.equal(await r.persistEvents(rows,store),0);
   await oracle(()=>r.sourcePersist(rows));assert.deepEqual((await logical(true)).chat_event,(await logical(false)).chat_event);assert.deepEqual(await state(),saved);
  });
  await t.test('session start resets counters and preserves event history and last event timestamp',async()=>{
   await reset();await put('chat_ingest_state',{stream_id:id(1001),mode:'replay',status:'error',events_persisted:99,total_messages_seen:100,last_event_ts:stamp(NOW-5000),error_message:'old failure'});
   await r.persistEvents([event(1)],store);await oracle(()=>r.sourcePersist([event(1)]));const native=opts(store);await native.rosterCache.refresh();await r.ingestStream(native);
   const original=opts();original.rosterCache=new r.SourceRoster();await oracle(async()=>{await original.rosterCache.refresh();await r.sourceIngest(original);});
   assert.deepEqual(await logical(true),await logical(false));assert.equal((await state()).events_persisted,0);assert.equal((await state()).last_event_ts,stamp(NOW-5000));assert.equal((await logical(true)).chat_event.length,1);
  });
  await t.test('actual parser, filters and >100-event batching match original ingestion without PostgreSQL fallback',async()=>{
   await reset();await person(2);const actions=Array.from({length:105},(_,i)=>message(i+1));actions.push(message(200,'UCanonymous'),message(201,'UCtalent2'),message(202,'UCmoderator',{icon:{iconType:'MODERATOR'}}));
   f.post=async()=>page(actions);const native=opts(store);await native.rosterCache.refresh();calls=bytes=reads=writes=0;await r.ingestStream(native);
   assert.equal(f.pgCalls,0);assert.equal(f.requests.length,1);assert.equal((await state()).status,'completed');assert.equal((await state()).total_messages_seen,108);assert.equal((await state()).events_persisted,107);
   assert.ok(calls<=4);t.diagnostic(JSON.stringify({case:'107-selected-events-actual-ingest',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,syntheticMasterchatHTTP:f.requests.length}));
   const original=opts();original.rosterCache=new r.SourceRoster();await oracle(async()=>{await original.rosterCache.refresh();await r.sourceIngest(original);});assert.deepEqual(await logical(true),await logical(false));
  });
  await t.test('terminal provider verdict and transient retry preserve original lifecycle',async()=>{
   for(const terminal of [true,false]){
    await reset();let attempt=0;f.post=async()=>{attempt++;if(terminal)return{contents:{messageRenderer:{text:{runs:[{text:'Chat is disabled for this live stream.'}]}}}};if(attempt===1)throw Error('temporary parser failure');return page([message(1)]);};
    const native=opts(store);await native.rosterCache.refresh();await r.ingestStream(native);assert.equal((await state()).status,terminal?'skipped':'completed');const nativeCalls=attempt;attempt=0;
    const original=opts();original.rosterCache=new r.SourceRoster();await oracle(async()=>{await original.rosterCache.refresh();await r.sourceIngest(original);});assert.deepEqual(await logical(true),await logical(false));assert.equal(attempt,nativeCalls);assert.ok(attempt<=2);
   }
  });
  // Staging #1325: a client rebuilt after a provider crash re-delivers a
  // bounded overlap. A replay resumes from the continuation after its last
  // fully handled page; a live rebuild starts with a backlog of recent chat.
  // The aggregator's recent-action window counts each action once, so the
  // native session stores the same aggregates and events as the original.
  await t.test('a rebuilt client resumes a replay after its last handled page and counts a re-delivered overlap once, as in the original',async()=>{
   const authors=['UCviewerA','UCviewerB','UCviewerC'];
   const scripts={
    // An archive of three pages; page-2 fails once, then re-delivers paid(2) with paid(3).
    replay:()=>{let failed=false;return async(_,__,body)=>{const token=body?.continuation;
     if(token==='page-2'){if(!failed){failed=true;throw Error('temporary parser failure');}return replayPage([paid(2),paid(3)],'page-3');}
     if(token==='page-3')return replayPage([paid(4)]);return replayPage([paid(1),paid(2)],'page-2');};},
    // Live: the reloaded client's first response repeats the two counted messages.
    live:()=>{let posts=0;return async()=>{posts++;
     if(posts===1)return{continuationContents:{liveChatContinuation:{continuations:[{timedContinuationData:{continuation:'live-2',timeoutMs:0}}],actions:[message(1,authors[0]),message(2,authors[1])]}}};
     if(posts===2)throw Error('temporary parser failure');return page([message(1,authors[0]),message(2,authors[1]),message(3,authors[2])]);};},
   };
   for(const mode of ['replay','live']){
    await reset();const tokens=[],script=scripts[mode];
    const traced=post=>async(client,url,body)=>{tokens.push(body?.continuation);return post(client,url,body);};
    const native={...opts(store),mode};await native.rosterCache.refresh();f.post=traced(script());await r.ingestStream(native);
    const nativeTokens=tokens.splice(0),s=await state();assert.equal(f.pgCalls,0);
    assert.equal(s.status,'completed');assert.equal(s.total_messages_seen,mode==='replay'?4:3,'each action counted once');assert.equal(s.unique_chatters_seen,mode==='replay'?4:3);
    if(mode==='replay'){assert.deepEqual(JSON.parse(s.sc_totals_by_currency),{USD:4000000});assert.deepEqual(nativeTokens.slice(1),['page-2','page-2','page-3'],'the rebuilt client resumes at page-2, not the start');}
    else assert.equal(nativeTokens.length,3);
    const original={...opts(),mode};original.rosterCache=new r.SourceRoster();f.post=traced(script());
    await oracle(async()=>{await original.rosterCache.refresh();await r.sourceIngest(original);});
    assert.deepEqual(nativeTokens,tokens,'the same provider requests as the original');assert.deepEqual(await logical(true),await logical(false));
   }
  });
  await t.test('final persistence failure is one unconfirmed attempt reported as error rather than completed or skipped',async()=>{
   await reset();f.post=async()=>page([message(1)]);const native=opts(store);await native.rosterCache.refresh();let attempts=0;before=async sql=>{if(sql.includes('INSERT INTO public__chat_event')){attempts++;throw Error('offline flush failure');}};
   await r.ingestStream(native);assert.equal((await state()).status,'error');assert.equal(attempts,1,'a dispatched batch with an unknown outcome is not resubmitted');
   assert.match((await state()).error_message,/unknown chat commit outcome/i);assert.match((await state()).error_message,/offline flush failure/);assert.equal((await logical(true)).chat_event.length,0);assert.equal(f.pgCalls,0);
  });
  // Review r1 #1: a lost acknowledgement used to resubmit the flush and rebuild
  // Masterchat, whose replay restarts from the beginning and re-counts every
  // action in the aggregate (events 100, total 200, USD 200, completed).
  const flushSQL='total_messages_seen=json_extract';
  const surfaced=pattern=>f.logs.some(v=>v.k==='error'&&v.a[1] instanceof Error&&/unknown chat commit outcome/i.test(v.a[1].message)&&pattern.test(v.a[1].message));
  await t.test('lost acknowledgement after a committed 100-event replay batch stops for reconciliation without retry or replay',async()=>{
   await reset();const native={...opts(store),mode:'replay'};await native.rosterCache.refresh();
   f.post=async()=>replayPage(Array.from({length:100},(_,i)=>paid(i+1)));
   let flushes=0;after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1)throw Error('lost chat commit acknowledgement');};
   await r.ingestStream(native);const s=await state();
   assert.equal(f.requests.length,1,'Masterchat is not rebuilt over actions already counted');assert.equal(flushes,1,'the unknown commit is never resubmitted');
   assert.equal(s.status,'error');assert.match(s.error_message,/unknown chat commit outcome/i);assert.match(s.error_message,/lost chat commit acknowledgement/);
   assert.equal(s.total_messages_seen,100);assert.equal(s.unique_chatters_seen,100);assert.deepEqual(JSON.parse(s.sc_totals_by_currency),{USD:100000000});assert.equal(s.events_persisted,100);
   assert.equal((await logical(true)).chat_event.length,100);assert.ok(surfaced(/lost chat commit acknowledgement/),'the unknown outcome is surfaced for reconciliation');assert.equal(f.pgCalls,0);
  });
  await t.test('unknown periodic flush outcome ends the session at the next provider page without resubmission',async()=>{
   await reset();const native={...opts(store),mode:'replay'};await native.rosterCache.refresh();
   const nativeSetInterval=globalThis.setInterval;let periodic=null;
   globalThis.setInterval=(fn,ms,...rest)=>{if(ms===8000){periodic=fn;return nativeSetInterval(()=>{},2**30);}return nativeSetInterval(fn,ms,...rest);};
   let flushes=0,lost;const committed=new Promise(resolve=>lost=resolve);
   after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1){lost();throw Error('lost periodic chat acknowledgement');}};
   let posts=0;f.post=async()=>{if(++posts===1)return replayPage([paid(1),paid(2)],'next');if(posts===2){periodic();await committed;await tick();return replayPage([paid(3)],'next');}return replayPage([]);};
   try{await r.ingestStream(native);}finally{globalThis.setInterval=nativeSetInterval;}
   const s=await state();assert.equal(posts,2,'no further provider page after the unknown outcome');assert.equal(flushes,1,'no size, periodic or final resubmission');
   assert.equal(s.status,'error');assert.match(s.error_message,/lost periodic chat acknowledgement/);assert.equal(s.total_messages_seen,2);assert.equal(s.events_persisted,2);
   assert.equal((await logical(true)).chat_event.length,2);assert.ok(surfaced(/lost periodic chat acknowledgement/));assert.equal(f.pgCalls,0);
  });
  // Worker request cadence (R1): once the session is visible, non-paid rows wait
  // up to 30 s on the unchanged 8 s timer; then one batch carries rows and state.
  await t.test('non-paid rows send no batch before 30 seconds, then one batch carries the rows and the state',async()=>{
   await reset();const native=opts(store);await native.rosterCache.refresh();
   const nativeSetInterval=globalThis.setInterval;let periodic=null,interval=null;
   globalThis.setInterval=(fn,ms,...rest)=>{if(ms===8000){periodic=fn;interval=ms;return nativeSetInterval(()=>{},2**30);}return nativeSetInterval(fn,ms,...rest);};
   let flushes=0,landed=null;const next=()=>new Promise(resolve=>{landed=resolve;setTimeout(resolve,3000);});after=async sql=>{if(sql.includes(flushSQL)){flushes++;landed?.();}};
   // The flusher times rows on performance.now(): the bundle's clock adds every simulated step (never stepping back).
   const advance=async ms=>{f.monotonicSkew=(f.monotonicSkew||0)+Math.max(0,NOW+ms-f.now);f.now=NOW+ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();};
   const live=actions=>({continuationContents:{liveChatContinuation:{continuations:[{timedContinuationData:{continuation:'live-next',timeoutMs:0}}],actions}}});
   const timeline=[];let posts=0;
   f.post=async()=>{
    if(++posts===1)return live([message(1)]);
    if(posts===2){await advance(8000);const flushed=next();periodic();await flushed;await tick();timeline.push({ms:8000,flushes});return live([message(2),message(3)]);}
    for(const ms of [16000,24000,32000]){await advance(ms);const before=calls;periodic();await tick();await tick();timeline.push({ms,batches:calls-before,flushes});}
    await advance(40000);const flushed=next();const before=calls;periodic();await flushed;await tick();timeline.push({ms:40000,batches:calls-before,flushes,state:await state()});
    return page([]);
   };
   try{await r.ingestStream(native);}finally{globalThis.setInterval=nativeSetInterval;}
   assert.equal(interval,8000,'the 8 s timer is unchanged');
   assert.deepEqual(timeline[0],{ms:8000,flushes:1},'the first visible counters are written on the next tick');
   assert.deepEqual(timeline.slice(1,4).map(v=>[v.ms,v.batches,v.flushes]),[[16000,0,1],[24000,0,1],[32000,0,1]],'no batch while the oldest row is younger than 30 s');
   const last=timeline[4];assert.equal(last.batches,1,'one request');assert.equal(last.flushes,2,'one batch after 30 s');
   assert.equal(last.state.events_persisted,3);assert.equal(last.state.total_messages_seen,3);assert.equal(last.state.unique_chatters_seen,1);
   assert.equal((await logical(true)).chat_event.length,3);assert.equal(flushes,2,'the final flush finds nothing new');
   assert.equal((await state()).status,'completed');assert.equal(f.pgCalls,0);
  });
  // Review r2 #1(2): the provider-error handler checked the latch before its
  // cleanup flush and swallowed that flush's failure, so an unknown outcome first
  // produced there still rebuilt Masterchat (a replay restarts from its start).
  const quarantined=async()=>(await d1.prepare('SELECT stream_id,reason FROM app_chat_quarantine').all()).results;
  await t.test('unknown outcome first produced by the provider-error cleanup flush quarantines without a client rebuild',async()=>{
   await reset();const native={...opts(store),mode:'replay'};await native.rosterCache.refresh();
   let flushes=0;after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1)throw Error('lost cleanup chat acknowledgement');};
   let posts=0;f.post=async()=>{if(++posts===1)return replayPage([paid(1),paid(2)],'next');if(posts===2)throw Error('temporary parser failure');return replayPage([paid(1),paid(2),paid(3)]);};
   await r.ingestStream(native);const s=await state();
   assert.equal(posts,2,'Masterchat is not rebuilt after the cleanup flush outcome is unknown');assert.deepEqual(f.sleeps,[],'no retry backoff either');
   assert.equal(flushes,1,'the unknown cleanup batch is never resubmitted');
   assert.equal(s.status,'error');assert.match(s.error_message,/unknown chat commit outcome/i);assert.match(s.error_message,/lost cleanup chat acknowledgement/);
   assert.equal(s.total_messages_seen,2);assert.deepEqual(JSON.parse(s.sc_totals_by_currency),{USD:2000000});assert.equal(s.events_persisted,2);
   const rows=await quarantined();assert.equal(rows.length,1,'durably quarantined');assert.equal(rows[0].stream_id,id(1001));assert.match(rows[0].reason,/lost cleanup chat acknowledgement/);
   assert.equal((await logical(true)).chat_event.length,2);assert.ok(surfaced(/lost cleanup chat acknowledgement/));assert.equal(f.pgCalls,0);
  });
  await t.test('unknown outcome first produced by the join flush after a terminal provider verdict is quarantined, not relabelled',async()=>{
   await reset();const native=opts(store);await native.rosterCache.refresh();
   let flushes=0;after=async sql=>{if(sql.includes(flushSQL)&&++flushes===1)throw Error('lost join chat acknowledgement');};
   let posts=0;f.post=async()=>++posts===1?{continuationContents:{liveChatContinuation:{continuations:[{timedContinuationData:{continuation:'next',timeoutMs:0}}],actions:[message(1)]}}}:{contents:{messageRenderer:{text:{runs:[{text:'Chat is disabled for this live stream.'}]}}}};
   await r.ingestStream(native);const s=await state();
   assert.equal(posts,2);assert.equal(flushes,1,'the unknown join batch is never resubmitted');
   assert.equal(s.status,'error');assert.match(s.error_message,/unknown chat commit outcome/i,'the quarantine reason is not replaced by a generic final-flush error');assert.match(s.error_message,/lost join chat acknowledgement/);
   assert.equal(s.events_persisted,1);assert.equal((await quarantined()).length,1);assert.ok(surfaced(/lost join chat acknowledgement/),'surfaced after the record settles');
   assert.equal(f.logs.some(v=>v.a[0]==='chat.ingest: final flush failed'),false);assert.equal(f.pgCalls,0);
  });
  await t.test('definite pre-dispatch refusals keep the existing provider retry lifecycle',async()=>{
   await reset();const native={...opts(store),mode:'replay'};await native.rosterCache.refresh();
   f.post=async()=>replayPage([paid(1,'bad\ud800'),...Array.from({length:99},(_,i)=>paid(i+2))]);calls=0;
   await r.ingestStream(native);const s=await state();
   assert.equal(f.requests.length,5,'a refusal that never reached D1 still rebuilds like the original source');assert.equal(calls,2,'only activation and the final state write reach D1');
   assert.equal(s.status,'error');assert.equal(s.error_message,'Final chat flush failed; buffered events unconfirmed');assert.equal(surfaced(/./),false);assert.equal(f.pgCalls,0);
  });
  await t.test('parent cancellation still flushes acknowledged work and finalizes state',async()=>{
   await reset();const native=opts(store),control=new AbortController();native.signal=control.signal;await native.rosterCache.refresh();
   f.post=async()=>page([message(1)]);after=async sql=>{if(sql.includes('INSERT INTO public__chat_event'))control.abort();};
   await r.ingestStream(native);assert.equal((await state()).status,'completed');assert.equal((await state()).events_persisted,1);assert.equal(f.pgCalls,0);
   await reset();await r.ingestStream({...opts(store),signal:AbortSignal.abort()});assert.equal((await state()).status,'completed');assert.ok(f.requests.length<=1);
  });
  await t.test('roster eligibility matches PostgreSQL and refresh is coalesced with last-good cooldown',async()=>{
   await reset();await person(2,{is_active:false});await person(3,{review_status:'pending'});await person(4);
   const cache=new r.RosterCache(300000,store),sourceCache=new r.SourceRoster();await cache.refresh();await oracle(()=>sourceCache.refresh());
   assert.equal(cache.size(),sourceCache.size());for(let n=1;n<=4;n++)assert.equal(cache.lookup('UCtalent'+n),sourceCache.lookup('UCtalent'+n));
   let release;const waiting=new Promise(resolve=>release=resolve);before=async()=>waiting;const a=cache.refresh(),b=cache.refresh();assert.equal(a,b);release();await a;
   before=async()=>{throw Error('roster temporarily unavailable');};f.now+=300001;assert.equal(cache.lookup('UCtalent1'),id(1));await tick();const failedCalls=calls;for(let n=0;n<20;n++)cache.lookup('UCtalent1');await tick();assert.equal(calls,failedCalls);assert.equal(cache.size(),2);
  });
  await t.test('invalid, oversized and unsafe event inputs fail before SQL',async()=>{
   await reset();const bad=[Array.from({length:1001},()=>event(1)),[event(1,{message:'x'.repeat(1100000)})],[event(1,{amountMicros:Number.MAX_SAFE_INTEGER+1,currency:'JPY',eventType:'superchat'})],[event(1,{tsEmitted:new Date(NaN)})],[event(1,{authorDisplayName:'bad\ud800'})]];
   for(const rows of bad)await assert.rejects(store.persistEvents(rows),/bound|invalid|unicode|surrogate|safe/i);
   await assert.rejects(store.flush(id(1001),[event(1,{streamId:id(999)})],snap(1)),/stream/i);assert.equal(calls,0);
  });
  await t.test('malformed acknowledgements are unconfirmed and no automatic retry occurs',async()=>{
   await reset();await store.active(id(1001),'live');calls=0;mutate=out=>Array.isArray(out)?out.slice(0,1):{...out,success:false};
   await assert.rejects(store.flush(id(1001),[event(1)],snap(1)),/acknowledgement|receipt/i);assert.equal(calls,1);assert.equal((await state()).events_persisted,1);
  });
  await t.test('roster SQL byte/row gates keep the old cache and return no oversized payload',async()=>{
   await reset();const cache=new r.RosterCache(300000,store);await cache.refresh();
   await d1.prepare('UPDATE public__channel_platform_link SET platform_channel_id=? WHERE channel_id=?').bind('x'.repeat(140000),id(1)).run();bytes=0;await assert.rejects(cache.refresh(),/bound|receipt/i);assert.equal(cache.lookup('UCtalent1'),id(1));assert.ok(bytes<1000);
   await d1.prepare('UPDATE public__channel_platform_link SET platform_channel_id=? WHERE channel_id=?').bind('UCtalent1',id(1)).run();
   // Build the 1,000 extra rows inside SQLite. Preparing 2,000 remote proxy
   // objects delays the next HTTP request beyond workerd's keep-alive period.
   const numbers='WITH RECURSIVE numbers(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM numbers WHERE n<1001) ';
   const channelId="printf('00000000-0000-4000-8000-%012d', n)";
   await d1.batch([
    d1.prepare(numbers+"INSERT INTO public__channel(id,slug,display_name,primary_platform,review_status) SELECT "+channelId+",'c'||n,'C'||n,'youtube','approved' FROM numbers"),
    d1.prepare(numbers+"INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id) SELECT printf('00000000-0000-4000-8000-%012d',20000+n),"+channelId+",'youtube','UC'||n FROM numbers"),
   ]);
   await assert.rejects(cache.refresh(),/bound|receipt/i);assert.equal(cache.size(),1);
  });
  // Oct 30 audit: 84 rows were active, 75 of them on ended streams and 4 on hidden
  // ones. The only heal ran on dormant scheduled rooms, so those rows stayed active
  // forever. Failure modes: a running session healed (the pool's own, or one still
  // writing); a row the dormant loop owns healed here; a backlog above the cap
  // refused by the receipt; the pass walking the stream table, since D1 has no
  // ANALYZE statistics to keep the planner on the partial index.
  const room=async(n,stream,state={})=>{
   await put('stream',{id:id(1000+n),channel_id:id(1),platform:'youtube',platform_video_id:'video-'+n,title:'Room '+n,status:'ended',...stream},'d1');
   await put('chat_ingest_state',{stream_id:id(1000+n),mode:'live',status:'active',updated_at:stamp(NOW-7200000),...state},'d1');
  };
  const row=n=>d1.prepare('SELECT status,ended_at,updated_at,error_message FROM public__chat_ingest_state WHERE stream_id=?').bind(id(1000+n)).first();
  await t.test('orphan heal finishes old active rows of ended and hidden streams and nothing else',async()=>{
   await reset();const signal=new AbortController().signal,ended=stamp(NOW-10800000);
   await put('chat_ingest_state',{stream_id:id(1001),mode:'live',status:'active',updated_at:stamp(NOW-7200000)},'d1');
   await room(2,{actual_end_at:ended});await room(3,{status:'scheduled',is_hidden:true});
   await room(4,{actual_end_at:ended},{updated_at:stamp(NOW-600000)});await room(5,{actual_end_at:ended});
   await room(6,{actual_end_at:ended},{status:'error',error_message:'keep verdict'});await room(7,{status:'scheduled'});
   const before=await Promise.all([1,4,5,6,7].map(row));calls=0;
   assert.deepEqual((await store.healOrphans([id(1005)],signal)).sort(),[id(1002),id(1003)]);assert.equal(calls,2,'one read, one batch');
   assert.deepEqual(await row(2),{status:'completed',ended_at:ended,updated_at:stamp(NOW),error_message:null},'ended: finished at the stream end');
   assert.deepEqual(await row(3),{status:'completed',ended_at:stamp(NOW),updated_at:stamp(NOW),error_message:null},'hidden, no end time: finished now');
   assert.deepEqual(await Promise.all([1,4,5,6,7].map(row)),before,'live, still writing, excluded, already final, dormant-loop rows');
   assert.deepEqual(await store.healOrphans([id(1005)],signal),[],'repeatable');
   f.now+=3600001;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();
   assert.deepEqual(await store.healOrphans([id(1005)],signal),[id(1004)],'once its last write is an hour old, the row at 10 minutes is healed too');assert.equal((await row(4)).status,'completed');
   assert.equal(f.pgCalls,0);
  });
  await t.test('orphan heal drains a backlog 100 rows a pass and validates before SQL',async()=>{
   await reset();const signal=new AbortController().signal;
   reads=0;await store.healOrphans([],signal);const floor=reads;
   for(let n=2;n<=106;n++)await room(n,{});
   assert.equal((await store.healOrphans([],signal)).length,100);assert.equal((await store.healOrphans([],signal)).length,5);
   assert.equal(await d1.prepare("SELECT count(*) n FROM public__chat_ingest_state WHERE status='active'").first('n'),0);
   reads=0;assert.deepEqual(await store.healOrphans([],signal),[]);assert.equal(reads,floor,'a drained pass reads no more than an empty table does');
   calls=0;await assert.rejects(store.healOrphans(['not-a-uuid'],signal),/uuid/i);await assert.rejects(store.healOrphans([],AbortSignal.abort()));assert.equal(calls,0);
   // Changes reported but no rows returned: the receipt names no streams, so the outcome is unknown.
   await room(107,{});mutate=(out,sql)=>sql.includes("SET status='completed'")?out.map((v,i)=>i===0?{...v,results:[]}:v):out;
   await assert.rejects(store.healOrphans([],signal),/unknown chat commit outcome/i);mutate=null;
   assert.equal(f.pgCalls,0);
  });
  // Review r1: a finished row leaves every later pass, so a lost acknowledgement used
  // to lose the only list of streams a replay needs. Failure modes: the IDs logged
  // after the write, or not at all; a second pass that pretends to know them.
  const healWrite="SET status='completed'",candidateRead="cis.status='active' AND cis.updated_at<";
  const healing=()=>f.logs.filter(v=>v.a[0]==='chat.store: healing orphan active ingest states').map(v=>{assert.equal(v.k,'info');return[...v.a[1].streamIds].sort();});
  await t.test('a committed orphan heal whose acknowledgement is lost or malformed has already logged its stream IDs',async()=>{
   for(const failure of ['lost','malformed']){
    await reset();const signal=new AbortController().signal;await room(2,{});await room(3,{status:'scheduled',is_hidden:true});
    let atDispatch=null;before=async sql=>{if(sql.includes(healWrite))atDispatch=healing();};
    if(failure==='lost')after=async sql=>{if(sql.includes(healWrite))throw Error('lost heal acknowledgement');};
    else mutate=(out,sql)=>sql.includes(healWrite)?out.map((v,i)=>i===0?{...v,results:[]}:v):out;
    await assert.rejects(store.healOrphans([],signal),/unknown chat commit outcome/i);before=after=mutate=null;
    assert.deepEqual(atDispatch,[[id(1002),id(1003)]],failure+': logged before the write was sent');
    assert.equal((await row(2)).status,'completed');assert.equal((await row(3)).status,'completed');
    assert.deepEqual(await store.healOrphans([],signal),[],failure+': no later pass can name them');assert.equal(healing().length,1,'and it logs nothing');
   }
   assert.equal(f.pgCalls,0);
  });
  await t.test('orphan heal with nothing to finish sends one read, no batch and no log line; a failed read writes nothing',async()=>{
   await reset();const signal=new AbortController().signal;let batches=0;
   const counted=r.createD1ChatStore({prepare:binding.prepare,batch:statements=>{batches++;return binding.batch(statements);}});
   await room(2,{},{updated_at:stamp(NOW-600000)});await room(3,{},{status:'completed'});await room(4,{status:'live'});
   calls=0;assert.deepEqual(await counted.healOrphans([],signal),[]);
   assert.equal(calls,1,'one read in place of one no-op UPDATE');assert.equal(batches,0,'no commit at all');assert.deepEqual(healing(),[]);
   await room(5,{});before=async sql=>{if(sql.includes(candidateRead))throw Error('candidate read refused');};
   await assert.rejects(counted.healOrphans([],signal),/candidate read refused/);before=null;
   assert.equal(batches,0);assert.equal((await row(5)).status,'active');assert.deepEqual(healing(),[]);assert.equal(f.pgCalls,0);
  });
  // The read and the write are two requests. Failure modes: a session that came back
  // finished under it, a stream back on air finished, another owner's verdict replaced.
  await t.test('a row that stops qualifying between the candidate read and the write is left alone',async()=>{
   await reset();const signal=new AbortController().signal;let kept;
   await room(2,{});await room(3,{});await room(4,{status:'scheduled',is_hidden:true});await room(5,{});await room(6,{});
   after=async sql=>{if(!sql.includes(candidateRead))return;after=null;
    await d1.prepare('UPDATE public__chat_ingest_state SET updated_at=? WHERE stream_id=?').bind(stamp(NOW-60000),id(1002)).run();
    await d1.prepare("UPDATE public__stream SET status='live' WHERE id=?").bind(id(1003)).run();
    await d1.prepare('UPDATE public__stream SET is_hidden=0 WHERE id=?').bind(id(1004)).run();
    await d1.prepare("UPDATE public__chat_ingest_state SET status='error',error_message='keep verdict' WHERE stream_id=?").bind(id(1005)).run();
    kept=await Promise.all([2,3,4,5].map(row));};
   assert.deepEqual(await store.healOrphans([],signal),[id(1006)],'only the row that still qualifies');
   assert.ok(kept);assert.deepEqual(await Promise.all([2,3,4,5].map(row)),kept,'fresh write, back on air, unhidden, already final');
   assert.equal((await row(6)).status,'completed');assert.deepEqual(healing(),[[2,3,4,5,6].map(n=>id(1000+n))],'the log names every candidate');assert.equal(f.pgCalls,0);
  });
  await t.test('orphan heal reaches its rows through the partial index, not a stream walk',async()=>{
   await reset();const signal=new AbortController().signal,seen=[],spy={batch:binding.batch,prepare:sql=>{seen.push(sql);return binding.prepare(sql);}};
   // Ended history with no active row: a stream or state walk would read all of it.
   for(let n=2;n<=121;n++){await room(n,{},{status:'completed'});}
   await room(122,{});reads=0;
   assert.deepEqual(await r.createD1ChatStore(spy).healOrphans([id(1002)],signal),[id(1122)]);
   assert.ok(reads<60,'one orphan among 120 finished rows read '+reads+' rows');
   const explain=async(sql,...args)=>(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...args).all()).results.map(v=>v.detail);
   const candidates=seen.find(v=>v.includes(candidateRead)),write=seen.find(v=>v.startsWith('UPDATE public__chat_ingest_state'));assert.ok(candidates&&write);
   const plan=await explain(candidates,stamp(NOW-3600000),JSON.stringify([id(1002)]));
   assert.ok(plan.some(v=>/^SEARCH cis USING (COVERING )?INDEX public__chat_ingest_state_active_idx \(updated_at<\?\)/.test(v)),JSON.stringify(plan));
   assert.equal(plan.some(v=>/^SCAN (s|cis|public__stream|public__chat_ingest_state)\b/.test(v)),false,JSON.stringify(plan));
   // The write starts from the given IDs: the primary key, then each row's own stream.
   const writePlan=await explain(write,stamp(NOW),stamp(NOW-3600000),JSON.stringify([id(1122)]));
   assert.ok(writePlan.some(v=>/^SEARCH public__chat_ingest_state USING (INDEX sqlite_autoindex_public__chat_ingest_state_1|PRIMARY KEY) \(stream_id=\?\)/.test(v)),JSON.stringify(writePlan));
   assert.equal(writePlan.some(v=>/active_idx|^SCAN (s|public__stream|public__chat_ingest_state)\b/.test(v)),false,JSON.stringify(writePlan));
   t.diagnostic(JSON.stringify({case:'orphan-heal-plan',rowsRead:reads,plan,writePlan}));
  });
  await t.test('default actual caller keeps original PostgreSQL selection',async()=>{
   await reset();f.post=async()=>page([message(1)]);const original=opts();await oracle(async()=>{await original.rosterCache.refresh();await r.ingestStream(original);});assert.ok(f.pgCalls>0);assert.equal((await logical(false)).chat_event.length,1);assert.equal((await logical(true)).chat_event.length,0);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
