import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {d1HostedLimitViolations} from './d1-hosted-limits.mjs';
import {cursorClientFixture as clientFixture,requestBytes,CLIENT_TOKEN} from '../test-helpers/cursor-client-fixture.mjs';
import {d1RuntimeManifest,installD1Runtime} from '../automation-review-d1-runtime.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/cursor-review-migration-source.sql',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'4bb7b6925720d55851cab03294b594abb2cda130648efc811376f2c0674e1044');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const DB_CLOCK="(strftime('%Y-%m-%dT%H:%M:%f',(SELECT ms FROM fixture_clock)/1000.0,'unixepoch') || '000Z')";
const normalizeStamp=s=>s===null?null:s.replace(' ','T').replace(/(?:\+00(?::00)?|Z)$/,'').replace(/(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,(all,time,fraction)=>time+'.'+(fraction??'').padEnd(6,'0'))+'Z';

test('reviewer event schema refuses source-definition drift',()=>{for(const name of ['review_create_stream_event','review_event_requires_member']){const changed=structuredClone(catalog);changed.functions.find(f=>f.schema==='public'&&f.name===name).definitionMd5='drift';assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/source definition drift/);}});

test('native restricted Cursor writes against original PostgreSQL roles and guards',async t=>{
 const originalFlag=process.env.CURSOR_REVIEW_BATCH_ENABLED;const f=globalThis.__cursorWriter={now:NOW,pgCalls:0,warnings:[]};const dir=mkdtempSync(tmpdir()+'/d1-cursor-core-');let pg,mf;
 try{
  const pin=createHash('sha256').update(d1RuntimeManifest()).digest('hex');
  const installed=installD1Runtime(root+'docs/automations/grok-second-pass/releases/'+pin,dir+'/runtime',pin);
  const cursorClientFixture=async(...args)=>{const fixture=await clientFixture(...args);return {...fixture,run:(input,options={})=>fixture.run(input,{...options,nodeArgs:[installed.directory+'/client/automation-cursor-client.mjs']})};};
  pg=new PGlite({parsers:{1184:normalizeStamp}});
  await pg.exec(`CREATE SCHEMA cursor_review;CREATE SCHEMA net;CREATE TABLE fixture_clock(at timestamptz);INSERT INTO fixture_clock VALUES('${stamp(NOW)}');CREATE FUNCTION public.fixture_now()RETURNS timestamptz LANGUAGE SQL STABLE SECURITY DEFINER AS $$SELECT at FROM public.fixture_clock$$;CREATE TABLE net.test_requests(id bigserial PRIMARY KEY,url text,body jsonb,headers jsonb,timeout int);CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds int DEFAULT 2000) RETURNS bigint LANGUAGE SQL AS $$INSERT INTO net.test_requests(url,body,headers,timeout)VALUES(url,body,headers,timeout_milliseconds)RETURNING id$$;`);
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const accountGuard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8');const guardStart=accountGuard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(accountGuard.slice(guardStart,accountGuard.indexOf('$function$;',guardStart)+'$function$;'.length));
  assert.equal((await pg.query("SELECT md5(pg_get_functiondef('public.is_blocked_kamito_account_url(text)'::regprocedure)) hash")).rows[0].hash,catalog.functions.find(f=>f.name==='is_blocked_kamito_account_url').definitionMd5);
  const names=['public.channel','public.channel_platform_link','public.stream','public.stream_event','public.stream_event_stream','public.external_streamer','public.external_stream','public.stream_classification','public.stream_collaborator','cursor_review.config','cursor_review.groups','cursor_review.batches'];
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
  const eventSource=readFileSync(new URL('./fixtures/reviewer-event-source.sql',import.meta.url),'utf8');assert.equal(createHash('sha256').update(eventSource).digest('hex'),'598cfa1205cb136917fc27001940cced0c9158d8254096bd8a6868df6f564684');
  for(const [definition,name]of eventSource.matchAll(/CREATE OR REPLACE FUNCTION public\.([a-z_]+)\([^]*?\n\$\$;/g)){
   await pg.exec(definition);assert.equal((await pg.query("SELECT md5(pg_get_functiondef(p.oid)) hash FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=$1",[name])).rows[0].hash,catalog.functions.find(f=>f.schema==='public'&&f.name===name).definitionMd5);await pg.exec(definition.replaceAll('now()','public.fixture_now()').replaceAll('clock_timestamp()','public.fixture_now()'));
  }
  await pg.exec('CREATE ROLE cursor_batch_reviewer NOLOGIN BYPASSRLS');await pg.exec(source.slice(source.indexOf('GRANT USAGE ON SCHEMA public'),source.indexOf('-- No HTTP in the stream transaction.')));
  await pg.exec('GRANT EXECUTE ON FUNCTION cursor_review.claim_batch(uuid,uuid),cursor_review.assert_owner(),cursor_review.finish_batch(uuid,uuid,boolean),cursor_review.guard_write() TO cursor_batch_reviewer');
  for(const t of catalog.tables.filter(t=>names.includes(t.schema+'.'+t.name)))for(const trigger of t.triggers.filter(t=>t.function==='cursor_review.guard_write()'||t.name==='cursor_batch_event_requires_member'))await pg.exec(trigger.definition);
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export * as writerModule from './packages/db/src/d1/cursor-writer.ts';export {createD1CursorTwitchWriter} from './packages/db/src/d1/cursor-twitch.ts';export {createD1CursorReader,CURSOR_READ_TABLES,CURSOR_READ_ENUMS} from './packages/db/src/d1/cursor-reader.ts';export {createCursorReviewerHandler} from './apps/worker/src/review/cursor-http.ts';export {createNativeCursorReviewer} from './apps/worker/src/review/cursor-native.ts';export {createD1CursorWriter,CURSOR_REVIEW_GRANTS} from './packages/db/src/d1/cursor-writer.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules']});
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
  await reset();

  const writer=r.createD1CursorWriter(binding);
  const own=async(ids=[1])=>{
   await reset();for(const n of [1,2,3])await stream(n,{status:'live'});
   await put('public.external_streamer',{id:id(910),raw_name:'Guest',review_status:'pending',platform:'twitch',platform_channel_id:'555',platform_handle:'syntheticguest',aliases:[]});
   await put('cursor_review.groups',{id:id(800),group_key:'test',anchor_at:stamp(f.now),stream_ids:ids.map(id),live_ids:[id(ids[0])],created_at:stamp(f.now)});
   await put('cursor_review.batches',{id:id(700),group_id:id(800),stream_ids:ids.map(id),live_ids:[id(ids[0])],state:'running',owner_id:id(600),lease_until:stamp(f.now+1800000)});
   for(const n of [1,2])await put('public.stream_classification',{stream_id:id(n),stream_type:'other',confidence:0.5,model:'fixture',raw_json:{original:true}});
   calls=bytes=reads=writes=0;
  };
  const primary=table=>catalog.tables.find(t=>t.schema==='public'&&t.name===table).constraints.find(c=>c.kind==='p').columns;
  const sourceWrite=async(mutations,owner=id(600),role='cursor_batch_reviewer')=>pg.transaction(async tx=>{
   await tx.exec('SET LOCAL ROLE '+role);if(role==='cursor_batch_reviewer'){await tx.query("SELECT set_config('tsukimi.cursor_batch_id',$1,true),set_config('tsukimi.cursor_owner_id',$2,true)",[id(700),owner]);await tx.query('SELECT cursor_review.assert_owner()');}
   for(const m of mutations){
    const params=[],bind=v=>{params.push(v);return '$'+params.length;};let sql;
    if(m.operation==='insert'){const keys=Object.keys(m.values);sql='INSERT INTO public.'+quote(m.table)+'('+keys.map(quote).join(',')+')VALUES('+keys.map(k=>bind(m.values[k])).join(',')+')';}
    else {const condition=[...Object.entries(m.key),...Object.entries(m.expected??{})].map(([k,v])=>quote(k)+' IS NOT DISTINCT FROM '+bind(v)).join(' AND ');
     sql=m.operation==='delete'?'DELETE FROM public.'+quote(m.table)+' WHERE '+condition:'UPDATE public.'+quote(m.table)+' SET '+Object.entries(m.values).map(([k,v])=>quote(k)+'='+bind(v)).join(',')+' WHERE '+condition;}
    const out=await tx.query(sql+' RETURNING '+primary(m.table).map(quote).join(','),params);assert.equal(out.rows.length,1,'source conditional mutation did not match exactly one row');
   }
   return mutations.length;
  });
  const run=mutations=>writer.mutate(id(700),id(600),mutations);
  const classification=(streamId=1,value='game',extra={})=>({table:'stream_classification',operation:'update',key:{stream_id:id(streamId)},values:{stream_type:value},...extra});
  const member=(streamId,eventId=850)=>({table:'stream_event_stream',operation:'insert',values:{stream_id:id(streamId),event_id:id(eventId),added_reason:'manual:grok-review'}});
  const eventRow=(eventId=850)=>({table:'stream_event',operation:'insert',values:{id:id(eventId),slug:'team-'+eventId,title:'Synthetic team',detection_method:'collab_overlap'}});
  const compare=async(table,columns,order=columns[0])=>{
   const n=(await d1.prepare('SELECT '+columns.map(quote).join(',')+' FROM public__'+table+' ORDER BY '+quote(order)).all()).results;
   const p=(await pg.query('SELECT '+columns.map(quote).join(',')+' FROM public.'+table+' ORDER BY '+quote(order))).rows;assert.deepEqual(n,p);
  };
  await t.test('source function definitions and every declared native column grant match restricted PostgreSQL',async()=>{
   for(const [table,grants]of Object.entries(r.CURSOR_REVIEW_GRANTS))for(const operation of ['insert','update']){
    const permitted=[];for(const col of catalog.tables.find(t=>t.schema==='public'&&t.name===table).columns){const row=(await pg.query('SELECT has_column_privilege($1,$2,$3,$4) allowed',['cursor_batch_reviewer','public.'+table,col.name,operation.toUpperCase()])).rows[0];if(row.allowed)permitted.push(col.name);}
    assert.deepEqual([...(grants[operation]??[])].sort(),permitted.sort(),table+' '+operation);
   }
   for(const table of Object.keys(r.CURSOR_REVIEW_GRANTS)){const allowed=(await pg.query('SELECT has_table_privilege($1,$2,$3) allowed',['cursor_batch_reviewer','public.'+table,'DELETE'])).rows[0].allowed;assert.equal(Boolean(r.CURSOR_REVIEW_GRANTS[table].delete),allowed);}
  });
  await t.test('owned classification corrections commit exact allowed fields and preserve the rest',async()=>{
   await own();const commands=[classification(1,'game',{values:{stream_type:'game',game_canonical:'Synthetic Game',resolved_topic_slug:'game',raw_json:'{"manual_override":{"by":"fixture"}}'}})];const actual=await run(commands);assert.equal(actual.changed,await sourceWrite(commands));assert.equal(actual.rows.length,1);await compare('stream_classification',['stream_id','stream_type','game_canonical','resolved_topic_slug','confidence','model']);
   assert.deepEqual(JSON.parse((await d1.prepare('SELECT raw_json FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].raw_json),(await pg.query('SELECT raw_json FROM public.stream_classification WHERE stream_id=$1',[id(1)])).rows[0].raw_json);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_write').all()).results[0].n,0);
  });
  await t.test('unauthorized tables,columns,actions and malformed input are rejected before native I/O',async()=>{
   await own();for(const commands of [[],Array.from({length:49},()=>classification()),[{...classification(),role:'postgres'}],[classification(1,'game',{values:{confidence:0.9}})],[{table:'stream_classification',operation:'insert',values:{stream_id:id(1)}}],[{table:'stream_event',operation:'update',key:{id:id(850)},values:{title:'No'}}],[{table:'external_streamer',operation:'delete',key:{id:id(910)}}],[{table:'cursor_review__config',operation:'update',key:{id:1},values:{mode:'active'}}],[classification(1,'game',{key:{'stream_id OR 1=1':id(1)}})],[classification(1,'game',{values:{raw_json:'x'.repeat(1048577)}})],[classification(1,'bad\u0000text')]]){
    const n=calls;await assert.rejects(run(commands));assert.equal(calls,n);
   }
   await assert.rejects(sourceWrite([classification(1,'game',{values:{confidence:0.9}})]),e=>e.code==='42501');
  });
  await t.test('wrong,finished and expired ownership rejects all direct product writes',async()=>{
   for(const state of ['wrong','completed','expired']){await own();let owner=id(600);if(state==='wrong')owner=id(601);if(state==='completed'){await d1.prepare("UPDATE cursor_review__batches SET state='completed'").run();await pg.exec("UPDATE cursor_review.batches SET state='completed'");}if(state==='expired')await advance(1800000);
    await assert.rejects(writer.mutate(id(700),owner,[classification()]));await assert.rejects(sourceWrite([classification()],owner));await compare('stream_classification',['stream_id','stream_type']);
   }
  });
  await t.test('collaborator inserts force provenance and reject out-of-scope streams',async()=>{
   await own();const cmd={table:'stream_collaborator',operation:'insert',values:{stream_id:id(1),raw_name:'Guest',external_streamer_id:id(910),confidence:1,review_status:'approved',source:'llm'}};
   assert.equal((await run([cmd])).changed,1);await sourceWrite([cmd]);await compare('stream_collaborator',['stream_id','raw_name','external_streamer_id','review_status','source']);assert.equal((await d1.prepare('SELECT source FROM public__stream_collaborator').all()).results[0].source,'manual:grok-review');
   const outside={...cmd,values:{...cmd.values,stream_id:id(2),raw_name:'Outside'}};await assert.rejects(run([outside]));await assert.rejects(sourceWrite([outside]));await compare('stream_collaborator',['stream_id','raw_name']);
  });
  await t.test('membership moves check old and new stream scope while source-permitted deletes work',async()=>{
   await own();await put('public.stream_event',{id:id(850),slug:'initial',title:'Initial',detection_method:'collab_overlap'});await put('public.stream_event_stream',{stream_id:id(1),event_id:id(850)});
   const move={table:'stream_event_stream',operation:'update',key:{stream_id:id(1)},values:{stream_id:id(2)}};await assert.rejects(run([move]));await assert.rejects(sourceWrite([move]));await compare('stream_event_stream',['stream_id','event_id']);
   await d1.prepare('UPDATE cursor_review__batches SET stream_ids=?').bind(JSON.stringify([id(1),id(2)])).run();await pg.query('UPDATE cursor_review.batches SET stream_ids=$1',[[id(1),id(2)]]);assert.equal((await run([move])).changed,1);await sourceWrite([move]);await compare('stream_event_stream',['stream_id','event_id']);
   const remove={table:'stream_event_stream',operation:'delete',key:{stream_id:id(2)}};await run([remove]);await sourceWrite([remove]);await compare('stream_event_stream',['stream_id','event_id']);
  });
  await t.test('external provenance requires both old and new hosts inside the owned scope',async()=>{
   for(const provenance of [null,id(2),id(1)]){await own();await put('public.external_stream',{id:id(920),external_streamer_id:id(910),platform:'twitch',platform_video_id:'broadcast',title:'Before',status:'ended',expires_at:stamp(f.now+60000),detected_via_stream_id:provenance});
    const cmd={table:'external_stream',operation:'update',key:{id:id(920)},values:{title:'After',detected_via_stream_id:id(1)}};
    if(provenance!==id(1)){await assert.rejects(run([cmd]));await assert.rejects(sourceWrite([cmd]));}else{await run([cmd]);await sourceWrite([cmd]);for(const next of [null,id(2)]){const bad={...cmd,values:{detected_via_stream_id:next}};await assert.rejects(run([bad]));await assert.rejects(sourceWrite([bad]));}}await compare('external_stream',['id','title','detected_via_stream_id']);
   }
  });
  await t.test('identity editorial updates remain allowed under a live owner',async()=>{
   await own();const cmd={table:'external_streamer',operation:'update',key:{id:id(910)},expected:{review_status:'pending'},values:{review_status:'approved',display_name:'Verified Guest'}};await run([cmd]);await sourceWrite([cmd]);await compare('external_streamer',['id','display_name','review_status']);
  });
  await t.test('new event parents require final memberships and every late failure rolls back earlier writes',async()=>{
   await own();await assert.rejects(run([classification(),eventRow()]));await assert.rejects(sourceWrite([classification(),eventRow()]));await compare('stream_classification',['stream_id','stream_type']);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,0);
   const valid=[eventRow(),member(1)];assert.equal((await run(valid)).changed,2);await sourceWrite(valid);await compare('stream_event',['id','slug','title']);await compare('stream_event_stream',['stream_id','event_id']);
   const stale=[classification(),{table:'stream_event_stream',operation:'update',key:{stream_id:id(1)},expected:{event_id:id(999)},values:{added_reason:'Should roll back'}}];await assert.rejects(run(stale));await assert.rejects(sourceWrite(stale));await compare('stream_classification',['stream_id','stream_type']);
  });
  await t.test('concurrent compare-and-set mutations have one winner without replay',async()=>{
   await own();const outcomes=await Promise.allSettled([run([classification(1,'game',{expected:{stream_type:'other'}})]),run([classification(1,'talk',{expected:{stream_type:'other'}})])]);assert.equal(outcomes.filter(v=>v.status==='fulfilled').length,1);assert.equal(calls,2);assert.ok(['game','talk'].includes((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].stream_type));
  });
  await t.test('final deadline and lease expiry roll back complete multi-row transactions',async()=>{
   for(const delay of [-1,5000,6000,1800000]){await own();await d1.prepare('CREATE TRIGGER fixture_cursor_write_delay AFTER UPDATE OF stream_type ON public__stream_classification BEGIN UPDATE fixture_clock SET ms=ms+'+delay+';END').run();await assert.rejects(run([classification()]));await d1.prepare('DROP TRIGGER fixture_cursor_write_delay').run();assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].stream_type,'other');assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_write').all()).results[0].n,0);}
  });
  await t.test('unknown acknowledgement retains committed changes and mutating input cannot rewrite an in-flight command',async()=>{
   await own();let loss=true;after=async()=>{if(loss){loss=false;throw Error('lost commit');}};await assert.rejects(run([classification()]));assert.equal(calls,1);after=null;assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].stream_type,'game');
   await own();const commands=[classification()];before=async()=>{commands[0].values.stream_type='talk';};await run(commands);before=null;assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].stream_type,'game');
  });
  await t.test('bounded actual mutations use one atomic call and indexed target lookups',async()=>{
   await own();for(let n=20;n<170;n++)await stream(n,{status:'live'});calls=bytes=reads=writes=0;assert.equal((await run([classification()])).changed,1);assert.equal(calls,1);assert.ok(bytes<65536);assert.ok(reads<200);t.diagnostic(JSON.stringify({workflow:'one owned classification mutation,150 unrelated streams',calls,bytes,reads,writes}));
   const count=calls;await assert.rejects(writer.mutate(id(700),id(600),[classification()],AbortSignal.abort()));assert.equal(calls,count);
  });

  const eventInput=(eventId=850)=>({id:id(eventId),slug:'team-'+eventId,title:'Team',event_tag:'TEAM_T1',detection_method:'collab_overlap'});
  const emptyMember=n=>({stream_id:id(n),expected_event_id:null,expected_added_reason:null,expected_added_at:null});
  const create=(event,members)=>writer.createEvent(id(700),id(600),event,members);
  const sourceEvent=(event,members,role='cursor_batch_reviewer')=>pg.transaction(async tx=>{
   await tx.exec('SET LOCAL ROLE '+role);if(role==='cursor_batch_reviewer'){await tx.query("SELECT set_config('tsukimi.cursor_batch_id',$1,true),set_config('tsukimi.cursor_owner_id',$2,true)",[id(700),id(600)]);await tx.query('SELECT cursor_review.assert_owner()');}
   return (await tx.query('SELECT public.review_create_stream_event($1::jsonb,$2::jsonb) result',[JSON.stringify(event),JSON.stringify(members)])).rows[0].result;
  });
  const eventBoth=async(event,members)=>{const n=await create(event,members),p=await sourceEvent(event,members);assert.deepEqual(n,p);await compare('stream_event',['id','slug','title','event_tag','detection_method','starts_at','ends_at']);await compare('stream_event_stream',['stream_id','event_id','added_reason','added_at'],'stream_id');return n;};
  await t.test('atomic event helper retains the original64-member capability in one bounded call',async()=>{
   await own(Array.from({length:64},(_,i)=>i+1));for(let n=4;n<=64;n++)await stream(n,{status:'live'});calls=bytes=reads=writes=0;
   assert.deepEqual(await eventBoth(eventInput(),Array.from({length:64},(_,i)=>emptyMember(i+1))),{status:'applied',event_id:id(850),changed:64});assert.equal(calls,1);assert.ok(bytes<4096);assert.ok(reads<3000);t.diagnostic(JSON.stringify({workflow:'atomic64-member owned event',calls,bytes,reads,writes}));
  });
  await t.test('event helper moves existing members and preserves exact microsecond snapshot equality',async()=>{
   await own([1,2]);await put('public.stream_event',{id:id(849),slug:'previous',title:'Previous',detection_method:'collab_overlap'});
   const at=stamp(NOW).replace('000000Z','123456Z');await put('public.stream_event_stream',{stream_id:id(1),event_id:id(849),added_reason:null,added_at:at});
   const offset=stamp(NOW+9*3600000).replace('000000Z','123456+09:00');
   const event={...eventInput(),starts_at:stamp(NOW).replace('000000Z','0000005Z'),ends_at:stamp(NOW+60000).replace('000000Z','0000015Z')};
   assert.equal((await eventBoth(event,[emptyMember(2),{stream_id:id(1),expected_event_id:id(849),expected_added_reason:null,expected_added_at:offset}])).changed,2);
  });
  await t.test('event helper reports the first UUID-ordered stale or out-of-scope member like source',async()=>{
   await own([1,2]);await d1.prepare("UPDATE public__stream SET status='ended' WHERE id=?").bind(id(1)).run();await pg.query("UPDATE public.stream SET status='ended' WHERE id=$1",[id(1)]);
   assert.deepEqual(await eventBoth(eventInput(),[{...emptyMember(2),expected_event_id:id(999)},emptyMember(1)]),{status:'out_of_scope',changed:0});
   await own([1,2]);await d1.prepare("UPDATE public__stream SET is_hidden=1 WHERE id=?").bind(id(2)).run();await pg.query('UPDATE public.stream SET is_hidden=true WHERE id=$1',[id(2)]);
   assert.deepEqual(await eventBoth(eventInput(),[emptyMember(2),{...emptyMember(1),expected_event_id:id(999)}]),{status:'stale',changed:0});
  });
  await t.test('event helper preserves conflict/no-op statuses and rejects out-of-batch members atomically',async()=>{
   await own();await put('public.stream_event',{id:id(850),slug:'team-850',title:'Existing',detection_method:'collab_overlap'});assert.deepEqual(await eventBoth(eventInput(),[emptyMember(1)]),{status:'conflict',changed:0});
   await own();await assert.rejects(create(eventInput(),[emptyMember(2)]));await assert.rejects(sourceEvent(eventInput(),[emptyMember(2)]));assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,0);
  });
  await t.test('event argument fields,duplicates,member count and source64KiB limit fail before native I/O',async()=>{
   await own();for(const [event,members]of [[eventInput(),[]],[eventInput(),Array.from({length:65},(_,i)=>emptyMember(i+1))],[eventInput(),[emptyMember(1),emptyMember(1)]],[{...eventInput(),description:'outside helper contract'},[emptyMember(1)]],[{...eventInput(),title:'x'.repeat(65536)},[emptyMember(1)]],[eventInput(),[{...emptyMember(1),extra:true}]],[eventInput(),[{...emptyMember(1),expected_added_reason:undefined}]],[eventInput(),[{...emptyMember(1),expected_added_at:undefined}]]]){
    const count=calls;await assert.rejects(create(event,members));assert.equal(calls,count);await assert.rejects(sourceEvent(event,members));
   }
  });
  await t.test('a late membership race rolls back parent and earlier assignments in both engines',async()=>{
   await own([1,2]);await put('public.stream_event',{id:id(849),slug:'prior',title:'Prior',detection_method:'collab_overlap'});await put('public.stream_event_stream',{stream_id:id(2),event_id:id(849),added_reason:'before',added_at:stamp(NOW)});
   await d1.prepare("CREATE TRIGGER fixture_event_race AFTER INSERT ON public__stream_event WHEN NEW.id='"+id(850)+"' BEGIN UPDATE public__stream_event_stream SET added_reason='raced' WHERE stream_id='"+id(2)+"';END").run();
   await pg.exec("CREATE FUNCTION public.fixture_event_race()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$BEGIN UPDATE public.stream_event_stream SET added_reason='raced' WHERE stream_id='"+id(2)+"';RETURN NEW;END$$;CREATE TRIGGER fixture_event_race AFTER INSERT ON public.stream_event FOR EACH ROW WHEN(NEW.id='"+id(850)+"')EXECUTE FUNCTION public.fixture_event_race()");
   const members=[emptyMember(1),{stream_id:id(2),expected_event_id:id(849),expected_added_reason:'before',expected_added_at:stamp(NOW)}];await assert.rejects(create(eventInput(),members));await assert.rejects(sourceEvent(eventInput(),members));
   await d1.prepare('DROP TRIGGER fixture_event_race').run();await pg.exec('DROP TRIGGER fixture_event_race ON public.stream_event;DROP FUNCTION public.fixture_event_race()');await compare('stream_event',['id','slug']);await compare('stream_event_stream',['stream_id','event_id','added_reason']);
  });
  await t.test('competing event creations have one winner and unknown completion is not replayed',async()=>{
   await own([1,2]);const members=[emptyMember(1),emptyMember(2)];const outcomes=await Promise.all([create(eventInput(850),members),create(eventInput(851),members)]);assert.equal(outcomes.filter(v=>v.status==='applied').length,1);assert.equal(outcomes.filter(v=>v.status==='stale').length,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,1);
   await own();after=async()=>{throw Error('lost event completion');};await assert.rejects(create(eventInput(),[emptyMember(1)]));after=null;assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,1);assert.deepEqual(await create(eventInput(),[emptyMember(1)]),{status:'stale',changed:0});
  });

  await t.test('event ownership, final expiry and database deadline fence the whole transaction',async()=>{
   await own();await assert.rejects(writer.createEvent(id(700),id(601),eventInput(),[emptyMember(1)]));await advance(1800000);await assert.rejects(create(eventInput(),[emptyMember(1)]));await assert.rejects(sourceEvent(eventInput(),[emptyMember(1)]));
   for(const delay of [-1,5000,6000,1800000]){await own();await d1.prepare('CREATE TRIGGER fixture_event_delay AFTER INSERT ON public__stream_event BEGIN UPDATE fixture_clock SET ms=ms+'+delay+';END').run();await assert.rejects(create(eventInput(),[emptyMember(1)]));await d1.prepare('DROP TRIGGER fixture_event_delay').run();assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,0);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_event').all()).results[0].n,0);}
  });
  await t.test('event commands copy inputs, reject cancellation and do not replay an invalid receipt',async()=>{
   await own();const count=calls;await assert.rejects(writer.createEvent(id(700),id(600),eventInput(),[emptyMember(1)],AbortSignal.abort()));assert.equal(calls,count);
   const event=eventInput(),members=[emptyMember(1)];before=async()=>{event.title='Rewritten';members[0].stream_id=id(3);};assert.equal((await create(event,members)).status,'applied');before=null;assert.equal((await d1.prepare('SELECT title FROM public__stream_event').all()).results[0].title,'Team');assert.equal((await d1.prepare('SELECT stream_id FROM public__stream_event_stream').all()).results[0].stream_id,id(1));
   await own();mutate=()=>[];await assert.rejects(create(eventInput(),[emptyMember(1)]));mutate=null;assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,1);
  });
  await t.test('event timestamps preserve fractional rollover and valid Unicode without accepting malformed dates',async()=>{
   await own();const event={...eventInput(),title:'配信 🎮',starts_at:'2026-09-28T23:59:59.9999995+09:00',ends_at:'2026-09-29T00:00:01.0000025+0900'};await eventBoth(event,[emptyMember(1)]);
   for(const stamp of ['2026-02-30T00:00:00Z','2026-09-28T25:00:00Z','2026-09-28T00:00:00+25:00']){const n=calls;await assert.rejects(create({...eventInput(851),starts_at:stamp},[emptyMember(2)]));assert.equal(calls,n);}
  });

  const twitchSql=readFileSync(new URL('../../docs/automations/grok-second-pass/twitch-live-upsert.sql',import.meta.url),'utf8');
  assert.equal(createHash('sha256').update(twitchSql).digest('hex'),'69512f1375b57f1987087111c3ebdbbc465e976d00ccf0f591e7305687b38e38');
  const roleSource=readFileSync(new URL('../../scripts/db/roles/grok_second_pass_role.sql',import.meta.url),'utf8');
  assert.match(roleSource,/GRANT INSERT, UPDATE ON external_stream TO grok_second_pass;/);
  await pg.exec('CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS;GRANT USAGE ON SCHEMA public TO grok_second_pass;GRANT SELECT ON ALL TABLES IN SCHEMA public TO grok_second_pass;GRANT INSERT,UPDATE ON public.external_stream TO grok_second_pass');
  const twitchBatch=r.createD1CursorTwitchWriter(binding,'cursor_batch_reviewer'),twitchScheduled=r.createD1CursorTwitchWriter(binding,'grok_second_pass');
  const twitchEvidence=(extra={})=>({host_id:id(1),external_id:id(910),broadcaster_id:'555',handle:'syntheticguest',broadcast_id:'888888',started_at:stamp(NOW-3600000),observed_at:stamp(NOW),expected_updated_at:null,title:'Verified public broadcast',thumbnail_url:'https://example.test/image.jpg',...extra});
  const nativeTwitch=(evidence=twitchEvidence(),role='cursor_batch_reviewer',owner=id(600))=>(role==='cursor_batch_reviewer'?twitchBatch:twitchScheduled).upsert({evidence,...(role==='cursor_batch_reviewer'?{batch_id:id(700),owner_id:owner}:{})});
  const sourceTwitch=(evidence=twitchEvidence(),role='cursor_batch_reviewer',owner=id(600))=>pg.transaction(async tx=>{await tx.exec('SET LOCAL ROLE '+role);if(role==='cursor_batch_reviewer'){await tx.query("SELECT set_config('tsukimi.cursor_batch_id',$1,true),set_config('tsukimi.cursor_owner_id',$2,true)",[id(700),owner]);await tx.query('SELECT cursor_review.assert_owner()');}const result=await tx.query(twitchSql.replaceAll('now()','public.fixture_now()'),[JSON.stringify(evidence)]);return {status:result.rows.length?'applied':'deferred',applied:result.rows.length,row:result.rows[0]??null};});
  const updateBoth=async(table,n,values)=>{const entries=Object.entries(values);await d1.prepare('UPDATE public__'+table+' SET '+entries.map(([k])=>quote(k)+'=?').join(',')+' WHERE id=?').bind(...entries.map(([,v])=>typeof v==='boolean'?Number(v):v),id(n)).run();await pg.query('UPDATE public.'+table+' SET '+entries.map(([k],i)=>quote(k)+'=$'+(i+1)).join(',')+' WHERE id=$'+(entries.length+1),[...Object.values(values),id(n)]);};
  const twitchSetup=async({ids=[1],secondary=false,handle='syntheticguest',chipStatus='approved'}={})=>{await own(ids);await updateBoth('external_streamer',910,{review_status:'approved',platform:secondary?'youtube':'twitch',platform_channel_id:secondary?'UC-fixture':'555',platform_handle:secondary?'yt-fixture':handle,secondary_platform:secondary?'twitch':null,secondary_channel_id:secondary?'555':null,secondary_handle:secondary?handle:null});await put('public.stream_collaborator',{id:id(970),stream_id:id(1),raw_name:'Guest',external_streamer_id:id(910),review_status:chipStatus,confidence:1,source:'manual:grok-review'});calls=bytes=reads=writes=0;};
  const broadcast=async(extra={})=>put('public.external_stream',{id:id(980),external_streamer_id:id(910),platform:'twitch',platform_video_id:'888888',title:'Curated title',thumbnail_url:'https://example.test/curated.jpg',status:'ended',actual_start_at:stamp(NOW-3600000),actual_end_at:stamp(NOW-10000),detected_via_stream_id:id(1),expires_at:stamp(NOW+1000),last_polled_at:stamp(NOW-10000),updated_at:'2026-09-28T15:29:50.123456Z',...extra});
  const twitchBoth=async(evidence=twitchEvidence(),role='cursor_batch_reviewer')=>{const a=await nativeTwitch(evidence,role),b=await sourceTwitch(evidence,role);assert.equal(a.status,b.status);assert.equal(a.applied,b.applied);if(a.applied){assert.match(a.row.id,/^[0-9a-f-]{36}$/);assert.equal(a.row.platform_video_id,b.row.platform_video_id);assert.equal(a.row.status,b.row.status);}else assert.equal(a.row,null);await compare('external_stream',['external_streamer_id','platform','platform_video_id','title','thumbnail_url','status','actual_start_at','actual_end_at','detected_via_stream_id','expires_at','last_polled_at','updated_at']);return a;};

  await t.test('Cursor Twitch source writer inserts one verified broadcast with Unicode codepoint truncation',async()=>{await twitchSetup();const a=await twitchBoth(twitchEvidence({title:'🎮'.repeat(513),thumbnail_url:'x'.repeat(2049)}));assert.equal(a.status,'applied');const row=await d1.prepare('SELECT title,thumbnail_url FROM public__external_stream WHERE id=?').bind(a.row.id).first();assert.equal([...row.title].length,512);assert.equal(row.thumbnail_url.length,2048);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_twitch').first()).n,0);});
  await t.test('Cursor Twitch secondary slot and microsecond conditional update preserve curated fields and provenance',async()=>{await twitchSetup({secondary:true,ids:[1,2]});await broadcast({detected_via_stream_id:id(2)});const a=await twitchBoth(twitchEvidence({expected_updated_at:'2026-09-29T00:29:50.123456+09:00'}));assert.equal(a.status,'applied');assert.equal(a.row.id,id(980));const row=await d1.prepare('SELECT title,thumbnail_url,detected_via_stream_id FROM public__external_stream WHERE id=?').bind(id(980)).first();assert.deepEqual(row,{title:'Curated title',thumbnail_url:'https://example.test/curated.jpg',detected_via_stream_id:id(2)});});
  await t.test('Cursor Twitch retains SQL-only identity folding and rejected-chip evidence without Grok-only guards',async()=>{for(const [handle,evidence]of [['Kane','kane'],['İane','iane'],['SyntheticGuest','syntheticguest']]){await twitchSetup({handle,chipStatus:'rejected'});assert.equal((await twitchBoth(twitchEvidence({handle:evidence}))).status,'applied');}});
  await t.test('Cursor Twitch original identity,host,channel,chip and identifier eligibility returns deferred',async()=>{for(const mode of ['person-pending','hidden','ended','owner-inactive','owner-pending','no-chip','wrong-id','wrong-handle','long-id','invalid-id','invalid-handle','null-host','null-start']){await twitchSetup();let e=twitchEvidence();if(mode==='person-pending')await updateBoth('external_streamer',910,{review_status:'pending'});if(mode==='hidden')await updateBoth('stream',1,{is_hidden:true});if(mode==='ended')await updateBoth('stream',1,{status:'ended'});if(mode==='owner-inactive')await updateBoth('channel',900,{is_active:false});if(mode==='owner-pending')await updateBoth('channel',900,{review_status:'pending'});if(mode==='no-chip'){await d1.prepare('DELETE FROM public__stream_collaborator').run();await pg.exec('DELETE FROM public.stream_collaborator');}if(mode==='wrong-id')e.broadcaster_id='999';if(mode==='wrong-handle')e.handle='somebody';if(mode==='long-id')e.broadcast_id='1'.repeat(33);if(mode==='invalid-id')e.broadcast_id='live';if(mode==='invalid-handle')e.handle='@syntheticguest';if(mode==='null-host')e.host_id=null;if(mode==='null-start')e.started_at=null;assert.equal((await twitchBoth(e)).status,'deferred',mode);}});
  await t.test('Cursor Twitch five-minute and36-hour boundaries retain source microseconds and offset rounding',async()=>{for(const [extra,status]of [[{observed_at:stamp(NOW-300000)},'applied'],[{observed_at:'2026-09-28T15:24:59.999999Z'},'deferred'],[{observed_at:'2026-09-28T15:30:00.000001Z'},'deferred'],[{started_at:stamp(NOW-36*3600000)},'deferred'],[{started_at:'2026-09-27T03:30:00.000001Z'},'applied'],[{started_at:'2026-09-28T15:30:00.000001Z'},'deferred'],[{started_at:'2026-09-29T00:29:59.9999995+09:00'},'applied']]){await twitchSetup();assert.equal((await twitchBoth(twitchEvidence(extra))).status,status);}});
  await t.test('Cursor Twitch current live or VOD page yields zero rows rather than publishing a twin',async()=>{for(const platform_video_id of ['888888','777777','non-numeric-existing-vod']){await twitchSetup();await broadcast({platform_video_id,status:'live',actual_end_at:null,expires_at:stamp(NOW+3600000)});assert.equal((await twitchBoth(twitchEvidence({expected_updated_at:platform_video_id==='888888'?'2026-09-28T15:29:50.123456Z':null}))).status,'deferred');assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').first()).n,1);}});
  await t.test('Cursor Twitch newer observation and conditional target conflicts cannot revive stale evidence',async()=>{for(const mode of ['newer','stale-token','null-token','other-start','other-person']){await twitchSetup();if(mode==='other-person')await put('public.external_streamer',{id:id(911),raw_name:'Other person',review_status:'approved',platform:'youtube',aliases:[]});await broadcast(mode==='newer'?{last_polled_at:'2026-09-28T15:30:00.000001Z'}:mode==='other-start'?{actual_start_at:stamp(NOW-3600001)}:mode==='other-person'?{external_streamer_id:id(911)}:{});const expected=mode==='null-token'?null:mode==='stale-token'?'2026-09-28T15:29:50.123455Z':'2026-09-28T15:29:50.123456Z';assert.equal((await twitchBoth(twitchEvidence({expected_updated_at:expected}))).status,'deferred',mode);}});
  await t.test('Cursor Twitch incoming and existing provenance retain PostgreSQL BEFORE INSERT/UPDATE scope ordering',async()=>{
    for(const provenance of [null,id(2)]){await twitchSetup();await broadcast({detected_via_stream_id:provenance});const e=twitchEvidence({expected_updated_at:'2026-09-28T15:29:50.123456Z'});await assert.rejects(nativeTwitch(e));await assert.rejects(sourceTwitch(e));await compare('external_stream',['title','status','detected_via_stream_id']);assert.equal((await twitchBoth(twitchEvidence())).status,'deferred','no matching UPDATE WHERE means no old-row guard');}
    await twitchSetup({ids:[2]});await assert.rejects(nativeTwitch());await assert.rejects(sourceTwitch());await compare('external_stream',['platform_video_id']);await updateBoth('external_streamer',910,{review_status:'pending'});assert.equal((await twitchBoth()).status,'deferred','no eligible insert means no provenance guard');
    await twitchSetup({ids:[2]});await broadcast({detected_via_stream_id:id(2)});await assert.rejects(nativeTwitch());await assert.rejects(sourceTwitch(),'incoming INSERT guard runs even if conflict UPDATE WHERE would be false');
  });
  await t.test('Cursor Twitch ownership is required even for deferred evidence and fixed scheduled authority has no batch lease',async()=>{
    await twitchSetup();for(const e of [twitchEvidence(),twitchEvidence({host_id:null})]){await assert.rejects(nativeTwitch(e,'cursor_batch_reviewer',id(601)));await assert.rejects(sourceTwitch(e,'cursor_batch_reviewer',id(601)));}
    await advance(1800000);await assert.rejects(nativeTwitch());await assert.rejects(sourceTwitch());await twitchSetup({ids:[2]});await d1.prepare('DELETE FROM cursor_review__batches').run();await pg.exec('DELETE FROM cursor_review.batches');assert.equal((await twitchBoth(twitchEvidence(),'grok_second_pass')).status,'applied');const n=calls;await assert.rejects(twitchScheduled.upsert({evidence:twitchEvidence(),batch_id:id(700),owner_id:id(600)}));assert.equal(calls,n);
  });
  await t.test('Cursor Twitch final deadline and ownership fences roll back the write and transient command',async()=>{for(const delay of [-1,5000,1800000]){await twitchSetup();await d1.prepare('CREATE TRIGGER fixture_cursor_twitch_delay AFTER INSERT ON public__external_stream BEGIN UPDATE fixture_clock SET ms=ms+('+delay+');END').run();await assert.rejects(nativeTwitch());await d1.prepare('DROP TRIGGER fixture_cursor_twitch_delay').run();assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').first()).n,0);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_twitch').first()).n,0);}});
  await t.test('Cursor Twitch SQL errors roll back both source and native state',async()=>{await twitchSetup();await d1.prepare("CREATE TRIGGER fixture_cursor_twitch_failure AFTER INSERT ON public__external_stream BEGIN SELECT RAISE(ABORT,'fixture');END").run();await pg.exec("CREATE FUNCTION public.fixture_cursor_twitch_failure()RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture';END$$;CREATE TRIGGER fixture_cursor_twitch_failure AFTER INSERT ON public.external_stream FOR EACH ROW EXECUTE FUNCTION public.fixture_cursor_twitch_failure()");try{await assert.rejects(nativeTwitch());await assert.rejects(sourceTwitch());await compare('external_stream',['platform_video_id']);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_twitch').first()).n,0);}finally{await d1.prepare('DROP TRIGGER fixture_cursor_twitch_failure').run();await pg.exec('DROP TRIGGER fixture_cursor_twitch_failure ON public.external_stream;DROP FUNCTION public.fixture_cursor_twitch_failure()');}});
  await t.test('Cursor Twitch evidence is immutable across await and concurrent duplicate evidence applies once',async()=>{await twitchSetup();const e=twitchEvidence();before=()=>{e.host_id=id(3);e.broadcast_id='999999';};const a=await nativeTwitch(e);before=null;assert.equal(a.row.platform_video_id,'888888');assert.equal((await d1.prepare('SELECT detected_via_stream_id FROM public__external_stream').first()).detected_via_stream_id,id(1));await twitchSetup();const pair=await Promise.all([nativeTwitch(),nativeTwitch()]);assert.deepEqual(pair.map(x=>x.status).sort(),['applied','deferred']);assert.equal(calls,2);assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').first()).n,1);});
  await t.test('Cursor Twitch lost or malformed receipts retain committed state without retry',async()=>{for(const fault of ['lost','shape']){await twitchSetup();if(fault==='lost')after=()=>{throw Error('lost acknowledgement');};else mutate=()=>[];await assert.rejects(nativeTwitch());before=after=mutate=null;assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').first()).n,1);assert.equal((await d1.prepare('SELECT count(*) n FROM app_cursor_twitch').first()).n,0);assert.equal((await nativeTwitch()).status,'deferred');}});
  await t.test('Cursor Twitch exact source8KiB evidence limit and invalid fields fail before native I/O',async()=>{
    await twitchSetup();const e=twitchEvidence({ignored:''});e.ignored='x'.repeat(8192-Buffer.byteLength(JSON.stringify(e)));assert.equal(Buffer.byteLength(JSON.stringify(e)),8192);assert.equal((await twitchBoth(e)).status,'applied');const n=calls;
    for(const input of [twitchEvidence({ignored:'x'.repeat(8192)}),twitchEvidence({host_id:'bad'}),twitchEvidence({observed_at:'2026-02-30T00:00:00Z'}),twitchEvidence({title:'\ud800'}),twitchEvidence({handle:'a\0b'}),twitchEvidence({title:{not:'text'}})])await assert.rejects(nativeTwitch(input));
    await assert.rejects(twitchBatch.upsert({evidence:twitchEvidence(),batch_id:id(700),owner_id:id(600),role:'grok_second_pass'}));await assert.rejects(twitchBatch.upsert({evidence:twitchEvidence(),batch_id:id(700),owner_id:id(600)},AbortSignal.abort()));assert.throws(()=>r.createD1CursorTwitchWriter(binding,'postgres'));assert.equal(calls,n);
  });
  await t.test('Cursor Twitch indexed publication stays bounded with unrelated identities',async()=>{await twitchSetup();for(let n=1100;n<1300;n++)await put('public.external_streamer',{id:id(n),raw_name:'Unrelated twitch '+n,platform:'twitch',platform_handle:'unrelated'+n,platform_channel_id:String(n),review_status:'approved',aliases:[]});calls=bytes=reads=writes=0;assert.equal((await twitchBoth()).status,'applied');assert.equal(calls,1);assert.ok(reads<500&&writes<80&&bytes<4096,JSON.stringify({reads,writes,bytes}));t.diagnostic(JSON.stringify({workflow:'source-equivalent Cursor Twitch,200unrelated identities',calls,bytes,reads,writes}));});

  const readTables=['channel','channel_platform_link','external_stream','external_streamer','stream','stream_classification','stream_collaborator','stream_event','stream_event_stream'];
  const query=(table='stream',columns=['id','title'],extra={})=>({table,columns,where:[{column:'id',op:'in',values:[id(1),id(2)]}],limit:64,...extra});
  const read=(q,owner=id(600))=>r.createD1CursorReader(binding).read(id(700),owner,q);
  await t.test('reader exact table/column/type metadata preserves the nine source SELECT grants',async()=>{
    assert.deepEqual(Object.keys(r.CURSOR_READ_TABLES).sort(),readTables);
    for(const [name,labels]of Object.entries(r.CURSOR_READ_ENUMS))assert.deepEqual(labels,catalog.enums.find(e=>e.name===name).labels);
    for(const name of readTables){
      const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name);
      assert.deepEqual(r.CURSOR_READ_TABLES[name].columns,Object.fromEntries(table.columns.map(c=>[c.name,c.type])));
      assert.equal(r.CURSOR_READ_TABLES[name].key,table.constraints.find(c=>c.kind==='p').columns[0]);
      assert.equal((await pg.query("SELECT has_table_privilege('cursor_batch_reviewer',$1,'SELECT') allowed",['public.'+name])).rows[0].allowed,true);
    }
  });
  await t.test('reader current owner gets exact projected fields, related streams and keyset pages without product writes',async()=>{
    await own([1]);calls=reads=writes=bytes=0;
    const first=await read(query('stream',['id','title','is_hidden'],{where:[{column:'status',op:'eq',value:'live'}],limit:2}));
    assert.deepEqual(first.rows,(await pg.query('SELECT id,title,is_hidden::int AS is_hidden FROM public.stream WHERE status=$1 ORDER BY id LIMIT 2',['live'])).rows);
    assert.deepEqual(first.column_types,{id:'uuid',title:'text',is_hidden:'boolean'});assert.equal(first.next,id(2));
    const second=await read(query('stream',['id','title'],{where:[{column:'status',op:'eq',value:'live'}],limit:2,after:first.next}));assert.deepEqual(second.rows,(await pg.query('SELECT id,title FROM public.stream WHERE status=$1 AND id>$2 ORDER BY id LIMIT 2',['live',id(2)])).rows);assert.equal(second.next,null);assert.equal(calls,2);assert.equal(writes,0);
    await assert.rejects(run([classification(2)]));
  });
  await t.test('reader Unicode, NULL, canonical UUID and timestamp predicates preserve source values and microseconds',async()=>{
    await own();await d1.prepare('UPDATE public__stream SET title=?,actual_start_at=? WHERE id=?').bind('猫汰つな 🎮','2026-09-28T15:30:00.123456Z',id(1)).run();await pg.query('UPDATE public.stream SET title=$1,actual_start_at=$2 WHERE id=$3',['猫汰つな 🎮','2026-09-28T15:30:00.123456Z',id(1)]);
    const out=await read(query('stream',['id','title','actual_start_at','actual_end_at'],{where:[{column:'id',op:'eq',value:id(1).toUpperCase()},{column:'actual_start_at',op:'gte',value:'2026-09-29T00:30:00.123456+09:00'},{column:'actual_end_at',op:'eq',value:null}]}));
    assert.deepEqual(out.rows,(await pg.query('SELECT id,title,actual_start_at,actual_end_at FROM public.stream WHERE id=$1 AND actual_start_at>=$2 AND actual_end_at IS NULL',[id(1),'2026-09-28T15:30:00.123456Z'])).rows);assert.equal(out.rows[0].actual_start_at,'2026-09-28T15:30:00.123456Z');
    assert.deepEqual((await read(query('stream',['id'],{where:[{column:'actual_end_at',op:'in',values:[null]}]}))).rows,[]);
  });
  await t.test('reader retains JSON numeric text and array values without JS precision loss or unrequested audit fields',async()=>{
    await own();const json='{"value": 123456789012345678901234567890, "note": "猫"}';await d1.prepare('UPDATE public__stream_classification SET raw_json=? WHERE stream_id=?').bind(json,id(1)).run();await pg.query('UPDATE public.stream_classification SET raw_json=$1 WHERE stream_id=$2',[json,id(1)]);
    const q=query('stream_classification',['stream_id','raw_json'],{where:[{column:'stream_id',op:'eq',value:id(1)}]});const out=await read(q);assert.equal(out.column_types.raw_json,'jsonb');assert.equal(out.rows[0].raw_json,json);assert.ok(out.rows[0].raw_json.includes('123456789012345678901234567890'));
    assert.deepEqual(Object.keys((await read({...q,columns:['stream_id']})).rows[0]),['stream_id']);
    const channel=await read(query('channel',['id','aliases'],{where:[{column:'id',op:'eq',value:id(900)}]}));assert.equal(channel.column_types.aliases,'text[]');assert.deepEqual(JSON.parse(channel.rows[0].aliases),[]);
  });
  await t.test('reader 17- and all-23-column projections stay within hosted D1 function limits and keep the exact wire',async()=>{
    // Hosted D1 rejects a SQL function with more than 32 arguments; one
    // json_object over 17+ columns (34+ arguments) runs locally but not there.
    await own();const all=Object.keys(r.CURSOR_READ_TABLES.stream.columns);assert.equal(all.length,23);
    await d1.prepare('UPDATE public__stream SET title=?,concurrent_viewers=?,game_name_raw=?,thumbnail_url=? WHERE id=?').bind('Wide "title" 猫 \\ \n',42,'Game',null,id(1)).run();await pg.query('UPDATE public.stream SET title=$1,concurrent_viewers=$2,game_name_raw=$3,thumbnail_url=$4 WHERE id=$5',['Wide "title" 猫 \\ \n',42,'Game',null,id(1)]);
    const legacyWire=async(columns,ids)=>{
      // The single json_object output, rebuilt from <=16-pair calls: members are concatenated in projection order.
      const chunks=[];for(let i=0;i<columns.length;i+=16)chunks.push(columns.slice(i,i+16));const rows=[];
      for(const rowId of ids){const row=await d1.prepare('SELECT '+chunks.map((c,i)=>'json_object('+c.map(k=>"'"+k+"',t."+quote(k)).join(',')+') c'+i).join(',')+' FROM public__stream t WHERE id=?').bind(rowId).first();rows.push('{'+chunks.map((_,i)=>row['c'+i].slice(1,-1)).join(',')+'}');}
      return '['+rows.join(',')+']';
    };
    for(const columns of [all.slice(0,17),[...all].reverse()]){
      let after,pages=0;
      do{
        const sqls=[];let wire=null;before=sql=>{sqls.push(sql);};mutate=out=>{wire=out[0].results[0].wire;return out;};calls=reads=writes=bytes=0;
        const page=await read(query('stream',columns,{where:[{column:'id',op:'in',values:[id(1),id(2),id(3)]}],limit:2,...(after?{after}:{})}));before=mutate=null;
        for(const sql of sqls)assert.deepEqual(d1HostedLimitViolations(sql),[],'hosted D1 limit for a '+columns.length+'-column projection');
        const ids=page.rows.map(row=>row.id);
        const source=(await pg.query('SELECT '+columns.map(c=>quote(c)+(r.CURSOR_READ_TABLES.stream.columns[c]==='boolean'?'::int':'')+' AS '+quote(c)).join(',')+' FROM public.stream WHERE id=ANY($1::uuid[]) ORDER BY id',[ids])).rows;
        assert.deepEqual(page.rows,source);assert.deepEqual(page.rows.map(row=>Object.keys(row)),ids.map(()=>columns),'projection key order and NULL-valued keys');
        assert.equal(wire,await legacyWire(columns,ids),'byte-identical wire, so the SQL byte budget is unchanged');assert.equal(writes,0);
        t.diagnostic(JSON.stringify({workflow:'reader-wide-'+columns.length,calls,reads,writes,bytes}));
        after=page.next;pages++;
      }while(after);
      assert.equal(pages,2);
    }
  });
  await t.test('reader enum type errors do not become empty evidence and real comparisons coerce like PostgreSQL',async()=>{
    await own();for(const [table,column,value]of [['stream','status','not_a_status'],['stream','platform','other'],['channel','review_status','unknown']]){
      await assert.rejects(pg.query('SELECT id FROM public.'+table+' WHERE '+column+'=$1',[value]));const count=calls;
      await assert.rejects(read(query(table,['id'],{where:[{column,op:'eq',value}]})));assert.equal(calls,count);
    }
    await d1.prepare('UPDATE public__stream_classification SET confidence=? WHERE stream_id=?').bind(Math.fround(0.1),id(1)).run();await pg.query('UPDATE public.stream_classification SET confidence=$1 WHERE stream_id=$2',[0.1,id(1)]);
    const out=await read(query('stream_classification',['stream_id'],{where:[{column:'confidence',op:'eq',value:0.1}]}));assert.deepEqual(out.rows,(await pg.query('SELECT stream_id FROM public.stream_classification WHERE confidence=$1 ORDER BY stream_id',[0.1])).rows);assert.equal(out.rows.length,1);
  });
  await t.test('batch real filters and conditional writes agree for source decimal and native binary representations',async()=>{
    for(const native of [0.1,Math.fround(0.1)]){
      await own([1]);await d1.prepare('UPDATE public__stream_classification SET confidence=? WHERE stream_id=?').bind(native,id(1)).run();await pg.query('UPDATE stream_classification SET confidence=0.1 WHERE stream_id=$1',[id(1)]);
      const out=await read(query('stream_classification',['stream_id','confidence'],{where:[{column:'confidence',op:'eq',value:0.1}]}));assert.deepEqual(out.rows,(await pg.query('SELECT stream_id,confidence FROM stream_classification WHERE confidence=$1',[0.1])).rows);
      const commands=[classification(1,'game',{expected:{confidence:0.1}})];await run(commands);await sourceWrite(commands);await compare('stream_classification',['stream_id','stream_type']);
    }
    await own();const commands=[{table:'stream_collaborator',operation:'insert',values:{stream_id:id(1),raw_name:'Precision',matched_channel_id:id(900),confidence:0.123456789,review_status:'approved',source:'fixture'}}];await run(commands);await sourceWrite(commands);await compare('stream_collaborator',['stream_id','raw_name','confidence']);
  });
  await t.test('reader rejects absent,wrong,finished and expired authority even when no data rows match',async()=>{
    for(const kind of ['wrong','missing','finished','expired']){
      await own();if(kind==='missing')await d1.prepare('DELETE FROM cursor_review__batches').run();if(kind==='finished')await d1.prepare("UPDATE cursor_review__batches SET state='completed'").run();if(kind==='expired')await advance(1800000);
      await assert.rejects(read(query('stream',['id'],{where:[{column:'id',op:'eq',value:id(999)}]}),kind==='wrong'?id(601):id(600)));assert.equal(writes,0);
    }
  });
  await t.test('reader invalid table,column,SQL selector,shape,value or bound never reaches D1',async()=>{
    await own();const baseline=calls;
    for(const q of [query('cursor_review__config',['api_key']),query('user_profile',['id']),query('stream',['id;DROP TABLE stream']),query('stream',['missing']),query('stream',['id'],{where:[]}),query('stream',['id'],{where:Array(9).fill({column:'id',op:'eq',value:id(1)})}),query('stream',['id'],{where:[{column:'id',op:'in',values:Array(65).fill(id(1))}]}),query('stream',['id'],{where:[{column:'id',op:'in',values:Array(64).fill(id(1))},{column:'id',op:'in',values:Array(20).fill(id(1))}]}),query('stream',['id'],{where:[{column:'title',op:'eq',value:'x'.repeat(17000)}]}),query('stream',['id'],{limit:65}),query('stream',['id'],{offset:10}),query('stream',['id'],{after:'bad'}),query('stream',['id'],{where:[{column:'id',op:'eq',value:'bad'}]}),query('stream',['id'],{where:[{column:'title',op:'eq',value:'\ud800'}]}),query('stream_classification',['stream_id'],{where:[{column:'raw_json',op:'eq',value:'{}'}]})])await assert.rejects(read(q));
    assert.equal(calls,baseline);
  });
  await t.test('reader SQL byte gate fails intact and permits a narrower projection without truncating long evidence',async()=>{
    await own();const description='界'.repeat(17000);await d1.prepare('UPDATE public__stream SET description=? WHERE id=?').bind(description,id(1)).run();
    await assert.rejects(read(query('stream',['id','description'],{where:[{column:'id',op:'eq',value:id(1)}]})),/page|projection|large/i);
    assert.equal((await read(query())).rows.length,2);assert.equal((await d1.prepare('SELECT length(description) n FROM public__stream WHERE id=?').bind(id(1)).first()).n,17000);assert.equal(writes,0);
  });
  await t.test('reader one indexed page has bounded receipts and rejects cancelled,lost or corrupt results without replay',async()=>{
    await own();calls=reads=writes=bytes=0;const out=await read(query());assert.equal(out.rows.length,2);assert.equal(calls,1);assert.equal(writes,0);assert.ok(reads<100);assert.ok(bytes<4000);t.diagnostic(JSON.stringify({workflow:'owned reviewer2row projected page',calls,reads,writes,bytes}));
    const count=calls;await assert.rejects(r.createD1CursorReader(binding).read(id(700),id(600),query(),AbortSignal.abort()));assert.equal(calls,count);
    for(const corrupt of [()=>[],()=>[{success:true,results:[{authorized:1,wire:'[]',next:null}],meta:{changes:0}}],()=>[{success:false,results:[],meta:{changes:0}}]]){mutate=corrupt;await assert.rejects(read(query()));}mutate=null;
    const beforeLost=calls;after=()=>{throw Error('lost read response')};await assert.rejects(read(query()));after=null;assert.equal(calls,beforeLost+1);
  });

  const protocol='tsukimi-cursor-review/v1',token='cursor-local-fixture-'.repeat(3);
  const ownership={batch_id:id(700),owner_id:id(600)};
  const endpoint=async(options={})=>{
    const handler=r.createCursorReviewerHandler({token,store:r.createNativeCursorReviewer(binding,{mode:'write'}),...options});
    const server=http.createServer(handler.handle);
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const request=(operation,args={},options={})=>fetch(`http://127.0.0.1:${server.address().port}/internal/cursor-review`,{
      method:options.method??'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',...options.headers},
      ...(options.method==='GET'?{}:{body:options.raw??JSON.stringify({protocol,operation,...args})})});
    return {handler,request,async call(operation,args={}){const res=await request(operation,args);assert.equal(res.status,200);const json=await res.json();assert.equal(json.protocol,protocol);return json.result;},
      async close(){await new Promise(resolve=>server.close(resolve));await handler.close();}};
  };
  const withEndpoint=async(fn,options={})=>{const f=await endpoint(options);try{return await fn(f);}finally{await f.close();}};
  const unclaimed=async()=>{await own([1,2]);await d1.prepare("UPDATE cursor_review__batches SET state='dispatched',owner_id=NULL").run();await pg.exec("UPDATE cursor_review.batches SET state='dispatched',owner_id=NULL");calls=bytes=reads=writes=0;};

  const reader=r.createD1CursorReader(binding);
  const lookupQuery=(extra={})=>({table:'external_streamer',columns:['id','raw_name','display_name','review_status','platform','platform_channel_id','secondary_platform','secondary_channel_id'],fields:['raw_name','display_name','aliases'],terms:['Guest'],match:'exact',case_sensitive:false,limit:64,...extra});
  const lookup=q=>reader.lookupIdentities(id(700),id(600),q);
  const sourceLookup=async q=>pg.transaction(async tx=>{
    await tx.exec('SET LOCAL ROLE cursor_batch_reviewer');
    await tx.query("SELECT set_config('tsukimi.cursor_batch_id',$1,true),set_config('tsukimi.cursor_owner_id',$2,true)",[id(700),id(600)]);
    await tx.query('SELECT cursor_review.assert_owner()');
    const params=[],bind=v=>{params.push(v);return '$'+params.length;},terms=q.terms.map(v=>q.case_sensitive?bind(v):'lower('+bind(v)+'::text)'),fold=v=>q.case_sensitive?v:'lower('+v+')';
    const match=v=>q.match==='exact'?fold(v)+' IN('+terms.join(',')+')':'('+terms.map(term=>'strpos('+fold(v)+','+term+')>0').join(' OR ')+')';
    const field=c=>c==='aliases'?'EXISTS(SELECT 1 FROM unnest(t.aliases) alias(value) WHERE '+match('alias.value')+')':match('t.'+quote(c));
    const predicates=['('+q.fields.map(field).join(' OR ')+')',...(q.where??[]).map(p=>'t.'+quote(p.column)+(p.op==='eq'?' IS NOT DISTINCT FROM ':'=')+bind(p.value))];if(q.after)predicates.push('t.id>'+bind(q.after));
    const columns=q.columns.map(c=>c==='aliases'?'to_json(t.aliases)::text aliases':'t.'+quote(c));const rows=(await tx.query('SELECT '+columns.join(',')+' FROM public.'+quote(q.table)+' t WHERE '+predicates.join(' AND ')+' ORDER BY t.id LIMIT '+bind(q.limit??64),params)).rows;
    for(const row of rows)if(typeof row.aliases==='string')row.aliases=JSON.stringify(JSON.parse(row.aliases));return rows;
  });
  const sameIdentity=async q=>{const out=await lookup(q);assert.deepEqual(out.rows,await sourceLookup(q));return out;};
  await t.test('identity lookup preserves source name,alias and both platform-slot evidence including pending/rejected rows',async()=>{
    await own();await put('public.external_streamer',{id:id(911),raw_name:'別の人',display_name:'Guest 2',aliases:['猫汰つな',null,'Guest'],platform:'youtube',platform_channel_id:'UCprimary',secondary_platform:'twitch',secondary_channel_id:'12345',secondary_handle:'OtherHandle',review_status:'rejected'});
    assert.equal((await sameIdentity(lookupQuery())).rows.length,2);assert.equal((await sameIdentity(lookupQuery({terms:['猫汰つな'],columns:['id','aliases','review_status']}))).rows[0].aliases,'["猫汰つな",null,"Guest"]');
    const q=lookupQuery({terms:['12345'],fields:['platform_channel_id','secondary_channel_id'],case_sensitive:true});const out=await sameIdentity(q);assert.equal(out.rows[0].id,id(911));assert.equal(out.rows[0].secondary_platform,'twitch');
    assert.equal((await sameIdentity(lookupQuery({terms:['otherhandle'],fields:['platform_handle','secondary_handle']}))).rows[0].id,id(911));
    assert.equal((await sameIdentity(lookupQuery({where:[{column:'review_status',op:'eq',value:'pending'}]}))).rows.length,1);assert.equal(writes,0);
  });
  await t.test('identity lookup preserves PostgreSQL scalar lower,explicit case sensitivity and literal substring semantics',async()=>{
    const cases=[['ÄİΣΟΣ𐐀','äiσοσ𐐨',false,'exact',true],['ΟΣ','ος',false,'exact',false],['ＡＫＡＲＩ','akari',false,'exact',false],['猫汰つな','つな',false,'contains',true],['Guest','guest',true,'exact',false],['Guest','guest',false,'exact',true],["Guest%_\\'","%_\\'",false,'contains',true],['No wildcard','%',false,'contains',false],['絵師 Tsuna Credit','Tsuna',false,'exact',false],['絵師 Tsuna Credit','Tsuna',false,'contains',true]];
    for(const [name,term,sensitive,match,expected]of cases){await own();await d1.prepare('UPDATE public__external_streamer SET display_name=?,aliases=? WHERE id=?').bind(name,JSON.stringify([name,null]),id(910)).run();await pg.query('UPDATE public.external_streamer SET display_name=$1,aliases=$2 WHERE id=$3',[name,[name,null],id(910)]);for(const fields of [['display_name'],['aliases']])assert.equal((await sameIdentity(lookupQuery({fields,terms:[term],case_sensitive:sensitive,match}))).rows.length,Number(expected));}
    await own();await d1.prepare('UPDATE public__external_streamer SET aliases=?').bind('["foo","bar",null]').run();await pg.query('UPDATE public.external_streamer SET aliases=$1',[['foo','bar',null]]);assert.equal((await sameIdentity(lookupQuery({fields:['aliases'],terms:['foobar'],match:'contains'}))).rows.length,0);
  });
  await t.test('identity lookup supports roster names,verified aliases and platform links without broad text projections',async()=>{
    await own();await d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind('["Host alias"]',id(900)).run();await pg.query('UPDATE public.channel SET aliases=$1 WHERE id=$2',[['Host alias'],id(900)]);
    assert.equal((await sameIdentity(lookupQuery({table:'channel',columns:['id','display_name'],fields:['display_name','aliases'],terms:['HOST ALIAS']}))).rows[0].id,id(900));
    await put('public.channel_platform_link',{id:id(920),channel_id:id(900),platform:'youtube',platform_channel_id:'UCCaseSensitive',platform_handle:'@Ｈｏｓｔ'});
    const q=lookupQuery({table:'channel_platform_link',columns:['id','channel_id','platform','platform_channel_id','platform_handle'],fields:['platform_handle'],terms:['@ｈｏｓｔ'],where:[{column:'platform',op:'eq',value:'youtube'}]});assert.equal((await sameIdentity(q)).rows[0].channel_id,id(900));assert.equal((await sameIdentity({...q,fields:['platform_channel_id'],terms:['uccasesensitive'],case_sensitive:true})).rows.length,0);
  });
  await t.test('identity lookup paginates every match once,retains projection byte gates and no writes',async()=>{
    await own();for(let n=1000;n<1065;n++)await put('public.external_streamer',{id:id(n),raw_name:'Fixture-'+n,aliases:['Shared','shared'],review_status:'approved'});
    const q=lookupQuery({columns:['id'],fields:['aliases'],terms:['SHARED']});const a=await sameIdentity(q);assert.equal(a.rows.length,64);assert.equal(a.next,id(1063));const b=await sameIdentity({...q,after:a.next});assert.equal(b.rows.length,1);assert.equal(b.next,null);assert.equal(new Set([...a.rows,...b.rows].map(r=>r.id)).size,65);assert.equal(writes,0);
    await d1.prepare('UPDATE public__external_streamer SET aliases=? WHERE id=?').bind(JSON.stringify(['Guest','界'.repeat(18000)]),id(910)).run();await assert.rejects(lookup(lookupQuery({columns:['id','aliases'],fields:['raw_name']})),/too large/);assert.equal((await lookup(lookupQuery({columns:['id'],fields:['raw_name']}))).rows.length,1);
  });
  await t.test('identity lookup requires current ownership even when no identity matches',async()=>{
    for(const failure of ['wrong','expired','completed']){await own();let owner=id(600);if(failure==='wrong')owner=id(601);if(failure==='expired')await advance(1800000);if(failure==='completed'){await d1.prepare("UPDATE cursor_review__batches SET state='completed'").run();await pg.exec("UPDATE cursor_review.batches SET state='completed'");}await assert.rejects(reader.lookupIdentities(id(700),owner,lookupQuery({terms:['absent']})),/ownership/);assert.equal(writes,0);}
  });
  await t.test('identity lookup refuses unsupported shape,broad fields and malformed terms before I/O',async()=>{
    await own();for(const q of [lookupQuery({table:'stream'}),lookupQuery({fields:['description']}),lookupQuery({fields:['aliases OR 1=1']}),lookupQuery({fields:[]}),lookupQuery({fields:['aliases','aliases']}),lookupQuery({terms:[]}),lookupQuery({terms:['a','b','c','d','e']}),lookupQuery({terms:['']}),lookupQuery({terms:['x'.repeat(513)]}),lookupQuery({terms:['\u0000']}),lookupQuery({terms:['\ud800']}),lookupQuery({match:'similarity'}),lookupQuery({case_sensitive:'false'}),lookupQuery({role:'postgres'}),lookupQuery({columns:['secret']}),lookupQuery({where:[{column:'review_status',op:'eq',value:'invalid'}]})]){const count=calls;await assert.rejects(lookup(q));assert.equal(calls,count);}
    const count=calls;await assert.rejects(read(query('external_streamer',['id'],{terms:['Guest']})));assert.equal(calls,count);
  });
  await t.test('reader and identity lookup retain the exact80value allowance with or without a text profile',async()=>{
    await own();const filters=(n,value=id(1))=>[{column:'id',op:'in',values:Array(64).fill(value)},{column:'id',op:'in',values:Array(n).fill(value)}];
    assert.equal((await read(query('stream',['id'],{where:filters(16)}))).rows.length,1);let count=calls;await assert.rejects(read(query('stream',['id'],{where:filters(17)})),/80/);assert.equal(calls,count);
    for(const sensitive of [false,true]){const q=lookupQuery({where:filters(15,id(910)),case_sensitive:sensitive});assert.equal((await lookup(q)).rows.length,1);count=calls;await assert.rejects(lookup({...q,where:filters(16,id(910))}),/80/);assert.equal(calls,count);}
  });

  await t.test('identity lookup requires the pinned text profile and does not replay failed receipts',async()=>{
    await own();await d1.prepare('DROP TRIGGER app_postgres_text_profile_immutable_UPDATE').run();const profile=(await d1.prepare('SELECT id FROM app_postgres_text_profile').first()).id;
    try{await d1.prepare("UPDATE app_postgres_text_profile SET id='unverified'").run();await assert.rejects(lookup(lookupQuery()),/profile/);}finally{await d1.prepare('UPDATE app_postgres_text_profile SET id=?').bind(profile).run();await d1.prepare("CREATE TRIGGER app_postgres_text_profile_immutable_UPDATE BEFORE UPDATE ON app_postgres_text_profile BEGIN SELECT RAISE(ABORT,'immutable PostgreSQL text profile');END").run();}
    for(const failure of ['lost','shape']){await own();if(failure==='lost')after=()=>{throw Error('lost lookup receipt')};else mutate=out=>{out[0].results=[];return out;};await assert.rejects(lookup(lookupQuery()));assert.equal(calls,1);assert.equal(writes,0);}
  });
  await t.test('exact identity key lookup remains indexed with unrelated people and bounded output',async()=>{
    await own();for(let n=1100;n<1300;n++)await put('public.external_streamer',{id:id(n),raw_name:'Unrelated-'+n,platform:'youtube',platform_channel_id:'UC'+n,review_status:'approved'});calls=bytes=reads=writes=0;
    const result=await sameIdentity(lookupQuery({fields:['raw_name'],terms:['guest'],columns:['id','raw_name']}));assert.equal(result.rows.length,1);assert.equal(calls,1);assert.equal(writes,0);assert.ok(reads<500&&bytes<4096);t.diagnostic(JSON.stringify({workflow:'exact identity lookup,200unrelated people',calls,bytes,reads,writes}));
  });

  await t.test('actual native CLI over verified TLS completes claim,evidence,conditional corrections,event and finish',async()=>{
    await unclaimed();const handler=r.createCursorReviewerHandler({token:CLIENT_TOKEN,store:r.createNativeCursorReviewer(binding,{mode:'write'})});let requests=0,requestBytesTotal=0,responseBytesTotal=0;
    const tls=await cursorClientFixture((req,res)=>{requests++;req.on('data',b=>{requestBytesTotal+=b.length;});return handler.handle(req,res);});
    const call=async(operation,args={})=>{const result=await tls.run(requestBytes(operation,args));assert.equal(result.code,0,result.stderr);assert.equal(result.stderr,'');responseBytesTotal+=Buffer.byteLength(result.stdout);const out=JSON.parse(result.stdout);assert.equal(out.protocol,protocol);return out.result;};
    try{
      const cap=await call('capabilities');assert.equal(cap.role,'cursor_batch_reviewer');assert.equal(cap.ready,true);assert.equal(calls,0);
      const claim=await call('claim',ownership),sourceClaim=(await pg.query('SELECT cursor_review.claim_batch($1,$2) value',[id(700),id(600)])).rows[0].value;assert.equal(claim.status,'claimed');assert.deepEqual(claim.stream_ids,sourceClaim.stream_ids);assert.equal(claim.lease_until,normalizeStamp(sourceClaim.lease_until));
      assert.deepEqual(await call('scope',ownership),[id(1),id(2)]);assert.equal((await call('read',{...ownership,query:query()})).rows.length,2);
      assert.equal((await call('lookup_identities',{...ownership,query:lookupQuery()})).rows[0].review_status,'pending');
      const raw='{"precise":9007199254740993,"small":0.0000000000000000001}',changes=[classification(1,'game',{values:{stream_type:'game',raw_json:raw},expected:{stream_type:'other'}}),{table:'external_streamer',operation:'update',key:{id:id(910)},values:{review_status:'approved'},expected:{review_status:'pending'}},{table:'stream_collaborator',operation:'insert',values:{stream_id:id(1),raw_name:'Guest',external_streamer_id:id(910),confidence:1,review_status:'approved',source:'ignored by grant guard'}}];
      assert.equal((await call('mutate',{...ownership,mutations:changes})).changed,await sourceWrite(changes));await compare('stream_classification',['stream_id','stream_type']);await compare('external_streamer',['id','review_status']);await compare('stream_collaborator',['stream_id','raw_name','source','external_streamer_id']);
      const readback=await call('read',{...ownership,query:{table:'stream_classification',columns:['stream_id','raw_json'],where:[{column:'stream_id',op:'eq',value:id(1)}],limit:1}});assert.equal(readback.rows[0].raw_json,raw);
      const e={...eventInput(),starts_at:'2026-09-28T15:30:00.123456Z'},members=[emptyMember(1),emptyMember(2)];assert.deepEqual(await call('create_event',{...ownership,event:e,members}),await sourceEvent(e,members));await compare('stream_event_stream',['stream_id','event_id','added_reason']);
      assert.equal((await call('read',{...ownership,query:{table:'stream_event',columns:['id','starts_at'],where:[{column:'id',op:'eq',value:e.id}],limit:1}})).rows[0].starts_at,normalizeStamp(e.starts_at));
      assert.equal(await call('finish',{...ownership,succeeded:true}),true);assert.equal((await pg.query('SELECT cursor_review.finish_batch($1,$2,true) value',[id(700),id(600)])).rows[0].value,true);
      assert.equal(requests,10);assert.equal(calls,9);assert.ok(requestBytesTotal<8192&&responseBytesTotal<8192);t.diagnostic(JSON.stringify({workflow:'actual CLI/TLS/native owned review',requests,requestBytesTotal,responseBytesTotal,calls,bytes,reads,writes}));
    }finally{await tls.close();await handler.close();}
  });
  await t.test('actual CLI never retries a committed write after its HTTP receipt is lost',async()=>{
    await own();const handler=r.createCursorReviewerHandler({token:CLIENT_TOKEN,store:r.createNativeCursorReviewer(binding,{mode:'write'})});let requests=0;
    const tls=await cursorClientFixture((req,res)=>{requests++;const end=res.end;res.end=function(...args){if(res.statusCode===200){res.destroy();return res;}return end.apply(res,args);};return handler.handle(req,res);});
    try{const result=await tls.run(requestBytes('mutate',{...ownership,mutations:[classification()]}));assert.notEqual(result.code,0);assert.equal(result.stdout,'');assert.equal(JSON.parse(result.stderr).outcome,'unknown');assert.equal(requests,1);assert.equal(calls,1);assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).first()).stream_type,'game');assert.equal((await rows(true,'batches'))[0].state,'running');}finally{await tls.close();await handler.close();}
  });
  await t.test('actual CLI preserves report-only and distinguishes failed work from acknowledged finish',async()=>{
    await unclaimed();const handler=r.createCursorReviewerHandler({token:CLIENT_TOKEN,store:r.createNativeCursorReviewer(binding,{mode:'report-only'})});const tls=await cursorClientFixture(handler.handle);
    try{const claim=await tls.run(requestBytes('claim',ownership));assert.equal(claim.code,0,claim.stderr);assert.equal(JSON.parse(claim.stdout).result.status,'claimed');const n=calls;const blocked=await tls.run(requestBytes('mutate',{...ownership,mutations:[classification()]}));assert.equal(JSON.parse(blocked.stderr).outcome,'rejected');assert.equal(calls,n);const finish=await tls.run(requestBytes('finish',{...ownership,succeeded:false}));assert.equal(finish.code,0,finish.stderr);assert.equal(JSON.parse(finish.stdout).result,true);assert.equal((await rows(true,'batches'))[0].state,'failed');assert.equal((await rows(true))[0].blocked,'review_failed');const again=await tls.run(requestBytes('finish',{...ownership,succeeded:true}));assert.equal(again.code,0,again.stderr);assert.equal(JSON.parse(again.stdout).result,false);}finally{await tls.close();await handler.close();}
  });

  await t.test('actual CLI/TLS Cursor Twitch operation applies exact evidence and report-only never writes',async()=>{
    await twitchSetup();const handler=r.createCursorReviewerHandler({token:CLIENT_TOKEN,store:r.createNativeCursorReviewer(binding,{mode:'write'})});const tls=await cursorClientFixture(handler.handle);try{const out=await tls.run(requestBytes('upsert_twitch',{...ownership,evidence:twitchEvidence()}));assert.equal(out.code,0,out.stderr);assert.equal(JSON.parse(out.stdout).result.status,'applied');assert.equal(calls,1);const duplicate=await tls.run(requestBytes('upsert_twitch',{...ownership,evidence:twitchEvidence()}));assert.equal(duplicate.code,0,duplicate.stderr);assert.equal(JSON.parse(duplicate.stdout).result.status,'deferred');assert.equal(calls,2);}finally{await tls.close();await handler.close();}
    await twitchSetup();await withEndpoint(async f=>{const cap=await f.call('capabilities');assert.equal(cap.max_twitch_evidence_bytes,8192);assert.equal(cap.ready,false);assert.equal((await f.request('upsert_twitch',{...ownership,evidence:twitchEvidence()})).status,403);assert.equal(calls,0);},{store:r.createNativeCursorReviewer(binding,{mode:'report-only'})});
  });

  await t.test('HTTP Cursor construction and capabilities are inert and credentials never imply a backend SQL route',async()=>{
    await own();for(const options of [{token:undefined},{token:'short'},{store:undefined}])await withEndpoint(async f=>assert.equal((await f.request('capabilities')).status,503),options);
    await withEndpoint(async f=>{const cap=await f.call('capabilities');assert.equal(cap.role,'cursor_batch_reviewer');assert.equal(cap.storage,'d1');assert.equal(cap.ready,true);assert.equal(cap.mode,'write');assert.equal(cap.max_event_members,64);assert.equal(cap.max_mutations,48);assert.deepEqual(cap.operations,['capabilities','claim','scope','read','lookup_identities','find_collaborators','party_recheck','mutate','create_event','upsert_twitch','finish']);});
    assert.equal(calls,0);
  });
  await t.test('HTTP Cursor auth, Origin, method, media, protocol and outer schemas reject before native I/O',async()=>{
    await own();await withEndpoint(async f=>{
      for(const [options,status]of [[{headers:{authorization:'Bearer other'}},401],[{headers:{origin:'https://untrusted.test'}},403],[{method:'GET'},405],[{headers:{'content-type':'text/plain'}},415],[{raw:'invalid JSON'},400]])assert.equal((await f.request('capabilities',{},options)).status,status);
      for(const [op,args]of [['capabilities',{protocol:'wrong'}],['execute_sql',{sql:'DELETE FROM stream'}],['capabilities',{role:'postgres'}],['claim',{...ownership,databaseUrl:'postgres://secret'}],['claim',{batch_id:'bad',owner_id:id(600)}],['finish',{...ownership,succeeded:'true'}],['mutate',{...ownership,mutations:Array(49).fill(classification())}],['create_event',{...ownership,event:eventInput(),members:Array(65).fill(emptyMember(1))}]])assert.equal((await f.request(op,args)).status,400);
      assert.equal((await f.request('capabilities',{padding:'x'.repeat(1049601)})).status,413);assert.equal(calls,0);
    });
  });
  await t.test('HTTP Cursor claim, duplicate, scope and exact native conditional write match the source workflow',async()=>{
    await unclaimed();await withEndpoint(async f=>{
      const claim=await f.call('claim',ownership),original=(await pg.query('SELECT cursor_review.claim_batch($1,$2) value',[id(700),id(600)])).rows[0].value;
      assert.equal(claim.status,'claimed');assert.deepEqual(claim.stream_ids,original.stream_ids);assert.equal(claim.lease_until,normalizeStamp(original.lease_until));
      assert.deepEqual(await f.call('claim',{...ownership,owner_id:id(601)}),{status:'unavailable'});assert.deepEqual(await f.call('scope',ownership),[id(1),id(2)]);
      const mutations=[classification(1,'game',{expected:{stream_type:'other'}})];assert.equal((await f.call('mutate',{...ownership,mutations})).changed,await sourceWrite(mutations));await compare('stream_classification',['stream_id','stream_type','model']);
      assert.equal(await f.call('finish',{...ownership,succeeded:true}),true);assert.equal((await pg.query('SELECT cursor_review.finish_batch($1,$2,true) value',[id(700),id(600)])).rows[0].value,true);
      assert.equal(await f.call('finish',{...ownership,succeeded:true}),false);assert.deepEqual(JSON.parse((await rows(true,'groups'))[0].covered_ids),[id(1)]);
      assert.equal((await f.request('mutate',{...ownership,mutations:[classification(1,'other')]})).status,500);
    });
  });
  await t.test('HTTP Cursor named read exposes only owned-authorized public evidence in the lossless wire format',async()=>{
    await own([1]);await withEndpoint(async f=>{const cap=await f.call('capabilities');assert.equal(cap.evidence_reads,true);assert.equal(cap.ready,true);const result=await f.call('read',{...ownership,query:query('stream',['id','title'])});assert.equal(result.rows.length,2);assert.deepEqual(result.column_types,{id:'uuid',title:'text'});const count=calls;assert.equal((await f.request('read',{...ownership,query:query('cursor_review__config',['api_key'])})).status,500);assert.equal(calls,count);});
  });
  await t.test('HTTP identity lookup exposes the fixed bounded evidence operation without widening writer scope',async()=>{
    await own();await withEndpoint(async f=>{assert.ok((await f.call('capabilities')).operations.includes('lookup_identities'));const result=await f.call('lookup_identities',{...ownership,query:lookupQuery()});assert.equal(result.rows[0].id,id(910));assert.equal(result.rows[0].review_status,'pending');const count=calls;assert.equal((await f.request('lookup_identities',{...ownership,query:lookupQuery({fields:['description']})})).status,500);assert.equal((await f.request('lookup_identities',{...ownership,query:lookupQuery(),role:'grok_second_pass'})).status,400);assert.equal(calls,count);assert.equal(writes,0);});
  });

  await t.test('HTTP Cursor preserves identity approval and forced collaborator provenance, while forbidden grants do no I/O',async()=>{
    await own();await withEndpoint(async f=>{
      const changes=[{table:'external_streamer',operation:'update',key:{id:id(910)},expected:{review_status:'pending'},values:{review_status:'approved'}},{table:'stream_collaborator',operation:'insert',values:{stream_id:id(1),raw_name:'Guest',external_streamer_id:id(910),confidence:1,review_status:'approved',source:'spoofed'}}];
      assert.equal((await f.call('mutate',{...ownership,mutations:changes})).changed,2);await sourceWrite(changes);await compare('external_streamer',['id','review_status']);await compare('stream_collaborator',['stream_id','raw_name','external_streamer_id','source']);
      const count=calls;for(const mutation of [{table:'stream',operation:'update',key:{id:id(1)},values:{title:'forbidden'}},classification(1,'other',{values:{model:'spoofed'}}),{table:'external_streamer',operation:'delete',key:{id:id(910)}}])assert.equal((await f.request('mutate',{...ownership,mutations:[mutation]})).status,500);
      assert.equal(calls,count);
    });
  });
  await t.test('HTTP Cursor wrong owner, exact lease expiry and later out-of-scope mutation cannot commit partial changes',async()=>{
    await own();await withEndpoint(async f=>{
      assert.equal((await f.request('mutate',{...ownership,owner_id:id(601),mutations:[classification()]})).status,500);
      assert.equal((await f.request('mutate',{...ownership,mutations:[classification(),classification(2)]})).status,500);await compare('stream_classification',['stream_id','stream_type']);
      await advance(1800000);assert.equal((await f.request('mutate',{...ownership,mutations:[classification()]})).status,500);assert.equal(await f.call('finish',{...ownership,succeeded:true}),false);await compare('stream_classification',['stream_id','stream_type']);
    });
  });
  await t.test('HTTP Cursor retains the original atomic64-member event operation instead of the Grok16-member limit',async()=>{
    await own([1,2]);for(let n=4;n<=65;n++)await stream(n,{status:'live'});const ids=[1,2,...Array.from({length:62},(_,i)=>i+4)],members=ids.map(emptyMember);
    await d1.prepare('UPDATE cursor_review__batches SET stream_ids=?').bind(JSON.stringify(ids.map(id))).run();await pg.query('UPDATE cursor_review.batches SET stream_ids=$1',[ids.map(id)]);
    await withEndpoint(async f=>{const result=await f.call('create_event',{...ownership,event:eventInput(),members});assert.deepEqual(result,await sourceEvent(eventInput(),members));assert.equal(result.changed,64);await compare('stream_event_stream',['stream_id','event_id','added_reason']);});
  });
  await t.test('HTTP Cursor report-only allows ownership bookkeeping but cannot call either product writer',async()=>{
    await unclaimed();await withEndpoint(async f=>{
      assert.equal((await f.call('capabilities')).mode,'report-only');assert.equal((await f.call('claim',ownership)).status,'claimed');assert.deepEqual(await f.call('scope',ownership),[id(1),id(2)]);const count=calls;
      for(const [op,args]of [['mutate',{mutations:[classification()]}],['create_event',{event:eventInput(),members:[emptyMember(1)]}]])assert.equal((await f.request(op,{...ownership,...args})).status,403);
      assert.equal(calls,count);assert.equal(await f.call('finish',{...ownership,succeeded:false}),true);assert.equal((await rows(true))[0].blocked,'review_failed');
    },{store:r.createNativeCursorReviewer(binding,{mode:'report-only'})});
  });
  await t.test('HTTP Cursor lost claim, write and finish receipts are never replayed or exposed as success',async()=>{
    for(const phase of ['claim','mutate','finish']){
      if(phase==='claim')await unclaimed();else await own();
      await withEndpoint(async f=>{
        let faults=0;after=()=>{faults++;throw Error('postgres://private and secret SQL');};
        const args=phase==='mutate'?{...ownership,mutations:[classification()]}:phase==='finish'?{...ownership,succeeded:false}:ownership;
        const response=await f.request(phase,args),out=await response.json();after=null;assert.equal(response.status,500);assert.equal(out.error,'review_outcome_unknown; verify state before any future attempt');assert.equal(faults,1);assert.equal(calls,1);
        const current=(await rows(true,'batches'))[0];if(phase==='claim'){assert.equal(current.state,'running');assert.equal(current.owner_id,id(600));}else if(phase==='finish')assert.equal(current.state,'failed');else assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).first()).stream_type,'game');
      });
    }
  });
  await t.test('HTTP Cursor permits two active requests, rejects overlap before I/O and joins close exactly once',async()=>{
    await own([1,2]);const selected=r.createNativeCursorReviewer(binding),entered=Promise.withResolvers(),release=Promise.withResolvers();let enteredCount=0,closed=0;
    const f=await endpoint({store:{...selected,close:async()=>{closed++;await selected.close();}}});let one,two,closing;
    before=async()=>{if(++enteredCount===2)entered.resolve();await release.promise;};
    try{
      one=f.call('scope',ownership);two=f.call('scope',ownership);await Promise.race([entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('missing concurrent native calls')),2000).unref())]);assert.equal(calls,2);
      assert.equal((await f.request('scope',ownership)).status,429);assert.equal(calls,2);closing=f.handler.close();assert.equal(closed,0);assert.equal((await f.request('scope',ownership)).status,503);
      before=null;release.resolve();assert.deepEqual(await one,[id(1),id(2)]);assert.deepEqual(await two,[id(1),id(2)]);await closing;await f.handler.close();assert.equal(closed,1);
    }finally{before=null;release.resolve();await Promise.allSettled([one,two,closing]);await f.close();}
  });
  await t.test('HTTP Cursor caps UTF-8 response bytes and never leaks raw SQL or connection details',async()=>{
    await own();await withEndpoint(async f=>{const response=await f.request('capabilities');assert.equal(response.status,500);assert.equal((await response.json()).error,'review_outcome_unknown; verify state before any future attempt');},{store:{call:async()=>({padding:'界'.repeat(22000)}),close:async()=>{}}});assert.equal(calls,0);
  });

  // Actual scheduled role SQL, including provenance stamping and personal-data revokes.
  assert.equal(createHash('sha256').update(roleSource).digest('hex'),'fec75d49e4d2918634f920a32e2001f28897df4ce565b136f9f24cecf6f3c455');
  await pg.exec('CREATE ROLE anon;CREATE ROLE authenticated;CREATE SCHEMA extensions;');
  for(const name of ['user_profile','user_favorite','user_playlist','user_playlist_item','user_music_preference','user_clip_favorite','user_clip_block','user_clip_channel_block','user_role_assignment','stream_note','stream_watch_progress','listening_event','notification_outbox','private_grok_webhook','subtitle_cue_feedback','user_feedback','note_storage_budget','llm_request_budget','youtube_live_refresh_budget'])await pg.exec('CREATE TABLE public.'+name+'(id uuid PRIMARY KEY)');
  await pg.exec(roleSource.replace(/\\if[^]*?\\endif\n/g,'').split('\n').filter(line=>!line.startsWith('\\')).join('\n'));
  await pg.exec(eventSource.replaceAll('now()','public.fixture_now()').replaceAll('clock_timestamp()','public.fixture_now()'));
  const scheduled=()=>r.writerModule.createD1ScheduledWriter(binding);
  const scheduledSource=commands=>sourceWrite(commands,undefined,'grok_second_pass');
  const scheduledEventSource=(event,members)=>sourceEvent(event,members,'grok_second_pass');
  const noBatch=async()=>{await d1.prepare('DELETE FROM cursor_review__batches').run();await pg.exec('DELETE FROM cursor_review.batches');};
  await t.test('scheduled exact column/delete grants match the full source role without private authority',async()=>{
   for(const [table,grants]of Object.entries(r.CURSOR_REVIEW_GRANTS))for(const operation of ['insert','update','delete']){
    if(operation==='delete'){assert.equal(Boolean(grants.delete),(await pg.query('SELECT has_table_privilege($1,$2,$3) allowed',['grok_second_pass','public.'+table,'DELETE'])).rows[0].allowed);continue;}
    const allowed=[];for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===table).columns)if((await pg.query('SELECT has_column_privilege($1,$2,$3,$4) allowed',['grok_second_pass','public.'+table,c.name,operation.toUpperCase()])).rows[0].allowed)allowed.push(c.name);
    assert.deepEqual([...(grants[operation]??[])].sort(),allowed.sort(),table+' '+operation);
   }
   for(const table of ['user_profile','private_grok_webhook','stream_note','notification_outbox'])assert.equal((await pg.query('SELECT has_table_privilege($1,$2,$3) allowed',['grok_second_pass','public.'+table,'SELECT'])).rows[0].allowed,false);
  });
  await t.test('scheduled conditional classification is independent of batch ownership and retains allowed fields',async()=>{
   await own([1]);await noBatch();const commands=[classification(2,'game',{expected:{stream_type:'other'},values:{stream_type:'game',game_canonical:'日本語',raw_json:'{"large":9007199254740993,"manual_override":{"by":"grok-second-pass"}}'}})];
   assert.equal((await scheduled().mutate(commands)).changed,await scheduledSource(commands));await compare('stream_classification',['stream_id','stream_type','game_canonical','confidence','model']);
   assert.equal((await d1.prepare('SELECT count(*) n FROM app_scheduled_write').first()).n,0);await assert.rejects(run([classification(2)]));
  });
  await t.test('scheduled collaborators retain forced provenance and identity editorial permissions',async()=>{
   await own();const commands=[{table:'external_streamer',operation:'update',key:{id:id(910)},expected:{review_status:'pending'},values:{review_status:'approved',display_name:'Known Guest'}},{table:'stream_collaborator',operation:'insert',values:{stream_id:id(2),raw_name:'Guest',external_streamer_id:id(910),confidence:1,review_status:'approved',source:'llm'}}];
   assert.equal((await scheduled().mutate(commands)).changed,2);await scheduledSource(commands);await compare('external_streamer',['id','review_status','display_name']);await compare('stream_collaborator',['stream_id','raw_name','source','review_status','external_streamer_id']);
  });
  await t.test('scheduled history/null provenance is allowed while the batch guard remains restrictive',async()=>{
   for(const provenance of [null,id(2)]){await own();await broadcast({detected_via_stream_id:provenance});const commands=[{table:'external_stream',operation:'update',key:{id:id(980)},expected:{status:'ended'},values:{title:'Verified repair',detected_via_stream_id:null}}];
    await assert.rejects(run(commands));await assert.rejects(sourceWrite(commands));assert.equal((await scheduled().mutate(commands)).changed,1);await scheduledSource(commands);await compare('external_stream',['id','title','detected_via_stream_id']);}
  });
  await t.test('scheduled direct event/member transaction keeps deferred integrity and the one allowed deletion',async()=>{
   await own();await noBatch();const bad=[classification(),eventRow()];await assert.rejects(scheduled().mutate(bad));await assert.rejects(scheduledSource(bad));await compare('stream_classification',['stream_id','stream_type']);
   const valid=[eventRow(),member(2)];await scheduled().mutate(valid);await scheduledSource(valid);await compare('stream_event',['id','title']);await compare('stream_event_stream',['stream_id','event_id']);
   const move=[{table:'stream_event_stream',operation:'update',key:{stream_id:id(2)},values:{stream_id:id(3)}}];await scheduled().mutate(move);await scheduledSource(move);
   const detach=[{table:'stream_event_stream',operation:'delete',key:{stream_id:id(3)}}];await scheduled().mutate(detach);await scheduledSource(detach);await compare('stream_event_stream',['stream_id','event_id']);
  });
  await t.test('scheduled writes reject privilege escalation,role injection,invalid bounds and cancellation before I/O',async()=>{
   await own();const denied=[[{table:'stream',operation:'update',key:{id:id(1)},values:{is_hidden:1}}],[classification(1,'game',{values:{model:'forged'}})],[{table:'stream_event',operation:'update',key:{id:id(850)},values:{title:'forged'}}],[{...eventRow(),values:{...eventRow().values,description:'{}'}}],[{table:'stream_collaborator',operation:'delete',key:{id:id(1)}}],[{table:'user_profile',operation:'insert',values:{id:id(1)}}],[{...classification(),role:'postgres'}],[],Array.from({length:49},()=>classification()),[classification(1,'x',{values:{raw_json:'x'.repeat(1048577)}})]];
   for(const commands of denied){const count=calls;await assert.rejects(scheduled().mutate(commands));assert.equal(calls,count);}
   const count=calls;await assert.rejects(scheduled().mutate([classification()],AbortSignal.abort()));assert.equal(calls,count);
   for(const commands of denied.slice(0,6))await assert.rejects(scheduledSource(commands));
  });
  await t.test('scheduled stale conditional batches roll back and concurrent corrections have one winner',async()=>{
   await own();const stale=[classification(1),classification(2,'talk',{expected:{stream_type:'stale'}})];await assert.rejects(scheduled().mutate(stale));await assert.rejects(scheduledSource(stale));await compare('stream_classification',['stream_id','stream_type']);
   calls=0;const pair=await Promise.allSettled(['game','talk'].map(value=>scheduled().mutate([classification(2,value,{expected:{stream_type:'other'}})])));assert.equal(pair.filter(p=>p.status==='fulfilled').length,1);assert.equal(calls,2);
  });
  await t.test('scheduled final time fences roll back all writes including backward clock changes',async()=>{
   for(const delay of [-1,5000,6000]){await own();await d1.prepare('CREATE TRIGGER fixture_scheduled_delay AFTER UPDATE OF stream_type ON public__stream_classification BEGIN UPDATE fixture_clock SET ms=ms+('+delay+');END').run();try{await assert.rejects(scheduled().mutate([classification(2)]));assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(2)).first()).stream_type,'other');assert.equal((await d1.prepare('SELECT count(*) n FROM app_scheduled_write').first()).n,0);}finally{await d1.prepare('DROP TRIGGER fixture_scheduled_delay').run();}}
  });
  await t.test('scheduled immutable inputs and lost or invalid receipts never replay a committed correction',async()=>{
   await own();const commands=[classification(2)];before=()=>{commands[0].values.stream_type='talk';};await scheduled().mutate(commands);before=null;assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(2)).first()).stream_type,'game');
   for(const fault of ['lost','malformed']){await own();if(fault==='lost')after=()=>{throw Error('lost scheduled receipt');};else mutate=()=>[];await assert.rejects(scheduled().mutate([classification(2)]));before=after=mutate=null;assert.equal(calls,1);assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(2)).first()).stream_type,'game');assert.equal((await d1.prepare('SELECT count(*) n FROM app_scheduled_write').first()).n,0);}
  });
  await t.test('scheduled original event helper accepts64members without batch scope or Grok MCP reduction',async()=>{
   await own();await noBatch();for(let n=20;n<84;n++)await stream(n,{status:'live'});const members=Array.from({length:64},(_,n)=>emptyMember(20+n));calls=bytes=reads=writes=0;
   const actual=await scheduled().createEvent(eventInput(),members),expected=await scheduledEventSource(eventInput(),members);assert.deepEqual(actual,expected);assert.equal(actual.changed,64);assert.equal(calls,1);assert.ok(bytes<4096);assert.ok(reads<20000&&writes<1000,JSON.stringify({reads,writes}));t.diagnostic(JSON.stringify({case:'scheduled64member-event',calls,bytes,reads,writes}));await compare('stream_event',['id','title']);await compare('stream_event_stream',['stream_id','event_id','added_reason']);assert.equal((await d1.prepare('SELECT count(*) n FROM app_scheduled_event').first()).n,0);
  });
  await t.test('scheduled event helper retains source stale/out-of-scope/conflict and exact timestamps',async()=>{
   for(const state of ['stale','out_of_scope','conflict','applied']){await own();if(state==='out_of_scope')await updateBoth('stream',2,{status:'ended'});if(state==='conflict')await event(850,[1]);const members=[state==='stale'?{...emptyMember(2),expected_event_id:id(999)}:emptyMember(2)];const eventData={...eventInput(),starts_at:'2026-09-29T00:29:59.9999995+09:00',ends_at:'2026-09-29T00:30:01.0000025+0900'};const actual=await scheduled().createEvent(eventData,members);assert.deepEqual(actual,await scheduledEventSource(eventData,members));assert.equal(actual.status,state);await compare('stream_event',['id','starts_at','ends_at']);}
  });
  await t.test('scheduled event guards reject malformed65member/oversized input before I/O',async()=>{
   await own();for(const [event,members]of [[eventInput(),Array.from({length:65},(_,n)=>emptyMember(n+1))],[{...eventInput(),title:'x'.repeat(65536)},[emptyMember(2)]],[{...eventInput(),role:'postgres'},[emptyMember(2)]],[eventInput(),[emptyMember(2),emptyMember(2)]]]){const count=calls;await assert.rejects(scheduled().createEvent(event,members));assert.equal(calls,count);await assert.rejects(scheduledEventSource(event,members));}
  });
  await t.test('scheduled event rollback/deadline/uncertain receipts preserve atomic state without retries',async()=>{
   for(const delay of [-1,5000]){await own();await d1.prepare('CREATE TRIGGER fixture_scheduled_event_delay AFTER INSERT ON public__stream_event BEGIN UPDATE fixture_clock SET ms=ms+('+delay+');END').run();try{await assert.rejects(scheduled().createEvent(eventInput(),[emptyMember(2)]));assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,0);assert.equal((await d1.prepare('SELECT count(*) n FROM app_scheduled_event').first()).n,0);}finally{await d1.prepare('DROP TRIGGER fixture_scheduled_event_delay').run();}}
   await own();after=()=>{throw Error('lost scheduled event receipt');};await assert.rejects(scheduled().createEvent(eventInput(),[emptyMember(2)]));after=null;assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,1);assert.equal((await scheduled().createEvent(eventInput(),[emptyMember(2)])).status,'stale');
  });
  await t.test('scheduled maximum48conditional writes use one finite atomic batch',async()=>{
   await own();await noBatch();for(let n=20;n<68;n++){await stream(n,{status:'live'});await put('public.stream_classification',{stream_id:id(n),stream_type:'other',confidence:0.5,model:'fixture',raw_json:{}});}const commands=Array.from({length:48},(_,n)=>classification(20+n,'game',{expected:{stream_type:'other'}}));calls=bytes=reads=writes=0;assert.equal((await scheduled().mutate(commands)).changed,48);await scheduledSource(commands);assert.equal(calls,1);assert.ok(bytes<65536);assert.ok(reads<5000&&writes<1000,JSON.stringify({reads,writes}));t.diagnostic(JSON.stringify({case:'scheduled48mutations',calls,bytes,reads,writes}));await compare('stream_classification',['stream_id','stream_type']);
  });

 }finally{if(originalFlag===undefined)delete process.env.CURSOR_REVIEW_BATCH_ENABLED;else process.env.CURSOR_REVIEW_BATCH_ENABLED=originalFlag;await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
