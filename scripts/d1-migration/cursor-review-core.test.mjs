import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/cursor-review-migration-source.sql',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'4bb7b6925720d55851cab03294b594abb2cda130648efc811376f2c0674e1044');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const DB_CLOCK="(strftime('%Y-%m-%dT%H:%M:%f',(SELECT ms FROM fixture_clock)/1000.0,'unixepoch') || '000Z')";
const normalizeStamp=s=>s===null?null:s.replace(' ','T').replace(/(?:\+00(?::00)?|Z)$/,'').replace(/(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,(all,time,fraction)=>time+'.'+(fraction??'').padEnd(6,'0'))+'Z';

test('native Cursor live capture and batch ownership against source PostgreSQL',async t=>{
 const originalFlag=process.env.CURSOR_REVIEW_BATCH_ENABLED;const f=globalThis.__cursorCore={now:NOW,pgCalls:0,warnings:[]};const dir=mkdtempSync(tmpdir()+'/d1-cursor-core-');let pg,mf;
 try{
  pg=new PGlite({parsers:{1184:normalizeStamp}});
  await pg.exec(`CREATE SCHEMA cursor_review;CREATE SCHEMA net;CREATE TABLE fixture_clock(at timestamptz);INSERT INTO fixture_clock VALUES('${stamp(NOW)}');CREATE FUNCTION public.fixture_now()RETURNS timestamptz LANGUAGE SQL STABLE AS $$SELECT at FROM public.fixture_clock$$;CREATE TABLE net.test_requests(id bigserial PRIMARY KEY,url text,body jsonb,headers jsonb,timeout int);CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds int DEFAULT 2000) RETURNS bigint LANGUAGE SQL AS $$INSERT INTO net.test_requests(url,body,headers,timeout)VALUES(url,body,headers,timeout_milliseconds)RETURNING id$$;`);
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['public.channel','public.stream','public.stream_event','public.stream_event_stream','cursor_review.config','cursor_review.groups','cursor_review.batches'];
  for(const key of names){
   const table=catalog.tables.find(t=>t.schema+'.'+t.name===key),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()','public.fixture_now()'):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+key+'('+defs.join(',')+')');
   for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);
  }
  for(const key of names)for(const c of catalog.tables.find(t=>t.schema+'.'+t.name===key).constraints.filter(c=>c.kind==='f'&&names.includes(c.refSchema+'.'+c.refTable)))await pg.exec('ALTER TABLE '+key+' ADD '+c.definition);
  const functions=[...source.matchAll(/CREATE OR REPLACE FUNCTION cursor_review\.([a-z_]+)\([^]*?END \$\$;/g)];assert.equal(functions.length,6);
  for(const [sql,name] of functions){
   await pg.exec(sql);
   const actual=(await pg.query("SELECT md5(pg_get_functiondef(p.oid)) AS hash FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cursor_review' AND p.proname=$1",[name])).rows[0].hash;
   assert.equal(actual,catalog.functions.find(fn=>fn.schema==='cursor_review'&&fn.name===name).definitionMd5,name+' source drift');
   await pg.exec(sql.replaceAll('now()','public.fixture_now()').replaceAll('clock_timestamp()','public.fixture_now()'));
  }
  for(const x of catalog.tables.find(v=>v.schema==='public'&&v.name==='stream').triggers.filter(x=>x.function==='cursor_review.enqueue_stream()'))await pg.exec(x.definition);
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createD1CursorReviewStore} from './packages/db/src/d1/cursor-review.ts';export {drainCursorReviews} from './apps/worker/src/lib/cursor-review-drain.ts';export {createD1CursorReviewDrain} from './apps/worker/src/lib/d1-cursor-review-drain.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],plugins:[{name:'native-review-no-pg',setup(b){b.onResolve({filter:/^\.\/(db|log)$/},args=>args.importer.endsWith('/cursor-review-drain.ts')?{path:args.path,namespace:'cursor-stub'}:undefined);b.onLoad({filter:/.*/,namespace:'cursor-stub'},args=>({contents:args.path==='./db'?"export function db(){globalThis.__cursorCore.pgCalls++;throw Error('Unexpected PostgreSQL fallback');}":"export const log={warn:(text)=>globalThis.__cursorCore.warnings.push(text)};",loader:'js'}));}}],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__cursorCore.now]));}static now(){return globalThis.__cursorCore.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"}});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'cursor-core',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'cursor-core-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){const sql=/^CREATE TABLE /i.test(s.sql)?s.sql.replaceAll("'now'","'"+stamp(NOW)+"'"):s.sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll("CAST(unixepoch('subsec') * 1000 AS INTEGER)",'(SELECT ms FROM fixture_clock)');await d1.prepare(sql).run();}
  let calls=0,bytes=0,reads=0,writes=0,before=null,after=null,mutate=null;
  const raw=new WeakMap(),texts=new WeakMap();
  const record=out=>{bytes+=Buffer.byteLength(JSON.stringify(out));for(const v of Array.isArray(out)?out:[out]){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}};
  const wrap=(s,sql)=>{const v={bind:(...a)=>wrap(s.bind(...a),sql),all:async()=>{calls++;await before?.(sql);const out=await s.all();record(out);await after?.(sql);return mutate?mutate(out):out;},run:async()=>{calls++;await before?.(sql);const out=await s.run();record(out);await after?.(sql);return mutate?mutate(out):out;}};raw.set(v,s);texts.set(v,sql);return v;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll("CAST(unixepoch('subsec') * 1000 AS INTEGER)",'(SELECT ms FROM fixture_clock)')),sql),batch:async statements=>{calls++;const sql=statements.map(s=>texts.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>raw.get(s)));record(out);await after?.(sql);return mutate?mutate(out):out;}};
  const put=async(key,values,target='both')=>{const keys=Object.keys(values),table=catalog.tables.find(t=>t.schema+'.'+t.name===key),native=Object.entries(values).map(([key,v])=>{const type=table.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(v):v;});if(target!=='pg')await d1.prepare('INSERT INTO '+key.replace('.','__')+'('+keys.map(quote).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();if(target!=='d1')await pg.query('INSERT INTO '+key+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));};
  const capture=async(on,mode='active')=>{await d1.prepare('UPDATE app_cursor_control SET capture_enabled=? WHERE id=1').bind(Number(on)).run();await d1.prepare('UPDATE cursor_review__config SET mode=?').bind(mode).run();await pg.query('UPDATE cursor_review.config SET mode=$1',[mode]);for(const op of ['insert','update'])await pg.exec('ALTER TABLE public.stream '+(on?'ENABLE':'DISABLE')+' TRIGGER cursor_review_live_'+op);};
  const advance=async ms=>{f.now+=ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();await pg.query('UPDATE fixture_clock SET at=$1',[stamp(f.now)]);};
  const reset=async()=>{before=after=mutate=null;f.now=NOW;f.pgCalls=0;f.warnings=[];await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();await pg.query('UPDATE fixture_clock SET at=$1',[stamp(NOW)]);await capture(false,'disabled');await pg.exec('TRUNCATE net.test_requests');for(const key of [...names].reverse()){await d1.prepare('DELETE FROM '+key.replace('.','__')).run();await pg.exec('DELETE FROM '+key);}await put('cursor_review.config',{id:true,mode:'active',url:'https://api.cursor.com/synthetic-only',api_key:'synthetic-test-only',budget_day:'2026-09-28'});await put('public.channel',{id:id(900),slug:'talent',display_name:'Synthetic talent',primary_platform:'youtube',review_status:'approved',aliases:[]});calls=bytes=reads=writes=0;};
  const stream=async(n,extra={})=>put('public.stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'video-'+n,title:'Synthetic live',status:'scheduled',scheduled_start_at:stamp(f.now),...extra});
  const event=async(n,ids)=>{await put('public.stream_event',{id:id(n),slug:'event-'+n,title:'Synthetic event',detection_method:'collab_overlap'});for(const streamId of ids)await put('public.stream_event_stream',{stream_id:id(streamId),event_id:id(n)});};
  const live=async ids=>{await d1.prepare("UPDATE public__stream SET status='live',actual_start_at=? WHERE id IN(SELECT value FROM json_each(?))").bind(stamp(f.now),JSON.stringify(ids.map(id))).run();await pg.query("UPDATE public.stream SET status='live',actual_start_at=$1 WHERE id=ANY($2::uuid[])",[stamp(f.now),ids.map(id)]);};
  const rows=async(native,table='groups')=>native?(await d1.prepare('SELECT * FROM cursor_review__'+table).all()).results:(await pg.query('SELECT * FROM cursor_review.'+table)).rows;
  const logical=async native=>(await rows(native)).map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>k!=='id').map(([k,v])=>[k,['stream_ids','live_ids','covered_ids'].includes(k)?(typeof v==='string'?JSON.parse(v):v).toSorted():v]))).sort((a,b)=>(a.group_key+JSON.stringify(a.stream_ids)).localeCompare(b.group_key+JSON.stringify(b.stream_ids)));
  const parity=async()=>assert.deepEqual(await logical(true),await logical(false));
  const store=r.createD1CursorReviewStore(binding);
  await reset();

  await t.test('all six captured source definitions are pinned and native schema rejects drift',()=>{for(const name of functions.map(v=>v[1])){const changed=structuredClone(catalog);changed.functions.find(v=>v.schema==='cursor_review'&&v.name===name).definitionMd5='changed';assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/source definition drift/i);}});
  await t.test('capture defaults off for restore and disabled/shadow/pull/active gates match source',async()=>{
   await reset();await stream(1,{status:'live'});assert.equal((await rows(true)).length,0);
   await capture(true,'disabled');await stream(2,{status:'live'});assert.equal((await rows(true)).length,0);
   await capture(true,'shadow');await stream(3,{status:'live'});await parity();assert.equal((await rows(true)).length,1);
   await stream(4,{status:'live',is_hidden:true});await parity();assert.equal((await rows(true)).length,1);
   // 0119 (production since 2026-10-06): 'pull' captures exactly as 'shadow' does.
   await capture(true,'pull');await stream(5,{status:'live'});await parity();assert.equal((await rows(true)).length,2);
  });
  await t.test('same-event expected/live sets,90-second collection and duplicate notices match source',async()=>{
   await reset();for(let n=1;n<=4;n++)await stream(n);await event(800,[1,2,3]);await capture(true);await live([1]);await parity();
   let group=(await rows(true))[0];assert.deepEqual(JSON.parse(group.stream_ids),[id(1),id(2),id(3)]);assert.equal(group.ready_at,stamp(NOW+90000));
   await advance(40000);await live([2]);await live([1]);await parity();assert.equal((await rows(true))[0].ready_at,stamp(NOW+90000));await live([4]);await parity();assert.equal((await rows(true)).length,2);
  });
  await t.test('anchors and membership windows preserve microseconds and exclude ended/hidden/already-owned members',async()=>{
   await reset();await stream(1,{scheduled_start_at:stamp(NOW-21600001),actual_start_at:stamp(NOW)});await stream(2,{scheduled_start_at:stamp(NOW+600000)});await stream(3,{scheduled_start_at:stamp(NOW+600000).replace('000000Z','000001Z')});
   await stream(4,{status:'ended'});await stream(5,{is_hidden:true});await stream(6,{actual_end_at:stamp(NOW-1000)});await event(800,[1,2,3,4,5,6]);await capture(true);await live([1]);await parity();
   assert.deepEqual(JSON.parse((await rows(true))[0].stream_ids),[id(1),id(2)]);assert.equal((await rows(true))[0].anchor_at,stamp(NOW));
  });
  await t.test('remembered membership survives event reassignment and a late newcomer joins the fixed occurrence',async()=>{
   await reset();await stream(1);await stream(2);await stream(3);await event(800,[1,2]);await capture(true);await live([1]);
   await put('public.stream_event',{id:id(801),slug:'event-801',title:'Moved',detection_method:'collab_overlap'});
   await d1.prepare('UPDATE public__stream_event_stream SET event_id=? WHERE stream_id=?').bind(id(801),id(2)).run();await pg.query('UPDATE stream_event_stream SET event_id=$1 WHERE stream_id=$2',[id(801),id(2)]);
   await put('public.stream_event_stream',{stream_id:id(3),event_id:id(800)});await advance(1000);await live([2,3]);await parity();assert.equal((await rows(true)).length,1);assert.deepEqual(JSON.parse((await rows(true))[0].stream_ids),[id(1),id(2),id(3)]);
  });
  await t.test('covered groups reopen collection only for newly-live members and rollback includes capture',async()=>{
   await reset();await stream(1);await stream(2);await event(800,[1,2]);await capture(true);await live([1]);
   await d1.prepare('UPDATE cursor_review__groups SET covered_ids=live_ids').run();await pg.exec('UPDATE cursor_review.groups SET covered_ids=live_ids');await advance(120000);await live([2]);await parity();assert.equal((await rows(true))[0].ready_at,stamp(f.now+90000));
   await stream(3);const initial=await logical(true);await assert.rejects(d1.batch([d1.prepare("UPDATE public__stream SET status='live' WHERE id=?").bind(id(3)),d1.prepare("SELECT json('forced late failure')")]));assert.deepEqual(await logical(true),initial);
  });
  await t.test('65-member expected groups and64-member owned-group overflow are blocked without losing streams',async()=>{
   await reset();for(let n=1;n<=65;n++)await stream(n);await event(800,Array.from({length:65},(_,i)=>i+1));await capture(true);await live([1]);await parity();assert.equal((await rows(true))[0].blocked,'group_limit');
   await reset();for(let n=1;n<=64;n++)await stream(n);await event(800,Array.from({length:64},(_,i)=>i+1));await capture(true);await live([1]);await stream(65);await put('public.stream_event_stream',{stream_id:id(65),event_id:id(800)});await live([65]);await parity();assert.equal((await rows(true)).filter(v=>v.blocked==='group_limit').length,1);
  });
  const batch=async()=>{await stream(1);await stream(2);await event(800,[1,2]);await capture(true);await live([1]);const gn=(await rows(true))[0],gp=(await rows(false))[0];await put('cursor_review.batches',{id:id(700),group_id:gn.id,stream_ids:[id(1),id(2)],live_ids:[id(1)],lease_until:stamp(f.now+1800000)},'d1');await put('cursor_review.batches',{id:id(700),group_id:gp.id,stream_ids:[id(1),id(2)],live_ids:[id(1)],lease_until:stamp(f.now+1800000)},'pg');};
  await t.test('claim/owner assertion/finish preserve original lease and batch coverage snapshot',async()=>{
   await reset();await batch();const actual=await store.claim(id(700),id(600));const original=(await pg.query('SELECT cursor_review.claim_batch($1,$2) value',[id(700),id(600)])).rows[0].value;
   assert.equal(actual.status,original.status);assert.deepEqual(actual.stream_ids,original.stream_ids);assert.equal(actual.lease_until,normalizeStamp(original.lease_until));
   assert.deepEqual(await store.assertOwner(id(700),id(600)),[id(1),id(2)]);assert.deepEqual(await store.claim(id(700),id(601)),{status:'unavailable'});await live([2]);
   assert.equal(await store.finish(id(700),id(600),true),true);assert.equal((await pg.query('SELECT cursor_review.finish_batch($1,$2,true) value',[id(700),id(600)])).rows[0].value,true);await parity();assert.deepEqual(JSON.parse((await rows(true))[0].covered_ids),[id(1)]);assert.equal(await store.finish(id(700),id(600),true),false);await assert.rejects(store.assertOwner(id(700),id(600)),/owner|expired/i);
  });
  await t.test('concurrent owners,wrong owner,failed review and exact expiry cannot steal or finish work',async()=>{
   await reset();await batch();const outcomes=await Promise.all([store.claim(id(700),id(600)),store.claim(id(700),id(601))]);assert.equal(outcomes.filter(v=>v.status==='claimed').length,1);const owner=outcomes[0].status==='claimed'?id(600):id(601);
   assert.equal(await store.finish(id(700),id(999),true),false);assert.equal(await store.finish(id(700),owner,false),true);assert.equal((await rows(true))[0].blocked,'review_failed');
   await reset();await batch();await store.claim(id(700),id(600));await advance(1800000);assert.equal(await store.finish(id(700),id(600),true),false);assert.deepEqual(await store.claim(id(700),id(601)),{status:'unavailable'});await assert.rejects(store.assertOwner(id(700),id(600)),/owner|expired/i);
  });
  await t.test('unknown claim/finish receipts are not retried and malformed identity causes no I/O',async()=>{
   await reset();await batch();calls=0;await assert.rejects(store.claim('invalid',id(600)),/Invalid/i);assert.equal(calls,0);
   let lost=true;after=async sql=>{if(lost&&sql.startsWith('UPDATE cursor_review__batches')){lost=false;throw Error('lost claim acknowledgement');}};
   await assert.rejects(store.claim(id(700),id(600)));assert.deepEqual(await store.claim(id(700),id(600)),{status:'unavailable'});assert.equal((await rows(true,'batches'))[0].state,'running');after=null;
   mutate=()=>({success:true,results:[],meta:{changes:99}});await assert.rejects(store.finish(id(700),id(600),true));mutate=null;assert.equal((await rows(true,'batches'))[0].state,'completed');assert.equal(await store.finish(id(700),id(600),true),false);
  });
  await t.test('live capture probes expected stream IDs without reading unrelated stream history',async()=>{
   const measure=async count=>{await reset();for(let n=1;n<=count;n++)await stream(n,{status:'live'});await stream(999);await event(800,[999]);await capture(true);calls=bytes=reads=writes=0;await binding.prepare("UPDATE public__stream SET status='live',actual_start_at=? WHERE id=?").bind(stamp(f.now),id(999)).all();await pg.query("UPDATE public.stream SET status='live',actual_start_at=$1 WHERE id=$2",[stamp(f.now),id(999)]);await parity();return {calls,bytes,reads,writes};};
   const small=await measure(0),large=await measure(150);t.diagnostic(JSON.stringify({workflow:'capture with0/150 unrelated streams',small,large}));assert.ok(large.reads<=small.reads+32,'capture must not scan unrelated history');
  });
  const seedGroup=async(n,extra={})=>{
   await capture(false);await stream(n,{status:'live'});
   await put('cursor_review.groups',{id:id(2000+n),group_key:'stream:'+id(n),anchor_at:stamp(f.now),created_at:stamp(f.now),stream_ids:[id(n)],live_ids:[id(n)],ready_at:stamp(f.now+n),...extra});
   await capture(true);
  };
  const sourceDispatch=async()=>(await pg.query('SELECT cursor_review.dispatch_ready() value')).rows[0].value;
  const budget=async()=>({native:(await d1.prepare('SELECT budget_day,dispatched FROM cursor_review__config').all()).results[0],source:(await pg.query('SELECT budget_day::text,dispatched FROM cursor_review.config')).rows[0]});
  const dispatchBoth=async()=>{const actual=await store.dispatch(),original=await sourceDispatch();assert.deepEqual({sent:actual.sent,expired:actual.expired},original);await parity();const b=await budget();assert.deepEqual(b.native,b.source);return actual;};
  const config=async(values)=>{for(const [key,v]of Object.entries(values)){await d1.prepare('UPDATE cursor_review__config SET '+key+'=?').bind(v).run();await pg.query('UPDATE cursor_review.config SET '+key+'=$1',[v]);}};
  await t.test('native restore gate and inactive/empty dispatch have one bounded call and no persistent writes',async()=>{
   await reset();await seedGroup(1);await capture(false);assert.deepEqual(await store.dispatch(),{sent:0,expired:0,pending:0});assert.equal(writes,0);
   // 'pull' (0119) is claimed by the PostgreSQL reviewer only; neither side dispatches it.
   for(const mode of ['disabled','shadow','pull']){await capture(true,mode);assert.deepEqual(await dispatchBoth(),{sent:0,expired:0,pending:0});assert.equal(writes,0);}
   await reset();await capture(true);calls=bytes=reads=writes=0;assert.deepEqual(await dispatchBoth(),{sent:0,expired:0,pending:0});assert.equal(calls,1);assert.equal(writes,0);assert.ok(bytes<4096);t.diagnostic(JSON.stringify({workflow:'empty active dispatch',calls,bytes,reads,writes}));
  });
  await t.test('four sends per tick preserve source payload,queued accounting,and durable copied credentials',async()=>{
   await reset();for(let n=1;n<=6;n++)await seedGroup(n);const a=await dispatchBoth();assert.equal(a.sent,4);assert.equal(a.pending,4);
   const q=(await d1.prepare('SELECT * FROM app_cursor_delivery ORDER BY id').all()).results;const original=(await pg.query('SELECT * FROM net.test_requests ORDER BY id')).rows;
   assert.equal(q.length,4);assert.equal(original.length,4);
   for(let i=0;i<4;i++){const payload=JSON.parse(q[i].payload);assert.equal(payload.protocol,original[i].body.protocol);assert.deepEqual(payload.stream_ids,original[i].body.stream_ids);assert.equal(payload.batch_id,q[i].batch_id);assert.equal(q[i].url,original[i].url);assert.equal(q[i].api_key,'synthetic-test-only');assert.equal(q[i].state,'queued');assert.equal(original[i].headers.Authorization,'Bearer synthetic-test-only');assert.equal(original[i].timeout,5000);}
   for(const b of await rows(true,'batches'))assert.ok(BigInt(b.request_id)<0n);
   await config({api_key:'replacement-synthetic-key'});assert.equal((await d1.prepare('SELECT api_key FROM app_cursor_delivery LIMIT 1').all()).results[0].api_key,'synthetic-test-only');
   assert.equal((await dispatchBoth()).sent,2);assert.equal((await rows(true,'batches')).length,6);assert.equal((await dispatchBoth()).sent,0);
  });
  await t.test('eligibility preserves collection,hidden/ended/current-live,coverage,freshness and active-batch guards',async()=>{
   await reset();for(let n=1;n<=6;n++)await seedGroup(n);
   await d1.prepare('UPDATE cursor_review__groups SET covered_ids=live_ids WHERE id=?').bind(id(2001)).run();await pg.query('UPDATE cursor_review.groups SET covered_ids=live_ids WHERE id=$1',[id(2001)]);
   for(const [n,values]of [[2,{is_hidden:true}],[3,{status:'ended'}]])for(const [key,v]of Object.entries(values)){await d1.prepare('UPDATE public__stream SET '+key+'=? WHERE id=?').bind(typeof v==='boolean'?Number(v):v,id(n)).run();await pg.query('UPDATE public.stream SET '+key+'=$1 WHERE id=$2',[v,id(n)]);}
   await d1.prepare('UPDATE cursor_review__groups SET created_at=? WHERE id=?').bind(stamp(f.now-86400000),id(2004)).run();await pg.query('UPDATE cursor_review.groups SET created_at=$1 WHERE id=$2',[stamp(f.now-86400000),id(2004)]);
   await put('cursor_review.batches',{id:id(701),group_id:id(2005),stream_ids:[id(5)],live_ids:[id(5)],lease_until:stamp(f.now+1800000)});
   await capture(false);await stream(7);await capture(true);await d1.prepare('UPDATE cursor_review__groups SET stream_ids=? WHERE id=?').bind(JSON.stringify([id(6),id(7)]),id(2006)).run();await pg.query('UPDATE cursor_review.groups SET stream_ids=$1 WHERE id=$2',[[id(6),id(7)],id(2006)]);
   assert.equal((await dispatchBoth()).sent,0);await advance(6);assert.equal((await dispatchBoth()).sent,1);
  });
  await t.test('UTC budget reset,shared cap and source follow-up-before-budget exit order are preserved',async()=>{
   await reset();for(let n=1;n<=3;n++)await seedGroup(n);await config({dispatched:23});assert.equal((await dispatchBoth()).sent,1);writes=0;assert.equal((await dispatchBoth()).sent,0);assert.equal(writes,0);
   await advance(86400000);await seedGroup(4);assert.equal((await dispatchBoth()).sent,1);assert.equal((await budget()).native.dispatched,1);
   await reset();await seedGroup(1,{runs:2});await seedGroup(2);await seedGroup(3,{runs:2});await config({dispatched:24});assert.equal((await dispatchBoth()).sent,0);
   const gs=await rows(true);assert.equal(gs.find(g=>g.id===id(2001)).blocked,'followup_limit');assert.equal(gs.find(g=>g.id===id(2003)).blocked,null);writes=0;assert.equal((await dispatchBoth()).sent,0);assert.equal(writes,0);
  });
  await t.test('expiry is capped at four and retention at32 while active work is preserved',async()=>{
   await reset();for(let n=1;n<=5;n++){await seedGroup(n);await put('cursor_review.batches',{id:id(700+n),group_id:id(2000+n),stream_ids:[id(n)],live_ids:[id(n)],lease_until:stamp(f.now),state:n%2?'running':'dispatched'});}
   assert.equal((await dispatchBoth()).expired,4);assert.equal((await dispatchBoth()).expired,1);assert.ok((await rows(true)).every(g=>g.blocked==='lease_expired'));
   await reset();for(let n=1;n<=34;n++)await seedGroup(n,{created_at:stamp(f.now-8*86400000+n)});await put('cursor_review.batches',{id:id(701),group_id:id(2034),stream_ids:[id(34)],live_ids:[id(34)],lease_until:stamp(f.now+1800000)});
   await dispatchBoth();assert.equal((await rows(true)).length,2);await dispatchBoth();assert.equal((await rows(true)).length,1);assert.equal((await rows(true))[0].id,id(2034));
  });
  await t.test('concurrent dispatches share source limits without duplicate batch ownership',async()=>{
   await reset();for(let n=1;n<=9;n++)await seedGroup(n);await config({daily_limit:5});const outcomes=await Promise.all([store.dispatch(),store.dispatch(),store.dispatch()]);assert.equal(outcomes.reduce((n,v)=>n+v.sent,0),5);assert.ok(outcomes.every(v=>v.sent<=4));assert.equal((await rows(true,'batches')).length,5);assert.equal(new Set((await rows(true,'batches')).map(b=>b.group_id)).size,5);
   for(let i=0;i<3;i++)await sourceDispatch();await parity();const b=await budget();assert.deepEqual(b.native,b.source);
  });
  await t.test('dispatch probes stream primary keys instead of scanning unrelated live rows',async()=>{
   await reset();for(let n=1;n<=150;n++)await stream(n,{status:'live'});await seedGroup(999);calls=bytes=reads=writes=0;assert.equal((await dispatchBoth()).sent,1);t.diagnostic(JSON.stringify({workflow:'one dispatch,150 unrelated live streams',calls,bytes,reads,writes}));assert.ok(reads<250,'dispatch read rows must stay independent of unrelated stream history');
  });
  await t.test('late transaction failure rolls back enqueue,debits and durable delivery together',async()=>{
   await reset();await seedGroup(1);await d1.prepare('CREATE TRIGGER fixture_slow_cursor AFTER INSERT ON app_cursor_dispatch BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   await assert.rejects(store.dispatch());assert.equal((await rows(true,'batches')).length,0);assert.equal((await budget()).native.dispatched,0);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_delivery').all()).results[0].n,0);await d1.prepare('DROP TRIGGER fixture_slow_cursor').run();assert.equal((await dispatchBoth()).sent,1);
  });
  await t.test('lost enqueue acknowledgement retains durable intent and does not enqueue a duplicate',async()=>{
   await reset();await seedGroup(1);let lost=true;after=async sql=>{if(lost&&sql.includes('app_cursor_dispatch')){lost=false;throw Error('lost dispatch receipt');}};await assert.rejects(store.dispatch());after=null;assert.equal((await rows(true,'batches')).length,1);assert.deepEqual(await store.dispatch(),{sent:0,expired:0,pending:1});
  });
  await t.test('delivery is admitted once before HTTP; lost attempt receipts never grant replay',async()=>{
   await reset();await seedGroup(1);await seedGroup(2);await store.dispatch();const pair=await Promise.all([store.takeDelivery(),store.takeDelivery()]);assert.equal(new Set(pair.map(v=>v.batchId)).size,2);assert.ok(pair.every(v=>v.url==='https://api.cursor.com/synthetic-only'&&v.apiKey==='synthetic-test-only'&&v.leaseMs===1800000));assert.equal(await store.takeDelivery(),null);
   await store.finishDelivery(pair[0],200);await store.finishDelivery(pair[1],null);assert.equal(await store.takeDelivery(),null);assert.deepEqual((await d1.prepare('SELECT http_status FROM app_cursor_delivery ORDER BY id').all()).results.map(v=>v.http_status),[200,null]);
   await reset();await seedGroup(1);await store.dispatch();after=async sql=>{if(sql.startsWith('UPDATE app_cursor_delivery'))throw Error('unknown committed attempt');};await assert.rejects(store.takeDelivery());after=null;assert.equal(await store.takeDelivery(),null);assert.equal((await d1.prepare('SELECT state FROM app_cursor_delivery').all()).results[0].state,'attempted');
  });
  await t.test('delivery expiry,disablement and byte gates cause no external authority or partial debit',async()=>{
   await reset();await seedGroup(1);await store.dispatch();await capture(false);assert.equal(await store.takeDelivery(),null);await capture(true);await advance(1795000);assert.equal(await store.takeDelivery(),null);
   await reset();await seedGroup(1);await config({api_key:'x'.repeat(8193)});await assert.rejects(store.dispatch());assert.equal((await budget()).native.dispatched,0);assert.equal((await rows(true,'batches')).length,0);
   await reset();await seedGroup(1);await assert.rejects(store.dispatch(AbortSignal.abort()));assert.equal(calls,0);
  });

  const nativeDrain=fetcher=>r.createD1CursorReviewDrain(binding,{fetch:fetcher});
  const drain=(native,signal)=>r.drainCursorReviews({store:native,signal,now:()=>f.now});
  await t.test('actual native worker flag and pre-abort gates cause zero database/provider/fallback calls',async()=>{
   await reset();let http=0;const native=nativeDrain(async()=>{http++;throw Error('not allowed');});
   for(const flag of ['', 'false', '1', 'TRUE']){process.env.CURSOR_REVIEW_BATCH_ENABLED=flag;assert.deepEqual(await drain(native),{sent:0,expired:0});}
   process.env.CURSOR_REVIEW_BATCH_ENABLED='true';await drain(native,AbortSignal.abort());assert.equal(calls,0);assert.equal(http,0);assert.equal(f.pgCalls,0);
  });
  await t.test('actual drain commits before bounded HTTP,uses exact protocol,and reports source queued counts',async()=>{
   await reset();process.env.CURSOR_REVIEW_BATCH_ENABLED='true';for(let n=1;n<=6;n++)await seedGroup(n);let http=0,bodyReads=0,cancellations=0;
   const native=nativeDrain(async(url,options)=>{
    http++;const body=JSON.parse(options.body);assert.equal(url,'https://api.cursor.com/synthetic-only');assert.equal(options.method,'POST');assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer synthetic-test-only');assert.equal(options.headers['Content-Type'],'application/json');assert.equal(body.protocol,'tsukimi-cursor-batch/v1');assert.equal(body.stream_ids.length,1);assert.ok(options.signal instanceof AbortSignal);
    assert.equal((await d1.prepare('SELECT state FROM app_cursor_delivery WHERE batch_id=?').bind(body.batch_id).all()).results[0].state,'attempted');
    return new Response(new ReadableStream({pull(){bodyReads++;},cancel(){cancellations++;}},{highWaterMark:0}),{status:200});
   });
   calls=bytes=reads=writes=0;assert.deepEqual(await drain(native),{sent:4,expired:0});assert.equal(http,4);assert.equal(bodyReads,0);assert.equal(cancellations,4);assert.equal(calls,9);assert.ok(bytes<16384);t.diagnostic(JSON.stringify({workflow:'actual four-review drain',calls,bytes,reads,writes,syntheticHTTP:http}));
   assert.deepEqual(await drain(native),{sent:2,expired:0});assert.equal(http,6);writes=0;assert.deepEqual(await drain(native),{sent:0,expired:0});assert.equal(http,6);assert.equal(writes,0);assert.equal(f.pgCalls,0);
  });
  await t.test('HTTP failures and non-2xx deliveries are observed once without automatic retry',async()=>{
   for(const kind of ['http503','network']){await reset();await seedGroup(1);let http=0;const native=nativeDrain(async()=>{http++;if(kind==='network')throw Error('synthetic transport failure');return new Response('ignored',{status:503});});
    assert.deepEqual(await drain(native),{sent:1,expired:0});assert.deepEqual(await drain(native),{sent:0,expired:0});assert.equal(http,1);const row=(await d1.prepare('SELECT state,http_status FROM app_cursor_delivery').all()).results[0];assert.equal(row.state,'observed');assert.equal(row.http_status,kind==='network'?null:503);
   }
  });
  await t.test('lost enqueue receipt backs off five minutes then delivers the existing durable intent once',async()=>{
   await reset();await seedGroup(1);let http=0,lost=true;const native=nativeDrain(async()=>{http++;return new Response(null,{status:204});});after=async sql=>{if(lost&&sql.includes('app_cursor_dispatch')){lost=false;throw Error('lost committed dispatch');}};
   assert.deepEqual(await drain(native),{sent:0,expired:0});assert.equal(http,0);after=null;const firstCalls=calls;await advance(299999);await drain(native);assert.equal(calls,firstCalls);await advance(1);assert.deepEqual(await drain(native),{sent:0,expired:0});assert.equal(http,1);assert.equal((await budget()).native.dispatched,1);assert.equal((await rows(true,'batches')).length,1);assert.ok(f.warnings.length>0);
  });
  await t.test('unknown attempt/outcome acknowledgements never repeat HTTP and do not block another store',async()=>{
   for(const stage of ['attempt','outcome']){await reset();await seedGroup(1);let http=0,lost=true;const native=nativeDrain(async()=>{http++;return new Response(null,{status:204});});after=async sql=>{if(lost&&sql.startsWith('UPDATE app_cursor_delivery')&&sql.includes(stage==='attempt'?"state='attempted'":"state='observed'")){lost=false;throw Error('synthetic lost receipt with private data');}};
    await drain(native);after=null;assert.equal(http,stage==='attempt'?0:1);const count=calls;
    await drain(native);assert.equal(calls,count);await advance(300000);await drain(native);assert.equal(http,stage==='attempt'?0:1);
    const independent=nativeDrain(async()=>{throw Error('no eligible work');});await drain(independent);assert.ok(calls>count);assert.equal(f.pgCalls,0);assert.ok(f.warnings.every(s=>!s.includes('synthetic-test-only')&&!s.includes('private data')&&!s.includes('api.cursor.com')));
   }
  });
  await t.test('shutdown joins an admitted HTTP attempt and settles it without sending the next queued item',async()=>{
   await reset();await seedGroup(1);await seedGroup(2);const controller=new AbortController();let http=0,started;const began=new Promise(resolve=>started=resolve);
   const native=nativeDrain(async(url,options)=>{http++;started();return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));});
   const running=drain(native,controller.signal);await began;controller.abort();assert.deepEqual(await running,{sent:2,expired:0});assert.equal(http,1);assert.deepEqual((await d1.prepare('SELECT state FROM app_cursor_delivery ORDER BY id').all()).results.map(v=>v.state),['observed','queued']);
  });
  await t.test('a suspended host cannot use a stale admitted delivery after resuming',async()=>{
   await reset();await seedGroup(1);let http=0;const native=nativeDrain(async()=>{http++;return new Response(null,{status:204});});after=async sql=>{if(sql.startsWith('UPDATE app_cursor_delivery'))f.now+=1800001;};await drain(native);after=null;assert.equal(http,0);assert.equal((await d1.prepare('SELECT state FROM app_cursor_delivery').all()).results[0].state,'attempted');
  });

 }finally{if(originalFlag===undefined)delete process.env.CURSOR_REVIEW_BATCH_ENABLED;else process.env.CURSOR_REVIEW_BATCH_ENABLED=originalFlag;await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
