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
const sources=Object.fromEntries(Object.entries({ingest:'b2f27cd8989c25232e77586c6429f5bacf9160633a5254fdde0eda75ba3161cd',persistence:'70374b261acaba1162d469f4856057913316eb90282c89f21ebbc36dfd8051c0','roster-cache':'679aa94916ba409802e1ceae5f8fb3be192632f19e779baa9f2b266c1769b6bc',backfill:'8dda2548e2fa63205ce68ff663cd9d854dc6cc4ba82d04990ba9428b7591439a'}).map(([name,sha])=>{
 const text=readFileSync(new URL('./fixtures/chat-'+name+'-source.ts',import.meta.url),'utf8');assert.equal(createHash('sha256').update(text).digest('hex'),sha);return[name,text];
}));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)",id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const photo={thumbnails:[{url:'https://example.invalid/avatar.png'}]};
const message=(n,author='UCtalent1',badge)=>({addChatItemAction:{item:{liveChatTextMessageRenderer:{id:'message-'+n,timestampUsec:String((NOW+n)*1000),authorExternalChannelId:author,authorName:{simpleText:'Chatter'},authorPhoto:photo,message:{runs:[{text:'hello '+n}]},contextMenuEndpoint:{liveChatItemContextMenuEndpoint:{params:'fixture'}},...(badge?{authorBadges:[{liveChatAuthorBadgeRenderer:badge}]}:{})}}}});
const page=actions=>({continuationContents:{liveChatContinuation:{continuations:[{playerSeekContinuationData:{continuation:"end"}}],actions}}});

test('actual archived-chat CLI and native target selection',async t=>{
 const f=globalThis.__backfillChat={now:NOW,argv:['node','worker','backfill-chat'],db:null,allowPg:false,pgCalls:0,logs:[],requests:[],post:null,sleeps:[],sleeper:null,enabled:'true',pgBefore:null,pgSelections:[]};
 const dir=mkdtempSync(tmpdir()+'/d1-backfill-chat-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {createD1ChatStore} from './apps/worker/src/lib/chat/d1-store.ts';",
   "export {runBackfillChat} from './apps/worker/src/cli/backfill-chat.ts';",
   "export {runBackfillChat as sourceBackfill,fetchTargetStreams as sourceTargets} from 'original-chat-backfill';",
   "export {PgDialect} from 'drizzle-orm/pg-core';",
   "export {Masterchat} from 'masterchat';export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],define:{'process.env.CHAT_ITERATE_RETRY_BASE_MS':'"0"','process.argv':'globalThis.__backfillChat.argv'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__backfillChat.now]));}static now(){return globalThis.__backfillChat.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},
   plugins:[{name:'offline-chat',setup(b){
    b.onResolve({filter:/^original-chat-/},a=>({path:a.path.replace('original-chat-',''),namespace:'oracle'}));
    b.onResolve({filter:/^(?:\.\/|\.\.\/lib\/chat\/)(?:persistence|roster-cache|ingest)$/},a=>a.namespace==='oracle'?{path:a.path.split('/').at(-1),namespace:'oracle'}:undefined);
    b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:sources[a.path]+(a.path==='backfill'?'\nexport {fetchTargetStreams};':''),loader:'ts',resolveDir:root+(a.path==='backfill'?'apps/worker/src/cli':'apps/worker/src/lib/chat')}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__backfillChat;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__backfillChat.logs.push({k,a})]));export async function sleep(ms,signal){globalThis.__backfillChat.sleeps.push(ms);await globalThis.__backfillChat.sleeper?.(ms,signal);}"}));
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
  
  const reset=async()=>{
   before=after=mutate=null;f.db=sourceDb;
   for(const table of ['chat_event','chat_ingest_state','stream','channel_platform_link','channel']){await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('DELETE FROM '+table);}
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();f.now=NOW;f.argv=['node','worker','backfill-chat'];f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.sleeps=[];f.pgBefore=null;f.pgSelections=[];f.sleeper=null;f.enabled='true';f.post=async()=>page([]);
   await person(1);await put('stream',{id:id(1001),channel_id:id(1),platform:'youtube',platform_video_id:'video-1',title:'Chat',status:'ended',has_archive:true,actual_start_at:stamp(NOW-60000)});
   store=r.createD1ChatStore(binding);calls=bytes=reads=writes=0;
  };
  // Fail the red run before starting loops when native composition is absent.
  await reset();
  assert.equal(typeof store.archived,'function','native archived chat selection not implemented');
  const signal=()=>new AbortController().signal;
  const update=async(n,values,target='both')=>{
   const keys=Object.keys(values),table=catalog.tables.find(t=>t.name==='stream'&&t.schema==='public');
   const native=Object.entries(values).map(([k,v])=>typeof v==='boolean'?Number(v):v);
   if(target!=='pg')await d1.prepare('UPDATE public__stream SET '+keys.map(k=>quote(k)+'=?').join(',')+' WHERE id=?').bind(...native,id(1000+n)).run();
   if(target!=='d1')await pg.query('UPDATE stream SET '+keys.map((k,i)=>quote(k)+'=$'+(i+1)).join(',')+' WHERE id=$'+(keys.length+1),[...Object.values(values),id(1000+n)]);
  };
  const stream=async(n,extra={})=>{
   const values={channel_id:id(1),platform:'youtube',platform_video_id:'video-'+n,title:'Room '+n,status:'ended',has_archive:true,actual_start_at:stamp(NOW-n*1000),...extra};
   if(n===1)return update(1,values);
   await put('stream',{id:id(1000+n),...values});
  };

  const args=extra=>({sinceDays:90,redo:false,...extra});
  const normalize=rows=>rows.map(row=>({...row,actual_start_at:row.actual_start_at===null?null:new Date(row.actual_start_at).toISOString()}));
  const compare=async options=>{
   const actual=await store.archived(options,signal());
   assert.equal(f.pgCalls,0);
   assert.deepEqual(normalize(actual),normalize(await oracle(()=>r.sourceTargets(options))));
   f.pgCalls=0;return actual;
  };
  const replay=actions=>page(actions.map(action=>({replayChatItemAction:{actions:[action],videoOffsetTimeMsec:'0'}})));
  const run=async argv=>{f.argv=['node','worker','backfill-chat',...argv];await r.runBackfillChat({signal:signal(),store});};

  await t.test('filters, exact 90-day boundary, completed state, redo, order and limit match original PostgreSQL',async()=>{
   await reset();await person(2,{is_active:false});await person(3,{review_status:'pending'});
   await person(4);await d1.prepare("DELETE FROM public__channel_platform_link WHERE channel_id=?").bind(id(4)).run();await pg.query('DELETE FROM channel_platform_link WHERE channel_id=$1',[id(4)]);
   for(let n=1;n<=19;n++)await stream(n);
   await update(2,{status:'scheduled'});await update(3,{status:'live'});await update(4,{is_hidden:true});await update(5,{is_members_only:true});await update(6,{has_archive:false});
   await update(7,{channel_id:id(2)});await update(8,{channel_id:id(3)});await update(9,{platform:'twitch'});await update(10,{channel_id:id(4)});await update(11,{actual_start_at:null});
   const cutoff=stamp(NOW-90*86400000);
   await update(12,{actual_start_at:cutoff});await update(13,{actual_start_at:stamp(NOW-90*86400000-1).replace('999000Z','999999Z')});await update(14,{actual_start_at:cutoff.replace('000000Z','000001Z')});
   for(const [n,status] of [[15,'completed'],[16,'error'],[17,'skipped'],[18,'active']])await put('chat_ingest_state',{stream_id:id(1000+n),mode:'replay',status});
   const selected=await compare(args());assert.deepEqual(selected.map(v=>v.id),[1,16,17,18,19,14,12].map(n=>id(1000+n)));
   assert.equal((await compare(args({redo:true}))).some(v=>v.id===id(1015)),true);
   assert.equal((await compare(args({sinceDays:1,limit:2}))).length,2);
   assert.equal((await compare(args({limit:20000}))).length,7,'a large requested cap must not reject a small result');
  });
  await t.test('explicit ID bypasses all automatic filters and accepts conventional uppercase UUIDs',async()=>{
   await reset();await person(2,{is_active:false,review_status:'pending'});
   const uuid='abcdef00-0000-4000-8000-000000001001';
   await put('stream',{id:uuid,channel_id:id(2),platform:'twitch',platform_video_id:'manual',title:'Manual replay',status:'scheduled',is_hidden:true,is_members_only:true,has_archive:false,actual_start_at:null});
   await put('chat_ingest_state',{stream_id:uuid,mode:'replay',status:'completed'});
   assert.equal((await compare(args({streamId:uuid.toUpperCase(),limit:1,sinceDays:1})))[0].id,uuid);
   assert.deepEqual(await compare(args({streamId:id(999999)})),[]);
  });
  await t.test('actual CLI flags preserve defaults, parseInt behavior and explicit-ID override',async()=>{
   for(const argv of [[],['--since-days=bad','--limit=1tail','--unused'],['--since-days=0','--limit=-2'],['--redo','--limit=2'],['--stream-id='+id(1002),'--limit=1']]){
    await reset();await stream(2,{actual_start_at:stamp(NOW-2*86400000)});await stream(3,{actual_start_at:stamp(NOW-91*86400000)});
    await put('chat_ingest_state',{stream_id:id(1002),mode:'replay',status:'completed'});
    await run(argv);const actual=f.requests.map(v=>v.video);assert.equal(f.pgCalls,0);assert.equal(f.logs.some(v=>v.k==='error'),false);
    f.requests=[];await oracle(()=>r.sourceBackfill({signal:signal()}));assert.deepEqual(actual,f.requests.map(v=>v.video));assert.deepEqual(await logical(true),await logical(false));
   }
  });
  // Review r4 #2: the D1 chat quarantine runbook documented
  // `backfill-chat --stream-id <uuid>`, which this parser ignores; the default
  // 90-day selection ran instead and missed an older quarantined stream.
  await t.test('the quarantine runbook recovery command replays exactly the named stream, even beyond the default window',async()=>{
   const runbook=readFileSync(new URL('../../docs/runbook-d1-chat-quarantine.md',import.meta.url),'utf8');
   const documented=[...runbook.matchAll(/(?:node apps\/worker\/dist\/index\.js|tsukimi-worker) backfill-chat([^`\n]*)/g)].map(m=>m[1]);
   assert.ok(documented.length>=1,'the runbook documents the recovery command');
   for(const args of documented){
    await reset();await stream(1,{actual_start_at:stamp(NOW-200*86400000)});await stream(2);f.post=async()=>replay([message(1)]);
    const argv=args.replace(/<[^>]+>/g,id(1001)).trim().split(/\s+/),seen=[];
    f.argv=['node','worker','backfill-chat',...argv];
    await r.runBackfillChat({signal:signal(),store:{...store,archived:(a,s)=>{seen.push(a);return store.archived(a,s);}}});
    assert.equal(seen.length,1);assert.equal(seen[0].streamId,id(1001),'the selector receives the documented stream ID: '+args);
    assert.deepEqual(f.requests.map(v=>v.video),['video-1'],'only the named stream is replayed, although it is older than 90 days');
    assert.equal(f.logs.some(v=>v.k==='error'),false);assert.equal(f.pgCalls,0);
   }
   assert.doesNotMatch(runbook,/backfill-chat[^`\n]*--stream-id(?!=)/,'every documented backfill-chat --stream-id uses the --stream-id=<uuid> form');
  });
  await t.test('actual sequential replay matches original logical state and snapshots every target before HTTP',async()=>{
   await reset();await stream(1);await stream(2);let addedNative=false,addedSource=false;
   f.post=async client=>{
    assert.ok(f.requests.at(-1).url.includes('get_live_chat_replay'));
    const native=!f.allowPg,added=native?addedNative:addedSource;
    if(!added){
     assert.equal(client.videoId,'video-1');
     await put('stream',{id:id(1020),channel_id:id(1),platform:'youtube',platform_video_id:'video-20',title:'Concurrent new target',status:'ended',has_archive:true,actual_start_at:stamp(NOW)},native?'d1':'pg');
     if(native)addedNative=true;else addedSource=true;
    }else{
     const status=native?await d1.prepare('SELECT status FROM public__chat_ingest_state WHERE stream_id=?').bind(id(1001)).first('status'):(await pg.query('SELECT status FROM chat_ingest_state WHERE stream_id=$1',[id(1001)])).rows[0].status;
     assert.equal(status,'completed','prior replay and final write must settle before next HTTP');
    }
    return replay([message(1),message(1),message(2,'UCunknown'),message(3,'UCunknown',{icon:{iconType:'MODERATOR'},tooltip:'Moderator'})]);
   };
   calls=bytes=reads=writes=0;await run([]);
   assert.deepEqual(f.requests.map(v=>v.video),['video-1','video-2']);assert.equal(f.pgCalls,0);assert.equal(f.logs.some(v=>v.k==='error'),false);
   const actual=await logical(true);assert.equal(actual.chat_event.length,4);assert.equal(actual.chat_ingest_state.every(v=>v.mode==='replay'&&v.status==='completed'),true);
   assert.ok(calls<=10);assert.ok(bytes<15000);t.diagnostic(JSON.stringify({case:'actual-two-stream-archived-chat-cli',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,syntheticMasterchatHTTP:f.requests.length}));
   f.requests=[];await oracle(()=>r.sourceBackfill({signal:signal()}));assert.deepEqual(f.requests.map(v=>v.video),['video-1','video-2']);assert.deepEqual(actual,await logical(false));
   // Explicit redo retains historical events and deduplicates repeated renderer IDs.
   f.post=async()=>replay([message(1),message(1),message(3,'UCunknown',{icon:{iconType:'MODERATOR'},tooltip:'Moderator'})]);
   await run(['--stream-id='+id(1001),'--redo']);assert.equal((await logical(true)).chat_event.length,4);
  });
  await t.test('default actual CLI still executes the unchanged PostgreSQL path',async()=>{
   await reset();f.post=async()=>replay([message(1)]);
   await oracle(()=>r.runBackfillChat({signal:signal()}));assert.equal(calls,0);assert.equal(f.requests.length,1);assert.equal((await logical(false)).chat_event.length,1);
  });
  await t.test('incomplete native store and invalid/aborted selection fail before I/O',async()=>{
   await reset();await assert.rejects(r.runBackfillChat({signal:signal(),store:{storage:'d1'}}),/store/i);
   for(const bad of [args({sinceDays:0}),args({sinceDays:NaN}),args({limit:-1}),args({streamId:'invalid'}),args({redo:'yes'})])await assert.rejects(store.archived(bad,signal()),/Invalid/i);
   await assert.rejects(store.archived(args(),AbortSignal.abort()));
   await r.runBackfillChat({signal:AbortSignal.abort(),store});assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('roster failure and cancellation during target selection cannot start replay',async()=>{
   await reset();before=async sql=>{if(sql.includes('FROM public__channel_platform_link cpl'))throw Error('roster unavailable');};
   await run([]);assert.equal(f.requests.length,0);assert.equal(calls,1);assert.equal(f.pgCalls,0);
   await reset();const control=new AbortController();after=async sql=>{if(sql.includes('public__stream s'))control.abort();};
   await r.runBackfillChat({signal:control.signal,store}).catch(err=>{assert.equal(err.name,'AbortError');});assert.equal(f.requests.length,0);assert.equal((await logical(true)).chat_ingest_state.length,0);
  });
  await t.test('abort during final flush retains confirmed events and skips the next stream',async()=>{
   await reset();await stream(1);await stream(2);const control=new AbortController();f.post=async()=>replay([message(1)]);
   before=async sql=>{if(sql.includes('INSERT INTO public__chat_event'))control.abort();};
   await r.runBackfillChat({signal:control.signal,store});const out=await logical(true);assert.equal(out.chat_event.length,1);assert.equal(out.chat_ingest_state[0].status,'completed');assert.equal(f.requests.length,1);assert.equal(f.pgCalls,0);
  });
  await t.test('unexpected activation failure is logged once and the next replay still completes',async()=>{
   await reset();await stream(1);await stream(2);let fail=true;
   before=async sql=>{if(fail&&sql.includes('INSERT INTO public__chat_ingest_state')){fail=false;throw Error('unknown activation acknowledgement');}};f.post=async()=>replay([message(1)]);
   await run([]);assert.deepEqual(f.requests.map(v=>v.video),['video-2']);assert.equal(f.logs.filter(v=>v.a[0]==='backfill-chat: unexpected error').length,1);
   assert.deepEqual(f.logs.find(v=>v.a[0]==='backfill-chat: complete').a[1],{done:1,failed:1,total:2});assert.equal(f.pgCalls,0);
  });
  await t.test('SQL byte overflow and oversized target snapshot fail before provider work without silent truncation',async()=>{
   await reset();await stream(2);await update(2,{platform_video_id:'x'.repeat(600000)},'d1');await update(1,{platform_video_id:'y'.repeat(600000)},'d1');bytes=0;
   await assert.rejects(run([]),/bound/i);assert.equal(f.requests.length,0);assert.ok(bytes<2000,'oversized JSON must not leave SQL');assert.equal((await logical(true)).chat_ingest_state.length,0);
   await reset();await d1.prepare('DELETE FROM public__stream').run();
   await d1.prepare("WITH RECURSIVE n(x) AS(VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10001) INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,has_archive,actual_start_at) SELECT printf('00000000-0000-4000-8000-%012d',1000+x),?,'youtube',cast(x AS TEXT),'Archived','ended',1,? FROM n").bind(id(1),stamp(NOW)).run();
   await assert.rejects(run([]),/bound/i);assert.equal(f.requests.length,0);assert.equal((await logical(true)).chat_ingest_state.length,0);
   assert.equal((await store.archived(args({limit:10}),signal())).length,10,'existing limit permits bounded manual continuation');
  });
  await t.test('malformed receipt is not treated as empty successful selection or retried',async()=>{
   await reset();mutate=(out,sql)=>sql.includes('public__stream s')?{...out,results:[]}:out;
   await assert.rejects(run([]),/receipt/i);assert.equal(calls,2);assert.equal(f.pgCalls+f.requests.length,0);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
