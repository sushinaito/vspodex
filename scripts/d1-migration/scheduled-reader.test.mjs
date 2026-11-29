import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {d1HostedLimitViolations} from './d1-hosted-limits.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const granted=catalog.tables.filter(t=>t.schema==='public'&&(t.acl??[]).some(a=>a.startsWith('grok_second_pass=')&&a.split('=')[1].split('/')[0].includes('r')));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const NOW='2026-09-28T15:30:00.000000Z';
const stamp=s=>s===null?null:s.replace(' ','T').replace(/(?:\+00(?::00)?|Z)$/,'').replace(/(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,(all,time,fraction)=>time+'.'+(fraction??'').padEnd(6,'0'))+'Z';
const bytes=s=>Buffer.byteLength(typeof s==='string'?s:JSON.stringify(s));

test('scheduled source-granted reads and complete sweep scope in real D1',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-scheduled-reader-');let pg,mf;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export * from './packages/db/src/d1/scheduled-reader.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules']});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  pg=new PGlite({parsers:{1184:stamp,1082:s=>s}});await pg.exec('CREATE ROLE grok_second_pass NOLOGIN BYPASSRLS;GRANT USAGE ON SCHEMA public TO grok_second_pass;');
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  for(const table of granted){const columns=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+NOW+"'::timestamptz"):''));for(const c of table.constraints.filter(c=>c.kind==='p'))columns.push(c.definition);await pg.exec('CREATE TABLE public.'+quote(table.name)+'('+columns.join(',')+');GRANT SELECT ON public.'+quote(table.name)+' TO grok_second_pass;');}
  await pg.exec('CREATE TABLE public.user_profile(id uuid);CREATE TABLE public.release_note(id uuid);');
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'scheduled-reader',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'scheduled-reader-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll("'now'","'"+NOW+"'")).run();
  let calls=0,reads=0,writes=0,receiptBytes=0,before=null,after=null,mutate=null;
  const raw=new WeakMap();const wrap=s=>{const v={bind:(...a)=>wrap(s.bind(...a))};raw.set(v,s);return v;};
  const prepared=[];
  const binding={prepare:sql=>{prepared.push(sql);return wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW+"'")));},batch:async statements=>{calls++;await before?.();const out=await d1.batch(statements.map(s=>raw.get(s)));receiptBytes+=bytes(out);for(const x of out){reads+=x.meta.rows_read;writes+=x.meta.rows_written;}await after?.();return mutate?mutate(out):out;}};
  const reader=r.createD1ScheduledReader(binding);
  const resetMetrics=()=>{calls=reads=writes=receiptBytes=0;before=after=mutate=null;};
  const sourceTable=name=>granted.find(t=>t.name===name),type=(table,column)=>sourceTable(table).columns.find(c=>c.name===column).type;
  const primary=table=>sourceTable(table).constraints.find(c=>c.kind==='p').columns;
  const put=async(table,values)=>{const keys=Object.keys(values),native=keys.map(k=>{const v=values[k],ty=type(table,k);return typeof v==='boolean'?Number(v):v!==null&&(ty.endsWith('[]')||ty==='jsonb')&&typeof v!=='string'?JSON.stringify(v):v;});await d1.prepare('INSERT INTO public__'+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map(k=>type(table,k)==='bigint'?'CAST(? AS INTEGER)':'?').join(',')+')').bind(...native).run();await pg.query('INSERT INTO public.'+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));};
  const sourcePage=async q=>pg.transaction(async tx=>{
   await tx.exec('SET LOCAL ROLE grok_second_pass');const params=[],bind=(v,ty)=>{params.push(ty==='boolean'&&v!==null?Boolean(v):v);return '$'+params.length+'::'+ty;},col=k=>'t.'+quote(k)+(type(q.table,k)==='text'?' COLLATE "C"':'');
   const predicates=q.where.map(p=>p.op==='in'?col(p.column)+' IN('+p.values.map(v=>bind(v,type(q.table,p.column))).join(',')+')':col(p.column)+' '+({eq:'IS NOT DISTINCT FROM',lt:'<',lte:'<=',gt:'>',gte:'>='}[p.op])+' '+bind(p.value,type(q.table,p.column)));
   const keys=primary(q.table);if(q.after)predicates.push('('+keys.map(col).join(',')+')>('+keys.map(k=>bind(q.after[k],type(q.table,k))).join(',')+')');
   const project=k=>type(q.table,k)==='bigint'?'t.'+quote(k)+'::text':type(q.table,k)==='boolean'?'t.'+quote(k)+'::int':type(q.table,k)==='jsonb'?'t.'+quote(k)+'::text':type(q.table,k).endsWith('[]')?'to_json(t.'+quote(k)+')::text':'t.'+quote(k);
   const result=(await tx.query('SELECT '+[...q.columns.map(k=>project(k)+' AS '+quote(k)),...keys.map((k,i)=>project(k)+' AS "_key'+i+'"')].join(',')+' FROM public.'+quote(q.table)+' t WHERE '+predicates.join(' AND ')+' ORDER BY '+keys.map(col).join(',')+' LIMIT '+((q.limit??64)+1),params)).rows;
   const page=result.slice(0,q.limit??64),last=page.at(-1);return {rows:page.map(row=>Object.fromEntries(q.columns.map(k=>[k,row[k]]))),column_types:Object.fromEntries(q.columns.map(k=>[k,type(q.table,k)])),next:result.length>(q.limit??64)?Object.fromEntries(keys.map((k,i)=>[k,last['_key'+i]])):null};
  });
  const same=async q=>{const actual=await reader.read(q),expected=await sourcePage(q);for(const page of [actual,expected])for(const row of page.rows)for(const k of q.columns)if(row[k]!==null&&type(q.table,k).endsWith('[]'))row[k]=JSON.stringify(JSON.parse(row[k]));assert.deepEqual(actual,expected);return actual;};
  const query=(table,columns,where,extra={})=>({table,columns,where,...extra});
  const eq=(column,value)=>({column,op:'eq',value});
  await t.test('exact saved SELECT ACL and all30column/key descriptors; new and private tables stay denied',async()=>{
   assert.equal(granted.length,30);assert.deepEqual(Object.keys(r.SCHEDULED_READ_TABLES).sort(),granted.map(t=>t.name).sort());
   for(const table of granted){const descriptor=r.SCHEDULED_READ_TABLES[table.name];assert.deepEqual(descriptor.keys,primary(table.name));assert.deepEqual(descriptor.columns,Object.fromEntries(table.columns.map(c=>[c.name,c.type])));assert.equal((await pg.query('SELECT has_table_privilege($1,$2,$3) allowed',['grok_second_pass','public.'+table.name,'SELECT'])).rows[0].allowed,true);await same(query(table.name,primary(table.name),[eq(primary(table.name)[0],null)]));}
   for(const table of ['user_profile','release_note','cursor_review__config','private_grok_webhook','auth.users']){const count=calls;await assert.rejects(reader.read(query(table,['id'],[eq('id',null)])));assert.equal(calls,count);}
   for(const table of ['user_profile','release_note'])assert.equal((await pg.query('SELECT has_table_privilege($1,$2,$3) allowed',['grok_second_pass','public.'+table,'SELECT'])).rows[0].allowed,false);
  });
  await t.test('whole-sweep scope includes far-future schedules and excludes hidden/ended with no batch lease',async()=>{
   assert.deepEqual(await reader.scope(),{stream_ids:[],observed_at:NOW});await put('channel',{id:id(900),slug:'reader-host',display_name:'Reader host',primary_platform:'youtube'});
   for(const [n,status,is_hidden,scheduled_start_at]of [[1,'live',false,NOW],[2,'scheduled',false,'2099-12-31T00:00:00.000001Z'],[3,'live',true,NOW],[4,'ended',false,NOW]])await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'reader-'+n,title:'Stream '+n,status,is_hidden,scheduled_start_at});
   resetMetrics();const scope=await reader.scope();assert.deepEqual(scope,{stream_ids:[id(1),id(2)],observed_at:NOW});assert.deepEqual(scope.stream_ids,(await pg.query("SELECT id FROM public.stream WHERE is_hidden=false AND status IN('live','scheduled') ORDER BY id")).rows.map(x=>x.id));assert.equal(calls,1);assert.equal(writes,0);t.diagnostic(JSON.stringify({case:'scheduled-scope-2',calls,reads,writes,receiptBytes}));
  });
  await t.test('UUID pages, source predicates and explicit next cursor preserve projected evidence',async()=>{
   const q=query('stream',['id','title','status','scheduled_start_at'],[{column:'status',op:'in',values:['live','scheduled']},eq('is_hidden',0)],{limit:1});const first=await same(q);assert.deepEqual(first.next,{id:id(1)});const last=await same({...q,after:first.next});assert.equal(last.rows[0].id,id(2));assert.equal(last.next,null);assert.equal((await same(query('stream',['id'],[{column:'scheduled_start_at',op:'gt',value:'2026-09-28T15:30:00.0000005Z'}]))).rows.length,1);
  });
  await t.test('composite numeric and timestamp keysets neither skip nor duplicate equal leading keys',async()=>{
   for(const n of [700,701]){await put('channel_playlist',{id:id(n),channel_id:id(900),platform:'youtube',platform_playlist_id:'list-'+n,title:'List'});for(const position of [2,10])await put('channel_playlist_item',{playlist_id:id(n),position,platform_video_id:'position-'+position});}
   const q=query('channel_playlist_item',['position','title'],[{column:'playlist_id',op:'in',values:[id(700),id(701)]}],{limit:1});const found=[];let after=null;do{const page=await same({...q,after});found.push(...page.rows.map(x=>x.position));after=page.next;}while(after);assert.deepEqual(found,[2,10,2,10]);
   for(const [stream_id,sampled_at]of [[id(1),'2026-09-28T15:30:00.000001Z'],[id(1),'2026-09-28T15:30:00.000002Z'],[id(2),'2026-09-28T15:30:00.000001Z']])await put('stream_viewer_snapshot',{stream_id,sampled_at,viewers:10});
   const q2=query('stream_viewer_snapshot',['stream_id','sampled_at','viewers'],[{column:'stream_id',op:'in',values:[id(1),id(2)]}],{limit:1});const first=await same(q2);assert.deepEqual(first.next,{stream_id:id(1),sampled_at:'2026-09-28T15:30:00.000001Z'});assert.equal((await same({...q2,after:first.next})).rows[0].sampled_at,'2026-09-28T15:30:00.000002Z');
  });
  await t.test('text/date composite keys use declared binary C ordering and retain exact dates',async()=>{
   for(const model of ['A','a','É','猫'])for(const day of ['2026-09-27','2026-09-28'])await put('llm_model_exhaustion',{model,day,reset_at:NOW});
   const q=query('llm_model_exhaustion',['model','day'],[{column:'day',op:'gte',value:'2026-09-27'}],{limit:3});let after=null;const seen=[];do{const page=await same({...q,after});seen.push(...page.rows.map(x=>x.model+':'+x.day));after=page.next;}while(after);assert.equal(seen.length,8);assert.equal(new Set(seen).size,8);assert.equal(seen[0],'A:2026-09-27');assert.equal(seen.at(-1),'猫:2026-09-28');
  });
  await t.test('bigints use signed64-bit text for projections and filters; JSON numeric lexemes survive',async()=>{
   for(const [code,updated]of [['big','9007199254740993'],['max','9223372036854775807'],['min','-9223372036854775808']])await put('mlingo_sync',{code,updated,data:'{"n":9007199254740993}'});
   const q=query('mlingo_sync',['code','updated'],[{column:'updated',op:'gte',value:'9007199254740993'}],{limit:1});const first=await same(q);assert.equal(first.rows[0].updated,'9007199254740993');assert.equal((await same({...q,after:first.next})).rows[0].updated,'9223372036854775807');
   const row=(await reader.read(query('mlingo_sync',['data','updated'],[eq('code','big')]))).rows[0];assert.equal(row.data,'{"n":9007199254740993}');assert.match((await pg.query("SELECT data::text FROM mlingo_sync WHERE code='big'")).rows[0].data,/9007199254740993/);await same(query('mlingo_sync',['updated'],[eq('updated','-9223372036854775808')]));
  });
  await t.test('17- and 32-column projections stay within hosted D1 function limits and keep the exact wire',async()=>{
   // Hosted D1 rejects any SQL function with more than 32 arguments; a single
   // json_object over 17+ columns (34+ arguments) passes locally but not there.
   const all=Object.keys(r.SCHEDULED_READ_TABLES.clip_video.columns);assert.equal(all.length,32);
   await put('clip_channel',{id:id(950),platform_channel_id:'UCwide-clip-channel'});
   await put('clip_video',{id:id(951),clip_channel_id:id(950),platform:'youtube',platform_video_id:'wide-1',title:'Wide "clip" 猫 \\ \n\ttab',description:'d',thumbnail_url:'https://example.test/t.jpg',duration_seconds:61,is_short:true,published_at:'2026-09-28T15:30:00.123456Z',language:'ja',source_stream_id:id(1),source_platform_video_id:'reader-1',source_channel_id:id(900),license_number:'L-1',attribution_method:'manual',status:'visible',created_at:'2026-09-28T15:30:00.000001Z',updated_at:'2026-09-28T15:30:00.000002Z',metadata_language:'ja',audio_language:'en',detected_language:'zh-Hant',detected_language_source:'model',language_confidence:0.25,language_classifier_version:'v1',view_count:'9007199254740993',view_count_updated_at:NOW,source_start_seconds:0,source_end_seconds:60,span_method:'manual',span_confidence:0.5,source_platform:'twitch'});
   await put('clip_video',{id:id(952),clip_channel_id:id(950),platform_video_id:'wide-2',title:'Mostly null',created_at:NOW,updated_at:NOW});
   const legacyWire=async(columns,ids)=>{
    // The single json_object output, rebuilt from <=16-pair calls: its members are concatenated in projection order.
    const chunks=[];for(let i=0;i<columns.length;i+=16)chunks.push(columns.slice(i,i+16));
    const project=k=>r.SCHEDULED_READ_TABLES.clip_video.columns[k]==='bigint'?'CAST(t.'+quote(k)+' AS TEXT)':'t.'+quote(k);
    const rows=[];for(const rowId of ids){const row=await d1.prepare('SELECT '+chunks.map((c,i)=>'json_object('+c.map(k=>"'"+k+"',"+project(k)).join(',')+') c'+i).join(',')+' FROM public__clip_video t WHERE id=?').bind(rowId).first();rows.push('{'+chunks.map((_,i)=>row['c'+i].slice(1,-1)).join(',')+'}');}
    return '['+rows.join(',')+']';
   };
   for(const columns of [all.slice(0,17),[...all].reverse()]){
    const q=query('clip_video',columns,[eq('clip_channel_id',id(950))],{limit:1});let after=null;const pages=[];
    do{
     resetMetrics();prepared.length=0;let wire=null;mutate=out=>{wire=out[0].results[0].wire;return out;};
     const page=await same({...q,after});mutate=null;
     for(const sql of prepared)assert.deepEqual(d1HostedLimitViolations(sql),[],'hosted D1 limit for a '+columns.length+'-column projection');
     assert.deepEqual(page.rows.map(row=>Object.keys(row)),page.rows.map(()=>columns),'projection key order');
     assert.equal(wire,await legacyWire(columns,page.rows.map(row=>row.id)),'byte-identical wire, so the SQL byte budget is unchanged');
     t.diagnostic(JSON.stringify({case:'scheduled-wide-'+columns.length,calls,reads,writes,receiptBytes}));
     pages.push(page);after=page.next;
    }while(after);
    assert.equal(pages.length,2);assert.ok(columns.every(k=>Object.hasOwn(pages[1].rows[0],k)),'NULL-valued keys are kept');
    if(columns.length===32)assert.equal(pages[0].rows[0].view_count,'9007199254740993');
   }
  });
  await t.test('real projections and predicates agree for imported decimals and native widened float4 scores',async()=>{
   for(const n of [1,2])await put('stream_classification',{stream_id:id(n),stream_type:'other',confidence:0.5,model:'reader-fixture',raw_json:'{}'});
   for(const input of [0,0.1,1/3,0.5,0.999999999,1e-38,1.401298464324817e-45]){
    const source=(await pg.query('SELECT $1::real value',[input])).rows[0].value;
    await pg.query('UPDATE stream_classification SET confidence=$1',[input]);
    await d1.prepare('UPDATE public__stream_classification SET confidence=? WHERE stream_id=?').bind(source,id(1)).run();await d1.prepare('UPDATE public__stream_classification SET confidence=? WHERE stream_id=?').bind(Math.fround(source),id(2)).run();
    await same(query('stream_classification',['stream_id','confidence'],[{column:'stream_id',op:'in',values:[id(1),id(2)]}]));
    for(const op of ['eq','lt','lte','gt','gte'])await same(query('stream_classification',['stream_id'],[{column:'confidence',op,value:source}]));
    await same(query('stream_classification',['stream_id'],[{column:'confidence',op:'in',values:[null,source,0.25]}]));
   }
   const count=calls;await assert.rejects(reader.read(query('stream_classification',['stream_id'],[eq('confidence',1e-46)])));assert.equal(calls,count);
  });
  await t.test('SQL byte gates reject oversized projected pages and unusable next keys before returning data',async()=>{
   const title='界'.repeat(17000);await d1.prepare('UPDATE public__stream SET description=? WHERE id=?').bind(title,id(1)).run();resetMetrics();await assert.rejects(reader.read(query('stream',['description'],[eq('id',id(1))])),/large|limit/i);assert.ok(receiptBytes<1024);assert.equal(calls,1);assert.equal(writes,0);
   await d1.prepare('UPDATE public__stream SET description=NULL WHERE id=?').bind(id(1)).run();const long='x'.repeat(9000);await put('mlingo_sync',{code:long,updated:'0',data:'{}'});await put('mlingo_sync',{code:long+'z',updated:'0',data:'{}'});resetMetrics();await assert.rejects(reader.read(query('mlingo_sync',['updated'],[{column:'code',op:'gte',value:'x'}],{limit:1})),/large|limit/i);assert.ok(receiptBytes<1024);await d1.prepare("DELETE FROM public__mlingo_sync WHERE code>= 'x'").run();await pg.exec("DELETE FROM mlingo_sync WHERE code>= 'x'");
  });
  await t.test('schema, role, SQL injection, invalid scalars/cursors and all admission bounds reject before I/O',async()=>{
   const q=query('stream',['id'],[eq('id',id(1))]);const bad=[{...q,role:'postgres'},{...q,sql:'SELECT 1'},{...q,table:'stream;DROP TABLE stream'},{...q,columns:['id;DROP TABLE stream']},{...q,columns:['id','id']},{...q,where:[]},{...q,where:Array(9).fill(eq('id',id(1)))},{...q,limit:65},{...q,limit:0},{...q,offset:1},{...q,after:id(1)},{...q,after:{id:id(1),role:'postgres'}},{...q,after:{id:null}},{...q,where:[eq('id','bad')]},{...q,where:[eq('is_hidden',2)]},{...q,where:[eq('status','unknown')]},{...q,where:[eq('title','x'.repeat(17000))]},{...q,where:[eq('title','\ud800')]},{...q,where:[eq('title','\0')]},{...q,where:[{column:'id',op:'in',values:Array(65).fill(id(1))}]},{...q,where:[{column:'id',op:'in',values:Array(64).fill(id(1))},{column:'id',op:'in',values:Array(17).fill(id(1))}]},query('mlingo_sync',['code'],[eq('updated',9007199254740992)]),query('mlingo_sync',['code'],[eq('updated','9223372036854775808')]),query('mlingo_sync',['code'],[eq('updated','01')]),query('mlingo_sync',['code'],[eq('data','{}')]),query('llm_model_exhaustion',['model'],[eq('day','2026-02-29')])];
   resetMetrics();for(const input of bad)await assert.rejects(reader.read(input));await assert.rejects(reader.read(q,AbortSignal.abort()));await assert.rejects(reader.scope(AbortSignal.abort()));assert.equal(calls,0);
   assert.equal((await same({...q,where:[{column:'id',op:'in',values:Array(64).fill(id(1))},{column:'id',op:'in',values:Array(16).fill(id(1))}]})).rows.length,1);
  });
  await t.test('inputs are copied before I/O and malformed or lost receipts never cause hidden retries',async()=>{
   const q=query('stream',['id'],[eq('id',id(1))]);resetMetrics();before=()=>{q.where[0].value=id(2);q.columns[0]='title';};const result=await reader.read(q);assert.deepEqual(result.rows,[{id:id(1)}]);resetMetrics();
   for(const fault of [()=>[],out=>{out[0].meta.changes=1;return out;},out=>{out[0].results[0].wire='[{"id":1e99}]';return out;},out=>{out[0].results[0].next='{"id":null}';return out;},out=>{out[0].results[0].wire='[{"unexpected":true}]';return out;}]){resetMetrics();mutate=fault;await assert.rejects(reader.read(query('stream',['id'],[eq('id',id(1))])));assert.equal(calls,1);assert.equal(writes,0);}
   resetMetrics();after=()=>{throw Error('lost read');};await assert.rejects(reader.read(query('stream',['id'],[eq('id',id(1))])));assert.equal(calls,1);resetMetrics();
  });
  await t.test('named identity lookup reuses Unicode profile and primary/secondary/alias evidence',async()=>{
   await put('external_streamer',{id:id(910),raw_name:'猫汰つな',display_name:'ÉLODIE',aliases:['Guest','σ'],platform:'youtube',platform_channel_id:'UCprimary',secondary_platform:'twitch',secondary_channel_id:'12345',review_status:'pending'});
   const q={table:'external_streamer',columns:['id','raw_name','aliases','review_status'],fields:['display_name','aliases'],terms:['élodie'],match:'exact',case_sensitive:false};resetMetrics();const out=await reader.lookupIdentities(q);assert.equal(out.rows[0].id,id(910));assert.equal(out.rows[0].review_status,'pending');assert.equal(calls,1);assert.equal(writes,0);assert.equal((await pg.query("SELECT id FROM external_streamer WHERE lower(display_name)=lower('élodie')")).rows[0].id,out.rows[0].id);
   assert.equal((await reader.lookupIdentities({...q,terms:['σ']})).rows[0].id,id(910));assert.equal((await reader.lookupIdentities({...q,fields:['secondary_channel_id'],terms:['12345'],case_sensitive:true})).rows[0].id,id(910));
   await d1.prepare('DROP TRIGGER app_postgres_text_profile_immutable_UPDATE').run();const profile=(await d1.prepare('SELECT id FROM app_postgres_text_profile').first()).id;try{await d1.prepare("UPDATE app_postgres_text_profile SET id='unverified'").run();await assert.rejects(reader.lookupIdentities(q),/profile/);}finally{await d1.prepare('UPDATE app_postgres_text_profile SET id=?').bind(profile).run();}
  });
  await t.test('scope max4096 fits finite receipt;4097 fails explicitly with no partial result or extra page',async()=>{
   await d1.prepare('DELETE FROM public__stream').run();await pg.exec('DELETE FROM stream');
   const sql="WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4096) INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,scheduled_start_at) SELECT printf('00000000-0000-4000-8000-%012d',x),?,'youtube','capacity-'||x,'Synthetic scheduled','scheduled','2099-12-31T00:00:00.000000Z' FROM n";await d1.prepare(sql).bind(id(900)).run();resetMetrics();const scope=await reader.scope();assert.equal(scope.stream_ids.length,4096);assert.equal(scope.stream_ids[4095],id(4096));assert.equal(new Set(scope.stream_ids).size,4096);assert.equal(calls,1);assert.equal(writes,0);assert.ok(receiptBytes<262144);t.diagnostic(JSON.stringify({case:'scheduled-scope-4096',calls,reads,writes,receiptBytes}));
   await d1.prepare("INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) VALUES(?,?,'youtube','overflow','Overflow','live')").bind(id(4097),id(900)).run();resetMetrics();await assert.rejects(reader.scope(),/scope.*4096|capacity|large/i);assert.equal(calls,1);assert.equal(writes,0);assert.ok(receiptBytes<1024);resetMetrics();
   mutate=out=>{out[0].results[0].wire='["bad"]';out[0].results[0].oversized=0;return out;};await assert.rejects(reader.scope());assert.equal(calls,1);resetMetrics();
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
