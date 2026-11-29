import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),cat=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url)),wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json')),{PGlite}=dr('@electric-sql/pglite'),{pg_trgm}=dr('@electric-sql/pglite/contrib/pg_trgm');
const NOW='2026-09-28T14:30:00.000Z',stamp=v=>new Date(v).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const tables=['channel','channel_platform_link','external_streamer','stream','stream_classification','stream_collaborator','stream_event','stream_event_stream'];
const baseClassification={streamType:'gameplay',game:{canonicalName:'Rust',confidence:0.9},eventName:null,collaborators:[],overallConfidence:0.85,reasoning:'fixture'};

test('actual classifier writer commits native classification, collaboration and grouping atomically',async t=>{
 const f={now:Date.parse(NOW),beforeBatch:null,loss:false,malformed:false,calls:0,bytes:0,reads:0,writes:0,catalogs:0};globalThis.__classifierWrite=f;
 const dir=mkdtempSync(tmpdir()+'/d1-classifier-write-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {writeStreamClassification} from './apps/worker/src/lib/classify/write.ts';export {createD1ClassificationWriter} from './apps/worker/src/lib/classify/d1-write.ts';export {POSTGRES_TEXT_PROFILE,postgresIlikeGlob} from './packages/db/src/d1/postgres-trigram.ts';export {drizzle} from 'drizzle-orm/pglite';export {buildEventSlug} from './packages/db/src/index.ts';export {encodeJsonb} from './packages/db/src/d1/values.ts';`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__classifierWrite.now]));}static now(){return globalThis.__classifierWrite.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`},plugins:[{name:'no-live-classifier',setup(b){b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>a.importer.includes('/apps/worker/')?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?`export function db(){throw Error('PostgreSQL factory forbidden');}`:`export const log={debug(){},warn(){},info(){},error(){}};export async function sleep(){throw Error('Unexpected provider retry');}`}));}}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs').href);
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'classifier-write',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'classifier-write-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');
  await d1.prepare('CREATE TABLE fixture_clock(stamp TEXT)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(stamp(f.now)).run();
  for(const s of buildSchema(cat,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,s.sql.startsWith('CREATE TABLE')?"'"+stamp(f.now)+"'":"(SELECT stamp FROM fixture_clock)")).run();
  pg=new PGlite({extensions:{pg_trgm}});await pg.exec('CREATE EXTENSION pg_trgm');const rawQuery=pg.query.bind(pg);pg.query=(sql,params,...rest)=>rawQuery(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stamp(f.now)+"'"),params,...rest);
  for(const e of cat.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  const accountGuard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8');const guardStart=accountGuard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(accountGuard.slice(guardStart,accountGuard.indexOf('$function$;',guardStart)+'$function$;'.length));
  assert.equal((await pg.query("SELECT md5(pg_get_functiondef('public.is_blocked_kamito_account_url(text)'::regprocedure)) AS hash")).rows[0].hash,cat.functions.find(fn=>fn.name==='is_blocked_kamito_account_url').definitionMd5);
  for(const table of cat.tables.filter(t=>t.schema==='public'&&tables.includes(t.name))){const defs=table.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+stamp(f.now)+"'"):''}`);for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);await pg.exec(`CREATE TABLE ${q(table.name)} (${defs.join(',')})`);for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);}
  const wrapPg=db=>new Proxy(db,{get(target,key){if(key==='execute')return async(...args)=>(await target.execute(...args)).rows;if(key==='transaction')return async fn=>target.transaction(tx=>fn(wrapPg(tx)));const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;}});const pgdb=wrapPg(r.drizzle(pg));
  const record=result=>{f.bytes+=Buffer.byteLength(JSON.stringify(result));for(const row of Array.isArray(result)?result:[result]){f.reads+=row.meta?.rows_read??0;f.writes+=row.meta?.rows_written??0;for(const v of row.results??[]){if(typeof v.payload==='string'){const obj=JSON.parse(v.payload);if(obj?.catalog)f.catalogs++;}}}};
  const binding={prepare:sql=>{const wrap=s=>({bind:(...args)=>{assert.ok(args.length<=100);return wrap(s.bind(...args));},all:async()=>{f.calls++;const v=await s.all();record(v);if(f.afterRead){const fn=f.afterRead;f.afterRead=null;await fn();}return v;},run:async()=>{f.calls++;const v=await s.run();record(v);return v;},__raw:s});return wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'")));},batch:async statements=>{f.calls++;if(f.beforeBatch){const fn=f.beforeBatch;f.beforeBatch=null;await fn();}const v=await d1.batch(statements.map(s=>s.__raw));record(v);if(f.loss)throw Error('lost classification acknowledgement');return f.malformed?v.map((x,i)=>i===v.length-1?{...x,results:[]}:x):v;}};
  let writer;
  const insert=async(table,values)=>{const keys=Object.keys(values),vs=Object.values(values),source=cat.tables.find(t=>t.schema==='public'&&t.name===table);await pg.query(`INSERT INTO ${q(table)}(${keys.map(q)})VALUES(${keys.map((_,i)=>'$'+(i+1))})`,vs);await d1.prepare(`INSERT INTO public__${table}(${keys.map(q)})VALUES(${keys.map(()=>'?')})`).bind(...vs.map((v,i)=>{const type=source.columns.find(c=>c.name===keys[i]).type;return type==='real'&&v!==null?Math.fround(v):typeof v==='boolean'?Number(v):v!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(v):v;})).run();};
  const channel=async(n,extra={})=>insert('channel',{id:id(n),slug:'talent-'+n,display_name:'Talent '+n,primary_platform:'youtube',...extra});
  const stream=async(n,host=1,extra={})=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title:'ordinary stream',status:'live',created_at:stamp(f.now-1000),actual_start_at:stamp(f.now-3600000),...extra});
  const bulkStreams=async items=>{const payload=JSON.stringify(items);await pg.query("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,created_at) SELECT id::uuid,host::uuid,'youtube',video,title,'live',created::timestamptz FROM jsonb_to_recordset($1::jsonb) AS x(id text,host text,video text,title text,created text)",[payload]);await d1.prepare("INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,created_at) SELECT json_extract(value,'$.id'),json_extract(value,'$.host'),'youtube',json_extract(value,'$.video'),json_extract(value,'$.title'),'live',json_extract(value,'$.created') FROM json_each(?)").bind(payload).run();};
  const setTitle=async title=>{await pg.query('UPDATE stream SET title=$1 WHERE id=$2',[title,id(10)]);await d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind(title,id(10)).run();};
  const external=async(n,extra={})=>insert('external_streamer',{id:id(n),raw_name:'External '+n,platform:'youtube',platform_handle:'external'+n,review_status:'approved',...extra});
  const event=async(n,extra={})=>insert('stream_event',{id:id(n),slug:'event-'+n,title:'Event '+n,detection_method:'hashtag',starts_at:stamp(f.now-3600000),...extra});
  const member=async(s,e)=>insert('stream_event_stream',{stream_id:id(s),event_id:id(e),added_reason:'fixture'});
  const collab=async(s,raw,extra={})=>insert('stream_collaborator',{id:id(10000+s+Number(raw.replace(/\D/g,'')||0)),stream_id:id(s),raw_name:raw,source:'llm',review_status:'approved',confidence:1,...extra});
  const setup=async()=>{f.now=Date.parse(NOW);f.loss=false;f.malformed=false;f.beforeBatch=null;f.afterRead=null;await d1.prepare('UPDATE fixture_clock SET stamp=?').bind(stamp(f.now)).run();await pg.exec('TRUNCATE '+tables.join(','));for(const table of [...tables].reverse())await d1.prepare('DELETE FROM public__'+table).run();await d1.prepare('DELETE FROM app_classify_operation').run();await channel(1,{display_name:'Host'});await stream(10);writer=r.createD1ClassificationWriter(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});f.calls=f.bytes=f.reads=f.writes=f.catalogs=0;};
  const args=async(over={},n=10)=>{const s=(await pg.query('SELECT * FROM stream WHERE id=$1',[id(n)])).rows[0];const h=(await pg.query('SELECT display_name,slug FROM channel WHERE id=$1',[s.channel_id])).rows[0];return {candidate:{id:s.id,channelId:s.channel_id,title:s.title,description:s.description,gameNameRaw:s.game_name_raw,scheduledStartAt:s.scheduled_start_at&&new Date(s.scheduled_start_at),actualStartAt:s.actual_start_at&&new Date(s.actual_start_at),actualEndAt:s.actual_end_at&&new Date(s.actual_end_at),status:s.status,createdAt:new Date(s.created_at),thumbnailUrl:null,hostName:h.display_name,hostSlug:h.slug,tier:0},classification:{...baseClassification,...over},usedModel:'actual-fallback',hostHandles:new Set()};};
  const outcome=async(native)=>{
   const query=async(sql)=>native?(await d1.prepare(sql.replaceAll(/\b(stream_classification|stream_collaborator|stream_event_stream|stream_event)\b/g,'public__$1').replaceAll('::float8','')).all()).results:(await pg.query(sql)).rows;
   const cs=await query('SELECT stream_id,stream_type,game_canonical,resolved_topic_slug,confidence::float8 AS confidence,model,raw_json FROM stream_classification ORDER BY stream_id');for(const c of cs)if(typeof c.raw_json==='string')c.raw_json=JSON.parse(c.raw_json);
   const ls=await query('SELECT stream_id,raw_name,matched_channel_id,external_streamer_id,match_score::float8 AS match_score,confidence::float8 AS confidence,review_status,source FROM stream_collaborator ORDER BY stream_id,raw_name');
   const es=await query('SELECT slug,title,event_tag,detection_method,starts_at,ends_at FROM stream_event ORDER BY slug');for(const e of es)for(const k of ['starts_at','ends_at'])if(e[k]!==null)e[k]=stamp(e[k]);
   const ms=await query('SELECT s.stream_id,e.slug,s.added_reason FROM stream_event_stream s JOIN stream_event e ON e.id=s.event_id ORDER BY s.stream_id');return {classifications:cs,links:ls,events:es,members:ms};
  };
  const same=async(over={},n=10)=>{const input=await args(over,n),expected=await r.writeStreamClassification(pgdb,input),actual=await r.writeStreamClassification(writer,input);assert.deepEqual(actual,expected);assert.deepEqual(await outcome(true),await outcome(false));return actual;};
  await t.test('Unicode ILIKE prefilters match PostgreSQL before peer LIMIT',async()=>{
   for(const value of ['ABC_def','ÄÉİΣΟΣẞ','猫𠮷野','a[b]*?','slash\\name','二人 #RAGECup'])for(const pattern of ['%abc_def%','%äéiσοσß%','%_野%','%a[b]*?%','%slash\\\\name%','%r%a%g%e%','%İ%','%Σ%']){const expected=(await pg.query('SELECT $1 ILIKE $2 AS yes',[value,pattern])).rows[0].yes;const actual=(await d1.prepare('SELECT ? GLOB ? AS yes').bind(value,r.postgresIlikeGlob(pattern)).all()).results[0].yes;assert.equal(Boolean(actual),expected,JSON.stringify({value,pattern}));}
  });
  await t.test('actual writer preserves model, float4, entity dedupe, JP support and external precedent',async()=>{
   await setup();await channel(2,{display_name:'胡桃のあ',aliases:['Noah','のあ']});await external(30,{display_name:'かみと',aliases:['Kamito']});await stream(11);await collab(11,'Kamito',{external_streamer_id:id(30)});
   const c=[{rawName:'Noah',suggestedChannelId:id(2),confidence:0.9},{rawName:'のあ',suggestedChannelId:id(2),confidence:0.99},{rawName:'Kamito',suggestedChannelId:null,confidence:0.9},{rawName:'ふるぱ',suggestedChannelId:null,confidence:1},{rawName:'Unmatched Person',suggestedChannelId:null,confidence:0.9}];
   const result=await same({collaborators:c});assert.equal(result.collaboratorsLinked,1);assert.equal(result.externalCollaboratorsLinked,1);assert.equal(result.collaboratorsPending,1);assert.deepEqual(result.externalIds,[id(30)]);
  });
  await t.test('JP off-text names and new external pairings remain pending; existing rejected names stay rejected',async()=>{
   await setup();await channel(2,{display_name:'胡桃のあ',aliases:['のあ']});await external(30,{display_name:'Kamito'});await collab(10,'Kamito',{external_streamer_id:id(30),review_status:'rejected'});
   await same({collaborators:[{rawName:'のあ',suggestedChannelId:id(2),confidence:1},{rawName:'Kamito',suggestedChannelId:null,confidence:1}]});const rows=(await outcome(true)).links;assert.equal(rows.find(x=>x.raw_name==='のあ').review_status,'pending');assert.equal(rows.find(x=>x.raw_name==='Kamito').review_status,'rejected');
  });
  await t.test('hashtag grouping creates one parent with peers and recomputes ended timing fallbacks',async()=>{
   await setup();await channel(2);await stream(20,2,{title:'Second #SpecialCup',status:'ended',actual_start_at:null,actual_end_at:null,scheduled_start_at:stamp(f.now-7200000)});
   for(const db of ['pg','d1']){const sql="UPDATE "+(db==='d1'?'public__':'')+"stream SET title='First #SpecialCup',status='ended',actual_end_at='2026-09-28T13:00:00.000000Z' WHERE id='"+id(10)+"'";if(db==='pg')await pg.exec(sql);else await d1.prepare(sql).run();}
   const result=await same();assert.equal(result.eventsCreated,1);assert.equal((await outcome(true)).members.length,2);
  });
  await t.test('bracket game stripping and per-peer own game produce a three-channel co-participation event',async()=>{
   await setup();await channel(2);await channel(3);await stream(20,2,{title:'【V.C.R RUST】fun'});await stream(30,3,{title:'【VCR Rust】fun'});for(const s of [20,30])await insert('stream_classification',{stream_id:id(s),stream_type:'gameplay',game_canonical:'Rust',confidence:0.9,model:'fixture',raw_json:{}});
   await pg.query('UPDATE stream SET title=$1 WHERE id=$2',['【VCR RUST】hello',id(10)]);await d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind('【VCR RUST】hello',id(10)).run();assert.equal((await same()).eventsCreated,1);assert.equal((await outcome(true)).events[0].event_tag,'bkt:vcr');
  });
  await t.test('eventName is attach-only, verbatim and never watchalong; dominance is reapplied',async()=>{
   for(const [kind,title,eventName,expected] of [['gameplay','VCR RUST today','VCR RUST',1],['watchalong','VCR RUST today','VCR RUST',0],['gameplay','ordinary','VCR RUST',0]]){
    await setup();await channel(2);await channel(3);await stream(20,2);await stream(30,3);await event(90,{event_tag:'bkt:vcr',detection_method:'bracket'});await member(20,90);await member(30,90);await pg.query('UPDATE stream SET title=$1 WHERE id=$2',[title,id(10)]);await d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind(title,id(10)).run();assert.equal((await same({streamType:kind,eventName})).eventsJoined,expected);
   }
  });
  await t.test('overlap considers effective inserted approved links and the six-channel ceiling',async()=>{
   for(const count of [2,7]){await setup();for(let n=2;n<=count+1;n++){await channel(n);await stream(n*10,n);}await event(90);for(let n=2;n<=count+1;n++)await member(n*10,90);
    const result=await same({collaborators:[{rawName:'Talent 2',suggestedChannelId:id(2),confidence:1},{rawName:'Talent 3',suggestedChannelId:id(3),confidence:1}]});assert.equal(result.eventsJoined,count===2?1:0);
   }
  });
  // Oct 13: an open event whose shared members broadcast in July (it never closed) took Oct 14 streams.
  await t.test('existing-event overlap counts only members that co-broadcast with this stream',async()=>{
   const day=86400000,cases=[
    ['members ended months ago',()=>({status:'ended',actual_start_at:stamp(f.now-90*day),actual_end_at:stamp(f.now-90*day+7200000)}),0],
    ['members scheduled the next day',()=>({status:'scheduled',actual_start_at:null,scheduled_start_at:stamp(f.now+20*3600000)}),0],
    ['members ended before this stream started',()=>({status:'ended',actual_start_at:stamp(f.now-5*3600000),actual_end_at:stamp(f.now-2*3600000)}),0],
    ['members live alongside',()=>({}),1],
   ];
   for(const [label,extra,joined] of cases){await setup();for(const n of [2,3]){await channel(n);await stream(n*10,n,extra());}await event(90);await member(20,90);await member(30,90);
    const result=await same({collaborators:[{rawName:'Talent 2',suggestedChannelId:id(2),confidence:1},{rawName:'Talent 3',suggestedChannelId:id(3),confidence:1}]});assert.equal(result.eventsJoined,joined,label);
   }
  });
  await t.test('concurrent approval, title, membership or peer insertion defers the whole prepared write',async()=>{
   for(const race of ['approval','title','peer','membership']){
    await setup();await channel(2);await stream(20,2);await external(30,{display_name:'Kamito'});await event(90);const command=await writer.prepare(await args({collaborators:[{rawName:'Kamito',suggestedChannelId:null,confidence:1}]}));
    if(race==='approval')await d1.prepare("UPDATE public__external_streamer SET review_status='rejected' WHERE id=?").bind(id(30)).run();
    if(race==='title')await d1.prepare("UPDATE public__stream SET title='edited' WHERE id=?").bind(id(10)).run();
    if(race==='peer')await d1.prepare("INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status)VALUES(?,?,'youtube','new-peer','#SpecialCup','live')").bind(id(40),id(2)).run();
    if(race==='membership')await d1.prepare("INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason)VALUES(?,?,'concurrent')").bind(id(20),id(90)).run();
    await assert.rejects(()=>writer.commit(command),/stale|revision|changed/i);assert.equal((await outcome(true)).classifications.length,0);assert.equal((await outcome(true)).links.length,0);
   }
  });
  await t.test('late event failure rolls back classification, links, parent, timing, revisions and receipt',async()=>{
   await setup();await channel(2);await stream(20,2,{title:'#SpecialCup'});await pg.query("UPDATE stream SET title='#SpecialCup' WHERE id=$1",[id(10)]);await d1.prepare("UPDATE public__stream SET title='#SpecialCup' WHERE id=?").bind(id(10)).run();
   await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__stream_event_stream BEGIN SELECT RAISE(ABORT,'fixture event failure');END").run();const before=(await d1.prepare('SELECT * FROM app_classify_revision').all()).results;const input=await args();try{await assert.rejects(()=>r.writeStreamClassification(writer,input),/fixture event failure/);}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}assert.deepEqual((await d1.prepare('SELECT * FROM app_classify_revision').all()).results,before);assert.equal((await outcome(true)).classifications.length,0);assert.equal((await outcome(true)).links.length,0);assert.equal((await outcome(true)).events.length,0);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_classify_operation').all()).results[0].n,0);
  });
  await t.test('lost or malformed acknowledgement retains an idempotent exact-command receipt',async()=>{
   for(const mode of ['loss','malformed']){await setup();const command=await writer.prepare(await args());f[mode]=true;await assert.rejects(()=>writer.commit(command));f[mode]=false;const actual=await writer.commit(command);assert.equal((await outcome(true)).classifications.length,1);assert.equal(actual.eventsCreated,0);await assert.rejects(()=>writer.commit({...command,payload:command.payload+' '}),/hash|payload|command/i);}
  });
  await t.test('stable catalogs are reused; no-op/viewer changes do not invalidate classification revisions',async()=>{
   await setup();await channel(2);const a=await args();await r.writeStreamClassification(writer,a);assert.equal(f.catalogs,1);const before=(await d1.prepare('SELECT * FROM app_classify_revision').all()).results;
   await d1.prepare('UPDATE public__channel SET display_name=display_name WHERE id=?').bind(id(2)).run();await d1.prepare('UPDATE public__stream SET concurrent_viewers=99,updated_at=? WHERE id=?').bind(stamp(f.now),id(10)).run();assert.deepEqual((await d1.prepare('SELECT * FROM app_classify_revision').all()).results,before);
   await r.writeStreamClassification(writer,a);assert.equal(f.catalogs,1);await d1.prepare("UPDATE public__channel SET aliases='[\"new alias\"]' WHERE id=?").bind(id(2)).run();await r.writeStreamClassification(writer,a);assert.equal(f.catalogs,2);
   t.diagnostic(JSON.stringify({case:'three-writes-with-one-catalog-change',calls:f.calls,bytes:f.bytes,readRows:f.reads,writtenRows:f.writes,catalogTransfers:f.catalogs}));
  });
  await t.test('confidence boundaries and host-handle filtering agree with the real PostgreSQL writer',async()=>{
   await setup();await channel(2,{display_name:'abc',slug:'irrelevant'});await channel(3,{display_name:'Strong Match'});await channel(4,{display_name:'Weak Model'});
   await insert('channel_platform_link',{id:id(90),channel_id:id(1),platform:'youtube',platform_channel_id:'UCfixture',platform_handle:'@HostHandle'});
   const input=await args({collaborators:[{rawName:'ab',suggestedChannelId:id(2),confidence:1},{rawName:'Strong Match',suggestedChannelId:id(3),confidence:0.8},{rawName:'Weak Model',suggestedChannelId:id(4),confidence:0.7999},{rawName:'@HostHandle',suggestedChannelId:null,confidence:1}]});input.hostHandles=new Set(['hosthandle']);
   assert.deepEqual(await r.writeStreamClassification(writer,input),await r.writeStreamClassification(pgdb,input));assert.deepEqual(await outcome(true),await outcome(false));const rows=(await outcome(true)).links;assert.equal(rows.length,3);assert.equal(rows.find(x=>x.raw_name==='ab').review_status,'pending');assert.equal(rows.find(x=>x.raw_name==='Strong Match').review_status,'approved');assert.equal(rows.find(x=>x.raw_name==='Weak Model').review_status,'pending');
  });
  await t.test('rejected conflicts cannot become overlap evidence; an existing manual classification is preserved',async()=>{
   await setup();await channel(2);await channel(3);await stream(20,2);await stream(30,3);await event(90);await member(20,90);await member(30,90);await collab(10,'Talent 2',{matched_channel_id:id(2),review_status:'rejected'});await insert('stream_classification',{stream_id:id(10),stream_type:'chat',confidence:1,model:'manual',raw_json:{manual:true}});
   const result=await same({collaborators:[{rawName:'Talent 2',suggestedChannelId:id(2),confidence:1},{rawName:'Talent 3',suggestedChannelId:id(3),confidence:1}]});assert.equal(result.eventsJoined,0);assert.equal((await outcome(true)).classifications[0].model,'manual');
  });
  await t.test('all three existing-event lanes reject host dominance and self-brand tags',async()=>{
   for(const [title,tag,eventName]of [['#SpecialCup','SpecialCup',null],['【VCR RUST】','bkt:vcr',null],['VCR RUST today','bkt:vcr','VCR RUST']]){
    await setup();await channel(2);await stream(11);await stream(12);await stream(20,2);await event(90,{event_tag:tag});for(const n of [11,12,20])await member(n,90);await setTitle(title);assert.equal((await same({eventName})).eventsJoined,0);
   }
   await setup();await channel(2);await stream(20,2,{title:'#Host'});await setTitle('#Host');assert.equal((await same()).eventsCreated,0);
  });
  await t.test('strict peer age, bracket visibility and three-host minimum retain source behavior',async()=>{
   await setup();await channel(2);await stream(20,2,{title:'#SpecialCup',created_at:stamp(f.now-86400000)});await setTitle('#SpecialCup');assert.equal((await same()).eventsCreated,0);
   await setup();await channel(2);await channel(3);await stream(20,2,{title:'【VCR RUST】'});await stream(30,3,{title:'【VCR RUST】',is_hidden:true});for(const n of [20,30])await insert('stream_classification',{stream_id:id(n),stream_type:'gameplay',game_canonical:'Rust',confidence:1,model:'fixture',raw_json:{}});await setTitle('【VCR RUST】');assert.equal((await same()).eventsCreated,0);
  });
  await t.test('peer filtering occurs before the thousand-row limit and matches the full bounded batch',async()=>{
   await setup();await channel(2);await channel(3);await setTitle('#SpecialCup');await stream(20,2,{title:'#SpecialCup',created_at:stamp(f.now-100000)});
   await bulkStreams(Array.from({length:1001},(_,i)=>({id:id(1000+i),host:id(2),video:'noise'+i,title:'unrelated',created:stamp(f.now-i)})));assert.equal((await same()).eventsCreated,1);assert.equal((await outcome(true)).members.length,2);
   await setup();await channel(2);await channel(3);await setTitle('#SpecialCup');
   await bulkStreams(Array.from({length:1002},(_,i)=>({id:id(1000+i),host:id(2+i%2),video:'peer'+i,title:'#SpecialCup',created:stamp(f.now-i-1)})));f.calls=f.bytes=f.reads=f.writes=0;assert.equal((await same()).eventsCreated,1);assert.equal((await outcome(true)).members.length,1001);assert.ok(!(await outcome(true)).members.some(x=>x.stream_id===id(2001)));t.diagnostic(JSON.stringify({case:'thousand-peer-classification',calls:f.calls,bytes:f.bytes,readRows:f.reads,writtenRows:f.writes}));
  });
  await t.test('slug collisions use the next suffix and existing memberships are never moved',async()=>{
   await setup();await channel(2);await stream(20,2,{title:'#SpecialCup'});await setTitle('#SpecialCup');const base=r.buildEventSlug('SpecialCup',new Date(f.now-3600000));await event(90,{slug:base});await event(91,{slug:base+'-2'});await member(20,90);await same();const state=await outcome(true);assert.ok(state.events.some(e=>e.slug===base+'-3'));assert.equal(state.members.find(x=>x.stream_id===id(20)).slug,base);
  });
  await t.test('generation changes and simultaneous preparations cannot bypass the final fence',async()=>{
   await setup();const input=await args(),a=await writer.prepare(input),b=await writer.prepare(input);await writer.commit(a);await assert.rejects(()=>writer.commit(b),/stale|revision/i);assert.equal((await outcome(true)).classifications.length,1);
   const c=await writer.prepare(input);await d1.prepare('UPDATE app_classify_revision SET generation=?').bind(id(999)).run();await assert.rejects(()=>writer.commit(c),/stale|revision/i);
  });
  await t.test('oversized catalogs are withheld in SQL before crossing the read budget',async()=>{
   await setup();await assert.rejects(d1.prepare('INSERT INTO public__channel(id,slug,display_name,primary_platform,aliases)VALUES(?,?,?,?,?)').bind(id(2),'talent-2','Talent 2','youtube',JSON.stringify(Array(128).fill('x'.repeat(8192)))).run(),/search source text\/profile bound/);
   await channel(2,{x_handle:'x'.repeat(1100000)});f.bytes=0;const input=await args();await assert.rejects(()=>writer.prepare(input),/bound/i);assert.ok(f.bytes<4096,'the oversized catalog crossed the response boundary: '+f.bytes);assert.equal((await outcome(true)).classifications.length,0);
  });
  await t.test('receipt capacity, bounded expiration cleanup and expired replay remain enforced',async()=>{
   await setup();const input=await args();await r.writeStreamClassification(writer,input);const command=await writer.prepare(input);await writer.commit(command);const ids=Array.from({length:4094},(_,i)=>command.id.slice(0,24)+String(i).padStart(12,'0'));assert.ok(!ids.includes(command.id));
   await d1.prepare('INSERT INTO app_classify_operation(id,request_hash,input,expires_at,created_at) SELECT value,?,?,?,? FROM json_each(?)').bind(command.requestHash,command.payload,stamp(f.now+600000),stamp(f.now),JSON.stringify(ids)).run();assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_classify_operation').all()).results[0].n,4096);
   const full=await writer.prepare(input);await assert.rejects(()=>writer.commit(full),/capacity/i);f.now+=600001;await d1.prepare('UPDATE fixture_clock SET stamp=?').bind(stamp(f.now)).run();await r.writeStreamClassification(writer,input);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_classify_operation').all()).results[0].n,3841);await assert.rejects(()=>writer.commit(command),/expired/i);
  });
  await t.test('unapproved identity work cannot churn the approved-name catalog cache',async()=>{
   await setup();const input=await args();await r.writeStreamClassification(writer,input);const before=(await d1.prepare('SELECT catalog_revision FROM app_classify_revision').all()).results;
   await external(30,{review_status:'pending'});await d1.prepare("UPDATE public__external_streamer SET display_name='still pending',review_status='rejected' WHERE id=?").bind(id(30)).run();await d1.prepare('DELETE FROM public__external_streamer WHERE id=?').bind(id(30)).run();assert.deepEqual((await d1.prepare('SELECT catalog_revision FROM app_classify_revision').all()).results,before);await r.writeStreamClassification(writer,input);assert.equal(f.catalogs,1);
  });
  await t.test('caller mutation during preparation cannot change the stream being classified',async()=>{
   await setup();await stream(20);const input=await args();f.afterRead=()=>{input.candidate.id=id(20);input.candidate.title='changed local object';input.usedModel='mutated';};const command=await writer.prepare(input);await writer.commit(command);const rows=(await outcome(true)).classifications;assert.deepEqual(rows.map(x=>x.stream_id),[id(10)]);assert.equal(rows[0].model,'actual-fallback');
  });
  await t.test('malformed claimed outcome is rejected before any database mutation',async()=>{
   await setup();const command=await writer.prepare(await args()),changed=JSON.parse(command.payload);changed.result.eventsCreated=99;const payload=r.encodeJsonb(changed),requestHash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(payload))).toString('hex');f.calls=0;await assert.rejects(()=>writer.commit({...command,payload,requestHash}),/result|outcome|command/i);assert.equal(f.calls,0);assert.equal((await outcome(true)).classifications.length,0);
  });
  await t.test('missing generation, aged command, byte and collaborator bounds fail closed',async()=>{
   await setup();const command=await writer.prepare(await args());f.now+=16000;await d1.prepare('UPDATE fixture_clock SET stamp=?').bind(stamp(f.now)).run();await assert.rejects(()=>writer.commit(command),/expired|old|stale/i);
   await setup();const many=await args({collaborators:Array.from({length:129},()=>({rawName:'name',suggestedChannelId:null,confidence:1}))});await assert.rejects(()=>writer.prepare(many),/bound/i);
   const input=await args();await d1.prepare('DELETE FROM app_classify_revision').run();await assert.rejects(()=>writer.prepare(input),/revision|generation|missing/i);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
