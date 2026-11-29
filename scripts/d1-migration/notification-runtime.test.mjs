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
const sources=Object.fromEntries(Object.entries({notify:'774f95aeddd644d2d698d1bc88e1c1baf31e2c16bc1095a27781a49cf47644d6',cli:'e10eaad1d52537d6e2c747d40ba1c488efb9f08622115bcdbb401e3e489e86cc'}).map(([name,sha])=>{
 const text=readFileSync(new URL('./fixtures/notification-'+name+'-source.ts',import.meta.url),'utf8');assert.equal(createHash('sha256').update(text).digest('hex'),sha);return[name,text];
}));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const RESET='\nexport function __resetState(){lastPruneAt=0;webhookBlockedUntil.clear();warnedNoWebhook.clear();}\n';
const DB_CLOCK="(strftime('%Y-%m-%dT%H:%M:%f',(SELECT ms FROM fixture_clock)/1000.0,'unixepoch') || '000Z')";
const empty={sent:0,skipped:0,failed:0,retryable:0};

test('actual notification delivery and CLI on native D1',async t=>{
 const f=globalThis.__notify={now:NOW,mono:0,argv:['node','worker','drain-notifications'],db:null,allowPg:false,pgCalls:0,logs:[],requests:[],sleeps:[],env:{NOTIFY_PACING_MS:'500'}};
 f.monotonic=()=>f.mono;f.fetch=async(url,init)=>{f.requests.push({url,init,body:JSON.parse(init.body)});return f.post(url,init);};
 const dir=mkdtempSync(tmpdir()+'/d1-notification-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {createD1NotificationStore} from './apps/worker/src/lib/d1-notification-store.ts';",
   "export {drainNotifications,selectPendingNotifications,__resetState} from './apps/worker/src/lib/discord-notify.ts';",
   "export {runDrainNotifications} from './apps/worker/src/cli/drain-notifications.ts';",
   "export {drainNotifications as sourceDrain,selectPendingNotifications as sourceSelect,__resetState as sourceReset} from 'original-notification-notify';",
   "export {runDrainNotifications as sourceCli} from 'original-notification-cli';",
   "export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],define:{'process.argv':'globalThis.__notify.argv','process.env':'globalThis.__notify.env','performance.now':'globalThis.__notify.monotonic','fetch':'globalThis.__notify.fetch'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__notify.now]));}static now(){return globalThis.__notify.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},
   plugins:[{name:'offline-notifications',setup(b){
    b.onResolve({filter:/^original-notification-/},a=>({path:a.path.replace('original-notification-',''),namespace:'oracle'}));
    b.onResolve({filter:/^\.\.\/lib\/discord-notify$/},a=>a.namespace==='oracle'?{path:'notify',namespace:'oracle'}:undefined);
    b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:sources[a.path]+(a.path==='notify'?RESET:''),loader:'ts',resolveDir:root+(a.path==='cli'?'apps/worker/src/cli':'apps/worker/src/lib')}));
    b.onLoad({filter:/\/apps\/worker\/src\/lib\/discord-notify\.ts$/},a=>({contents:readFileSync(a.path,'utf8')+RESET,loader:'ts',resolveDir:root+'apps/worker/src/lib'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__notify;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__notify.logs.push({k,a})]));export async function sleep(ms){globalThis.__notify.sleeps.push(ms);}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'notifications',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'notifications-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'")).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','stream','notification_outbox'];
  for(const name of names){
   const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+quote(name)+'('+defs.join(',')+')');
   for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);
  }
  for(const name of names)for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===name).constraints.filter(c=>c.kind==='f'&&names.includes(c.refTable)))await pg.exec('ALTER TABLE '+quote(name)+' ADD '+c.definition);
  f.db=r.drizzle(pg);
  let calls=0,bytes=0,reads=0,writes=0,before=null,after=null,mutate=null,store;
  const raw=new WeakMap(),texts=new WeakMap();
  const record=out=>{bytes+=Buffer.byteLength(JSON.stringify(out));for(const v of Array.isArray(out)?out:[out]){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}};
  const wrap=(s,sql)=>{const v={bind:(...args)=>{assert.ok(args.length<=100);return wrap(s.bind(...args),sql);},all:async()=>{calls++;await before?.(sql);const out=await s.all();record(out);await after?.(sql);return mutate?mutate(out,sql):out;},run:async()=>{calls++;await before?.(sql);const out=await s.run();record(out);await after?.(sql);return mutate?mutate(out,sql):out;}};raw.set(v,s);texts.set(v,sql);return v;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK)),sql),batch:async statements=>{calls++;const sql=statements.map(s=>texts.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>raw.get(s)));record(out);await after?.(sql);return mutate?mutate(out,sql):out;}};
  const put=async(table,values,target='both')=>{
   const keys=Object.keys(values),definition=catalog.tables.find(t=>t.schema==='public'&&t.name===table),native=Object.entries(values).map(([key,v])=>{const type=definition.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;});
   if(target!=='pg')await d1.prepare('INSERT INTO public__'+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();
   if(target!=='d1')await pg.query('INSERT INTO '+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));
  };
  const seed=async(n,extra={},streamExtra={})=>{
   await put('stream',{id:id(1000+n),channel_id:id(1),platform:'youtube',platform_video_id:'video-'+n,title:'【配信】@everyone 🥞',status:'live',scheduled_start_at:stamp(f.now+60000),...streamExtra});
   await put('notification_outbox',{id:id(n),stream_id:id(1000+n),kind:n%2?'live':'scheduled',created_at:stamp(f.now-1000+n),...extra});
  };
  const oracle=async fn=>{f.allowPg=true;try{return await fn();}finally{f.allowPg=false;}};
  const logical=async native=>(native?(await d1.prepare('SELECT * FROM public__notification_outbox ORDER BY id').all()).results:(await pg.query('SELECT * FROM notification_outbox ORDER BY id')).rows).map(row=>({...row,created_at:new Date(row.created_at).toISOString(),settled_at:row.settled_at===null?null:new Date(row.settled_at).toISOString()}));
  const advance=async ms=>{f.now+=ms;f.mono+=ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();};
  const reset=async()=>{
   before=after=mutate=null;r.__resetState();r.sourceReset();
   for(const table of ['notification_outbox','stream','channel']){await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('DELETE FROM '+table);}
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();f.now=NOW;f.mono=0;f.argv=['node','worker','drain-notifications'];f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.sleeps=[];
   f.env={NOTIFY_PACING_MS:'500',DISCORD_WEBHOOK_URL:'https://discord.example.invalid/hook',PUBLIC_APP_URL:'https://site.example.invalid'};f.post=async()=>new Response(null,{status:204});
   await put('channel',{id:id(1),slug:'talent',display_name:'空澄セナ 🥞',primary_platform:'youtube',review_status:'approved',aliases:[],accent_color:'#7fd4ff'});
   store=r.createD1NotificationStore(binding);calls=bytes=reads=writes=0;
  };
  const drain=options=>r.drainNotifications({now:new Date(f.now),store,...options});
  const pending=()=>d1.prepare('SELECT count(*) n FROM app_notification_claim').first('n');
  const waitFor=async predicate=>{for(let n=0;n<1000;n++){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,2));}throw Error('Local fixture did not settle');};
  await reset();

  await t.test('candidate DTOs, oldest-first limits and native payload/state match original PostgreSQL',async()=>{
   await reset();for(let n=1;n<=3;n++)await seed(n);
   assert.deepEqual(await store.select(2),await oracle(()=>r.sourceSelect(2)));f.pgCalls=0;calls=bytes=reads=writes=0;
   const out=await drain({limit:2});assert.deepEqual(out,{...empty,sent:2});assert.equal(f.pgCalls,0);assert.deepEqual(f.sleeps,[500,500]);
   const payloads=f.requests.map(v=>v.body);assert.deepEqual(payloads[0].allowed_mentions,{parse:[]});assert.ok(payloads[1].content.includes('<t:'));
   t.diagnostic(JSON.stringify({case:'actual-two-notification-drain',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,syntheticHTTP:f.requests.length}));
   f.requests=[];assert.deepEqual(await oracle(()=>r.sourceDrain({now:new Date(f.now),limit:2})),out);assert.deepEqual(f.requests.map(v=>v.body),payloads);assert.deepEqual(await logical(true),await logical(false));assert.equal(await pending(),0);
  });
  await t.test('stale/hidden/30-minute boundary and missing webhook preserve source outcomes and attempts',async()=>{
   await reset();delete f.env.DISCORD_WEBHOOK_URL;
   await seed(1,{created_at:stamp(NOW-1800001)});await seed(2,{}, {is_hidden:true});await seed(3,{created_at:stamp(NOW-1800000)});
   const out=await drain();assert.deepEqual(out,{...empty,skipped:2,retryable:1});assert.equal(f.requests.length,0);assert.equal(await pending(),0);
   assert.deepEqual(await oracle(()=>r.sourceDrain({now:new Date(f.now)})),out);assert.deepEqual(await logical(true),await logical(false));
   await drain();assert.equal(f.logs.filter(v=>v.a[0]==='discord-notify: no webhook configured, notifications will age out').length,2,'one native and one source warning');
  });
  await t.test('4xx,5xx,network,429 and final-attempt outcomes equal the original drain',async()=>{
   for(const [kind,status,attempts] of [['http',404,0],['http',503,0],['http',503,4],['network',0,0],['http',429,0],['http',429,4]]){
    await reset();await seed(1,{attempts});f.post=async()=>{if(kind==='network')throw Error('temporary transport failure');return new Response(status===429?JSON.stringify({retry_after:2.5}):'failure',{status});};
    const out=await drain();assert.equal(f.requests.length,1);assert.equal(f.pgCalls,0);assert.equal(await pending(),0);
    assert.deepEqual(await oracle(()=>r.sourceDrain({now:new Date(f.now)})),out);assert.deepEqual(await logical(true),await logical(false));
   }
  });
  await t.test('provider cooldown spans drains and fifth429 is terminal',async()=>{
   await reset();await seed(1);await seed(2);f.post=async()=>new Response(JSON.stringify({retry_after:120}),{status:429});
   assert.equal((await drain()).retryable,1);assert.equal(f.requests.length,1);
   for(const seconds of [30,30,30]){await advance(seconds*1000);assert.deepEqual(await drain(),empty);assert.equal(await pending(),0);}
   assert.equal(f.requests.length,1);await advance(30000);f.post=async()=>new Response(null,{status:204});assert.equal((await drain()).sent,2);assert.equal(f.requests.length,3);
  });
  await t.test('overlapping actual drains send a claimed row only once and settle before returning',async()=>{
   await reset();await seed(1);let release;const held=new Promise(resolve=>release=resolve);f.post=async()=>{await held;return new Response(null,{status:204});};
   const first=drain();try{await waitFor(()=>f.requests.length===1);assert.deepEqual(await drain({store:r.createD1NotificationStore(binding)}),empty);assert.equal(f.requests.length,1);assert.equal(await pending(),1);release();assert.equal((await first).sent,1);assert.equal(await pending(),0);assert.equal((await logical(true))[0].attempts,1);}finally{release();await first;}
  });
  await t.test('expired owner cannot settle or delete replacement ownership',async()=>{
   await reset();await seed(1);let oldSession,newSession,releaseOld,releaseNew;
   const oldHold=new Promise(resolve=>releaseOld=resolve),newHold=new Promise(resolve=>releaseNew=resolve);
   const old=store.withClaim(id(1),async session=>{oldSession=session;await oldHold;await session.settle('sent',null);});
   await waitFor(()=>oldSession);await advance(31000);
   const replacement=store.withClaim(id(1),async session=>{newSession=session;await newHold;await session.settle('sent',null);});
   try{await waitFor(()=>newSession);releaseOld();await assert.rejects(old,/notification|claim|settle/i);assert.equal(await pending(),1);assert.equal((await logical(true))[0].attempts,0);releaseNew();await replacement;assert.equal((await logical(true))[0].attempts,1);}finally{releaseOld();releaseNew();await Promise.allSettled([old,replacement]);}
  });
  await t.test('unknown claim result starts no HTTP and is retained until lease expiry',async()=>{
   await reset();await seed(1);let lost=true;after=async sql=>{if(lost&&sql.startsWith('INSERT INTO app_notification_claim')){lost=false;throw Error('lost claim acknowledgement');}};
   await drain();assert.equal(f.requests.length,0);assert.equal(await pending(),1);await drain();assert.equal(f.requests.length,0);await advance(31000);assert.equal((await drain()).sent,1);assert.equal(f.requests.length,1);
  });
  await t.test('unknown successful settlement never becomes another failed-attempt write or HTTP retry',async()=>{
   await reset();await seed(1);let lost=true,settles=0;
   after=async sql=>{if(sql.startsWith('UPDATE public__notification_outbox')){settles++;if(lost){lost=false;throw Error('lost settlement acknowledgement');}}};
   await drain();assert.equal(f.requests.length,1);assert.equal(settles,1);assert.equal((await logical(true))[0].outcome,'sent');assert.equal((await logical(true))[0].attempts,1);await drain();assert.equal(f.requests.length,1);
  });
  await t.test('failed settlement retains ownership and does not issue a second outcome command',async()=>{
   await reset();await seed(1);let settlements=0;before=async sql=>{if(sql.startsWith('UPDATE public__notification_outbox')){settlements++;throw Error('database unavailable');}};
   await drain();assert.equal(settlements,1);assert.equal(f.requests.length,1);assert.equal(await pending(),1);assert.equal((await logical(true))[0].attempts,0);await drain();assert.equal(f.requests.length,1);
  });
  await t.test('database-time expiry during settlement rolls back outbox and owner changes together',async()=>{
   await reset();await seed(1);
   await d1.prepare('CREATE TRIGGER fixture_expire_notification AFTER UPDATE ON public__notification_outbox BEGIN UPDATE fixture_clock SET ms=ms+31000; END').run();
   try{await drain();assert.equal(f.requests.length,1);assert.equal((await logical(true))[0].outcome,null);assert.equal((await logical(true))[0].attempts,0);assert.equal(await pending(),1);}finally{await d1.prepare('DROP TRIGGER fixture_expire_notification').run();}
  });
  await t.test('pre-abort, incomplete native store and selection overflow cause no provider work',async()=>{
   await reset();await assert.rejects(drain({store:{storage:'d1'}}),/store/i);assert.deepEqual(await drain({signal:AbortSignal.abort()}),empty);assert.equal(calls+f.pgCalls+f.requests.length,0);
   await assert.rejects(seed(1,{}, {title:'x'.repeat(140000)}),/search source text\/profile bound/);assert.equal(await d1.prepare('SELECT count(*) n FROM public__stream').first('n'),0);
   await seed(1,{}, {thumbnail_url:'x'.repeat(140000)});await assert.rejects(drain(),/bound|receipt/i);assert.equal(f.requests.length,0);assert.equal(await pending(),0);assert.ok(bytes<1000);
  });
  await t.test('abort after claim and insufficient remaining lease cannot start a send',async()=>{
   for(const abort of [true,false]){
    await reset();await seed(1);const control=new AbortController();after=async sql=>{if(sql.startsWith('INSERT INTO app_notification_claim')){if(abort)control.abort();else await advance(25000);}};
    await drain({signal:control.signal});assert.equal(f.requests.length,0);assert.equal((await logical(true))[0].attempts,0);
   }
  });
  await t.test('wall elapsed time also closes a lease when a suspended host monotonic clock lags',async()=>{
   await reset();await seed(1);after=async sql=>{if(sql.startsWith('INSERT INTO app_notification_claim')){f.now+=25000;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();}};
   await drain();assert.equal(f.requests.length,0);assert.equal((await logical(true))[0].attempts,0);
  });
  await t.test('abort during accepted HTTP joins settlement and stops later candidates',async()=>{
   await reset();await seed(1);await seed(2);const control=new AbortController();f.post=async()=>{control.abort();return new Response(null,{status:204});};
   const out=await drain({signal:control.signal});assert.equal(out.sent,1);assert.equal(f.requests.length,1);assert.equal((await logical(true))[0].outcome,'sent');assert.equal((await logical(true))[1].outcome,null);assert.equal(await pending(),0);
  });
  await t.test('retention is strict seven days and once per hour, and cascades claim metadata',async()=>{
   await reset();for(const [n,ago] of [[1,604800001],[2,604800000],[3,1000]])await seed(n,{settled_at:stamp(NOW-ago),outcome:'sent',attempts:1});
   await d1.prepare('INSERT INTO app_notification_claim(notification_id,owner,expires_at)VALUES(?,?,?)').bind(id(1),id(999),stamp(NOW+30000)).run();
   assert.deepEqual(await drain(),empty);assert.equal(await pending(),0);assert.deepEqual((await logical(true)).map(v=>v.id),[id(2),id(3)]);
   await oracle(()=>r.sourceDrain({now:new Date(f.now)}));assert.deepEqual(await logical(true),await logical(false));await advance(1000);await drain();assert.equal((await logical(true)).length,2);await advance(3600000);await drain();assert.equal((await logical(true)).length,1);
  });
  await t.test('actual dry-run CLI renders source-identical payloads without writes; actual native CLI drains',async()=>{
   await reset();await seed(1);await seed(2);f.argv.push('--dry-run','--limit','1');await r.runDrainNotifications({store});const actual=f.logs.filter(v=>v.a[0]==='drain-notifications: would send').map(v=>v.a[1]);assert.equal(actual.length,1);assert.equal(writes,0);assert.equal(f.requests.length,0);assert.equal(f.pgCalls,0);
   f.logs=[];await oracle(()=>r.sourceCli());assert.deepEqual(f.logs.filter(v=>v.a[0]==='drain-notifications: would send').map(v=>v.a[1]),actual);
   f.argv=['node','worker','drain-notifications','--limit','1'];f.pgCalls=0;await r.runDrainNotifications({store});assert.equal(f.requests.length,1);assert.equal(f.pgCalls,0);assert.equal((await logical(true))[0].outcome,'sent');
  });
  await t.test('default actual drain keeps PostgreSQL and malformed native receipts fail closed',async()=>{
   await reset();await seed(1);await oracle(()=>r.drainNotifications({now:new Date(f.now)}));assert.equal(calls,0);assert.equal(f.requests.length,1);
   f.requests=[];mutate=out=>({...out,results:[]});await assert.rejects(drain(),/receipt/i);assert.equal(f.requests.length,0);assert.equal(await pending(),0);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
