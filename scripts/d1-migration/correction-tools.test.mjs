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
import {buildCorrectionEndedScopeUpgrade} from './correction-ended-scope-upgrade.mjs';
import {buildCorrectionRejectionUpgrade} from './correction-rejection-upgrade.mjs';
import {reviewModerationSchemaStatements} from './review-moderation-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/correction-tools-caller-source.ts',import.meta.url),'utf8');
for(const [name,hash]of [['correction-twitch-caller-source.ts','454ff1371c7ca2682e276dadd72347e2d79ab9870ea4390ef162c3ded3a4530b'],['correction-twitch-sql-source.ts','4c77decc768c135f6e6443449e75d6dee778528fefe4bfeef3dec818ace92b7e']])assert.equal(createHash('sha256').update(readFileSync(new URL('./fixtures/'+name,import.meta.url))).digest('hex'),hash);
const grants=readFileSync(new URL('./fixtures/correction-tools-role-source.sql',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'5e6cf33ad072206de82b725cf995ed3e58295db38a3abed68502b0c14facf8d1');
assert.equal(createHash('sha256').update(grants).digest('hex'),'e88e76496692627244b35684c907ae45ddcc0b9c1f82774e2ea43c089d707812');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z'),id=n=>'aaaaaaaa-0000-4000-8000-'+String(n).padStart(12,'0');
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const DB_CLOCK="(strftime('%Y-%m-%dT%H:%M:%f',(SELECT ms FROM fixture_clock)/1000.0,'unixepoch') || '000Z')";
const emptyMember={expected_event_id:null,expected_added_reason:null,expected_added_at:null};
const link=(n,status='approved',external=false)=>({matched_channel_id:external?null:id(n),external_streamer_id:external?id(n):null,review_status:status});
const normalize=s=>s===null?null:s.replace(' ','T').replace(/(?:\+00(?::00)?|Z)$/,'').replace(/(\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/,(all,time,fraction)=>time+'.'+(fraction??'').padEnd(6,'0'))+'Z';

test('JS lowercase into an ASCII Twitch handle has the verified non-ASCII scalar subset',()=>{const pairs=[];for(let scalar=128;scalar<=0x10ffff;scalar++){if(scalar>=0xd800&&scalar<=0xdfff)continue;const result=String.fromCodePoint(scalar).toLowerCase();if(/^[a-z0-9_]$/.test(result))pairs.push([scalar,result]);}assert.deepEqual(pairs,[[8490,'k']]);});

test('actual native correction snapshots and writes preserve source behavior',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-correction-tools-');let pg,mf;
 try{
  pg=new PGlite({parsers:{1184:normalize}});
  await pg.exec(`SET TIME ZONE 'UTC';CREATE TABLE fixture_clock(at timestamptz);INSERT INTO fixture_clock VALUES('${stamp(NOW)}');CREATE FUNCTION public.fixture_now()RETURNS timestamptz LANGUAGE SQL STABLE SECURITY DEFINER AS $$SELECT at FROM public.fixture_clock$$;`);
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const guard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8');const begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  const names=['channel','stream','stream_event','stream_event_stream','external_streamer','external_stream','stream_classification','stream_collaborator','grok_correction_budget','external_live_control','external_streamer_live_state','external_refresh_viewer_budget','youtube_live_refresh_budget','external_twitch_archive_budget'];
  for(const name of names){const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()','public.fixture_now()'):''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);await pg.exec('CREATE TABLE public.'+name+'('+defs.join(',')+')');for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);}
  for(const name of names)for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===name).constraints.filter(c=>c.kind==='f'&&c.refSchema==='public'&&names.includes(c.refTable)))await pg.exec('ALTER TABLE public.'+name+' ADD '+c.definition);
  const eventSource=readFileSync(new URL('./fixtures/reviewer-event-source.sql',import.meta.url),'utf8');for(const [definition]of eventSource.matchAll(/CREATE OR REPLACE FUNCTION public\.([a-z_]+)\([^]*?\n\$\$;/g))await pg.exec(definition.replaceAll('now()','public.fixture_now()'));
  await pg.exec(grants.replace(/^\\set[^\n]*\n/m,''));
  const signatures={external_live_accounts:'uuid',external_live_start_window_until:'uuid',request_external_live:'uuid,text',request_external_live_event:'uuid,text',external_live_signal:'',external_live_preserve_archive:'',external_live_observation:''},definitions={};
  for(const filename of ['0080_external_live_destinations.sql','0081_external_live_preserve_pending_refresh.sql','0083_external_live_pending_archives.sql','0085_external_live_interest.sql','0101_external_live_start_window.sql']){const text=readFileSync(root+'packages/db/migrations/'+filename,'utf8');for(const name of Object.keys(signatures)){const found=text.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$fn\\$;'));if(found)definitions[name]=found[0];}}
  for(const [name,signature]of Object.entries(signatures)){assert.ok(definitions[name],name);await pg.exec(definitions[name]);assert.equal((await pg.query("SELECT md5(pg_get_functiondef($1::regprocedure)) hash",['public.'+name+'('+signature+')'])).rows[0].hash,catalog.functions.find(f=>f.name===name).definitionMd5);await pg.exec(definitions[name].replaceAll('now()','public.fixture_now()'));}
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name)))for(const trigger of table.triggers.filter(x=>['external_live_identity_signal','external_live_collaborator_signal','external_live_host_signal','external_live_preserve_archive','external_live_broadcast_observation'].includes(x.name)))await pg.exec(trigger.definition);
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createCorrectionHandler} from './apps/worker/src/review/http.ts';export {createCorrectionDispatch} from './apps/worker/src/review/correction-dispatch.ts';export {createNativeReviewStore} from './apps/worker/src/review/store-native.ts';export {reserveD1ReviewProviderUse} from './packages/db/src/d1/correction-moderation.ts';export {createRemoteD1} from './packages/db/src/d1/remote.ts';export {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export {runReview as sourceReview} from './scripts/d1-migration/fixtures/correction-tools-caller-source.ts';"},bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'offline-source-oracle',setup(b){b.onResolve({filter:/^\.\//},args=>{if(args.importer.endsWith('correction-tools-caller-source.ts')||args.importer.endsWith('correction-twitch-caller-source.ts'))return{path:root+(args.path==='./twitch-live'?'scripts/d1-migration/fixtures/correction-twitch-caller-source.ts':args.path==='./twitch-live-sql'?'scripts/d1-migration/fixtures/correction-twitch-sql-source.ts':'apps/worker/src/review/'+args.path.slice(2)+'.ts')};});b.onLoad({filter:/\/discovery-store\.ts$/},()=>({contents:"export function createProductionDiscovery(){throw Error('no provider discovery in this local test')}"}));b.onResolve({filter:/^postgres$/},()=>({path:'postgres',namespace:'offline'}));b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:"export default function(){globalThis.__d1CorrectionHttpPgAttempts++;throw Error('PostgreSQL fallback is forbidden')}"}));}}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const runtime=await import(pathToFileURL(dir+'/runtime.mjs'));
  globalThis.__d1CorrectionHttpPgAttempts=0;
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'correction-tools',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'correction-tools-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){const sql=/^CREATE TABLE /i.test(s.sql)?s.sql.replaceAll("'now'","'"+stamp(NOW)+"'"):s.sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll(MS,'(SELECT ms FROM fixture_clock)');await d1.prepare(sql).run();}
  // Production gets the seven-day ended scope through the one-time trigger upgrade.
  for(const t of buildCorrectionEndedScopeUpgrade().triggers){await d1.prepare('DROP TRIGGER '+t.name).run();await d1.prepare(t.next.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll(MS,'(SELECT ms FROM fixture_clock)')).run();}
  // ...and the pure-rejection upgrade of the collaborator trigger.
  for(const t of buildCorrectionRejectionUpgrade().triggers){await d1.prepare('DROP TRIGGER '+t.name).run();await d1.prepare(t.next.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll(MS,'(SELECT ms FROM fixture_clock)')).run();}
  for(const s of reviewModerationSchemaStatements)await d1.prepare(s.sql).run();
  let calls=0,bytes=0,reads=0,writes=0,before,after,mutate;const raw=new WeakMap(),texts=new WeakMap();
  const wrap=(s,sql)=>{const w={bind:(...v)=>wrap(s.bind(...v),sql)};raw.set(w,s);texts.set(w,sql);return w;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll(MS,'(SELECT ms FROM fixture_clock)')),sql),batch:async statements=>{calls++;const sql=statements.map(s=>texts.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>raw.get(s)));bytes+=Buffer.byteLength(JSON.stringify(out));for(const r of out){reads+=r.meta.rows_read;writes+=r.meta.rows_written;}await after?.(sql);return mutate?mutate(out,sql):out;}};
  const sql={begin:async fn=>pg.transaction(async tx=>{await tx.exec('SET LOCAL ROLE grok_bot_corrections');const tag=async(strings,...values)=>(await tx.query(strings.reduce((s,v,i)=>s+(i?'$'+i:'')+v,'').replaceAll('now()','public.fixture_now()'),values)).rows;tag.json=JSON.stringify;tag.unsafe=async(query,values)=>(await tx.query(query.replaceAll('now()','public.fixture_now()'),values)).rows;return fn(tag);})};
  const put=async(name,values,target='both')=>{const keys=Object.keys(values),table=catalog.tables.find(t=>t.schema==='public'&&t.name===name);if(target!=='pg')await d1.prepare('INSERT INTO public__'+name+'('+keys.map(quote).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const v=values[k],type=table.columns.find(c=>c.name===k).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;})).run();if(target!=='d1')await pg.query('INSERT INTO public.'+name+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));};
  const update=async(name,key,values)=>{const keys=Object.keys(values),selector=name==='stream_classification'?'stream_id':'id';await d1.prepare('UPDATE public__'+name+' SET '+keys.map(k=>quote(k)+'=?').join(',')+' WHERE '+selector+'=?').bind(...Object.values(values).map(v=>typeof v==='boolean'?Number(v):v),id(key)).run();await pg.query('UPDATE public.'+name+' SET '+keys.map((k,i)=>quote(k)+'=$'+(i+1)).join(',')+' WHERE '+selector+'=$'+(keys.length+1),[...Object.values(values),id(key)]);};
  const reset=async()=>{before=after=mutate=null;await d1.prepare('DELETE FROM app_review_hide').run();await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();await pg.query('UPDATE fixture_clock SET at=$1',[stamp(NOW)]);for(const name of [...names].reverse()){await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('DELETE FROM public.'+name);}for(const table of ['app_review_hide_event','app_review_provider_use'])await d1.prepare('DELETE FROM '+table).run();for(const bucket of ['capabilities','snapshots','corrections','rows'])await put('grok_correction_budget',{bucket,hour_start:'2026-09-28T15:00:00.000000Z',day_start:'2026-09-28',hour_used:0,day_used:0});for(const n of [900,901,902])await put('channel',{id:id(n),slug:'channel-'+n,display_name:'Fixture',primary_platform:'youtube',review_status:'approved',aliases:[]});for(const n of [1,2])await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'fixture-'+n,title:'Synthetic live',description:'private description',status:'live',actual_start_at:stamp(NOW)});await put('stream_classification',{stream_id:id(1),stream_type:'other',confidence:0.5,model:'fixture',raw_json:{private:'audit'}});await put('external_streamer',{id:id(910),raw_name:'Guest',review_status:'approved',platform:'twitch',platform_channel_id:'555',aliases:[]});for(const n of [850,851])await put('stream_event',{id:id(n),slug:'event-'+n,title:'Fixture event',detection_method:'collab_overlap'});calls=bytes=reads=writes=0;};
  let store=runtime.createNativeReviewStore(binding,{mode:'write'});
  const native=(name,args)=>store.call(name,args),sourceCall=(name,args)=>runtime.sourceReview(sql,name,args);
  const snapshot=async(args={})=>{const n=await native('review_snapshot',{stream_id:id(1),...args}),p=await sourceCall('review_snapshot',{stream_id:id(1),...args});if(n.host_revision){assert.match(n.host_revision,/^[a-f0-9]{32}$/);p.host_revision=n.host_revision;if(p.classification){assert.match(n.classification.revision,/^[a-f0-9]{32}$/);p.classification.revision=n.classification.revision;}}assert.deepEqual(n,p);return n;};
  const mutateBoth=async(name,extra)=>{const n=await native('review_snapshot',{stream_id:id(1)}),p=await sourceCall('review_snapshot',{stream_id:id(1)});const base={stream_id:id(1),reason:'Verified synthetic evidence',...extra};const actual=await native(name,{...base,host_revision:n.host_revision}),expected=await sourceCall(name,{...base,host_revision:p.host_revision});assert.deepEqual(actual,expected);return actual;};
  const compare=async(table,columns)=>{const n=(await d1.prepare('SELECT '+columns.join(',')+' FROM public__'+table+' ORDER BY 1,2').all()).results,p=(await pg.query('SELECT '+columns.join(',')+' FROM public.'+table+' ORDER BY 1,2')).rows;assert.deepEqual(n,p);};
  await t.test('construction is inert, unsupported tools stay unavailable and readiness follows the explicit write mode',async()=>{await reset();const closed=runtime.createNativeReviewStore(binding);store=runtime.createNativeReviewStore(binding,{mode:'write'});assert.equal(calls,0);const off=await closed.call('review_capabilities',{});assert.equal(off.ready,false);assert.equal(off.read_only,'on');assert.equal(calls,1);await assert.rejects(closed.call('review_classification',{stream_id:id(1),host_revision:'a'.repeat(32),reason:'fixture',expected_revision:'b'.repeat(32),value:{stream_type:'game',game_canonical:null,resolved_topic_slug:null}}),/writer_unavailable/);assert.equal(calls,1);const cap=await native('review_capabilities',{});assert.equal(cap.ready,true);assert.equal(cap.read_only,'off');assert.equal(cap.chips,true);assert.equal(cap.events,true);assert.equal(cap.classification,true);assert.equal(cap.create_event,true);assert.equal(cap.twitch_live,true);assert.equal(cap.reverse_collaborators,true);assert.equal(cap.ready,true);assert.equal(cap.budget_policy,'durable-separate-v1');});
  await t.test('compact snapshots match source without sending descriptions or audit bodies',async()=>{await reset();const s=await snapshot({raw_name:'Missing'});assert.deepEqual(s.membership,emptyMember);assert.equal(s.collaborator,null);assert.equal(JSON.stringify(s).includes('private'),false);assert.ok(Buffer.byteLength(JSON.stringify(s))<2048);await put('stream_event_stream',{stream_id:id(1),event_id:id(850),added_reason:'verified',added_at:'2026-09-28T15:29:59.123456Z'});assert.equal((await snapshot()).membership.expected_added_at,'2026-09-28T15:29:59.123456Z');await update('stream_classification',1,{game_canonical:'界'.repeat(134)});assert.equal((await snapshot()).classification,null);});
  await t.test('every source host scope gate prevents a correction',async()=>{for(const [table,key,value]of [['stream',1,{status:'ended',actual_end_at:stamp(NOW-8*86400000)}],['stream',1,{is_hidden:true}],['channel',900,{is_active:false}],['channel',900,{review_status:'pending'}]]){await reset();await update(table,key,value);assert.deepEqual(await snapshot(),{status:'out_of_scope',changed:0});}});
  await t.test('per-host revisions cover watched fields but skip unrelated streams and no-op writes',async()=>{await reset();let s=await snapshot();for(const [key,value]of Object.entries({title:'changed',description:'changed',thumbnail_url:'https://example.test/fixture',status:'scheduled',scheduled_start_at:stamp(NOW),actual_start_at:stamp(NOW-1000),actual_end_at:stamp(NOW)})){await update('stream',1,{[key]:value});const n=await snapshot();assert.notEqual(n.host_revision,s.host_revision,key);s=n;}await update('stream',2,{title:'another host'});await update('stream',1,{title:'changed',concurrent_viewers:12});assert.equal((await snapshot()).host_revision,s.host_revision);await update('stream_classification',1,{model:'new model'});const changed=await snapshot();assert.notEqual(changed.classification.revision,s.classification.revision);assert.equal(changed.host_revision,s.host_revision);await update('stream_classification',1,{model:'new model'});assert.equal((await snapshot()).classification.revision,changed.classification.revision);});
  await t.test('a restored host still requires a fresh native version rather than reviving stale authority',async()=>{await reset();const s=await snapshot();await update('stream',1,{title:'changed'});await update('stream',1,{title:'Synthetic live'});assert.notEqual((await snapshot()).host_revision,s.host_revision);assert.deepEqual(await native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',raw_name:'Guest',expected:null,value:link(901)}),{status:'stale',changed:0});});
  await t.test('collaborator insert/update preserves source outcomes and existing provenance',async()=>{await reset();assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:null,value:link(901)})).status,'applied');await compare('stream_collaborator',['stream_id','raw_name','matched_channel_id','external_streamer_id','review_status','confidence','source']);assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:link(901),value:link(901)})).status,'unchanged');assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:link(901),value:link(902)})).status,'applied');await compare('stream_collaborator',['stream_id','raw_name','matched_channel_id','external_streamer_id','review_status','confidence','source']);});
  await t.test('identity, approval, external-removal, duplicate and expected-state policies keep source precedence',async()=>{const cases=[[link(900),'invalid_identity'],[{...link(901),external_streamer_id:id(910)},'invalid_identity'],[{matched_channel_id:null,external_streamer_id:null,review_status:'approved'},'invalid_identity'],[link(999),'identity_not_approved'],[link(910,'rejected',true),'external_removal_requires_operator'],[link(901,'pending'),'invalid_new_chip']];for(const [value,status]of cases){await reset();assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:null,value})).status,status);}await reset();await update('channel',901,{review_status:'pending'});assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:null,value:link(901)})).status,'identity_not_approved');await reset();await put('stream_collaborator',{stream_id:id(1),raw_name:'Alias',...link(901),confidence:0.7,source:'llm'});assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:null,value:link(901)})).status,'already_linked');assert.equal((await mutateBoth('review_collaborator',{raw_name:'Alias',expected:link(902),value:link(901)})).status,'stale');await compare('stream_collaborator',['stream_id','raw_name','matched_channel_id','review_status','source']);});
  await t.test('rejected roster aliases do not block a fresh link; external aliases still do',async()=>{for(const external of [false,true]){await reset();await put('stream_collaborator',{stream_id:id(1),raw_name:'Old alias',...link(external?910:901,'rejected',external),confidence:0.5,source:'llm'});assert.equal((await mutateBoth('review_collaborator',{raw_name:'Guest',expected:null,value:link(external?910:901,'approved',external)})).status,external?'already_linked':'applied');}});
  await t.test('accepted uppercase UUID parameters retain PostgreSQL lookup and cast behavior',async()=>{await reset();assert.deepEqual(await native('review_snapshot',{stream_id:id(1).toUpperCase()}),await native('review_snapshot',{stream_id:id(1)}));for(const external of [false,true]){const value=link(external?910:901,'approved',external);for(const key of ['matched_channel_id','external_streamer_id'])if(value[key])value[key]=value[key].toUpperCase();assert.equal((await mutateBoth('review_collaborator',{raw_name:external?'External':'Roster',expected:null,value})).status,'applied');assert.equal((await mutateBoth('review_collaborator',{raw_name:external?'Another external':'Another roster',expected:null,value})).status,'already_linked');}const fresh=await native('review_snapshot',{stream_id:id(1)});assert.equal((await native('review_collaborator',{stream_id:id(1),host_revision:fresh.host_revision,reason:'fixture',raw_name:'Self',expected:null,value:{...link(900),matched_channel_id:id(900).toUpperCase()}})).status,'invalid_identity');await compare('stream_collaborator',['stream_id','raw_name','matched_channel_id','external_streamer_id','review_status','source']);});
  await t.test('membership attach, offset-equivalent move and detach use exact microsecond CAS',async()=>{await reset();assert.equal((await mutateBoth('review_event_membership',{expected:emptyMember,event_id:id(850)})).status,'applied');await compare('stream_event_stream',['stream_id','event_id','added_reason','added_at']);await d1.prepare("UPDATE public__stream_event_stream SET added_at='2026-09-28T15:29:59.123456Z'").run();await pg.exec("UPDATE public.stream_event_stream SET added_at='2026-09-28T15:29:59.123456Z'");const s=await snapshot();const expected={...s.membership,expected_added_at:'2026-09-29T00:29:59.123456+09:00'};assert.equal((await mutateBoth('review_event_membership',{expected,event_id:id(851)})).status,'applied');const moved=await snapshot();assert.equal((await mutateBoth('review_event_membership',{expected:moved.membership,event_id:id(851)})).status,'unchanged');assert.equal((await mutateBoth('review_event_membership',{expected:moved.membership,event_id:null})).status,'applied');await compare('stream_event_stream',['stream_id','event_id','added_reason','added_at']);});
  await t.test('membership stale, missing event and oversized reason do not change source state',async()=>{await reset();assert.equal((await mutateBoth('review_event_membership',{expected:emptyMember,event_id:id(999)})).status,'missing_event');await put('stream_event_stream',{stream_id:id(1),event_id:id(850),added_reason:'fine',added_at:'2026-09-28T15:29:59.123456Z'});assert.equal((await mutateBoth('review_event_membership',{expected:emptyMember,event_id:null})).status,'stale');let s=await snapshot();assert.equal((await mutateBoth('review_event_membership',{expected:{...s.membership,expected_added_at:'2026-09-28T15:29:59.123455Z'},event_id:null})).status,'stale');await d1.prepare("UPDATE public__stream_event_stream SET added_reason=?").bind('界'.repeat(67)).run();await pg.query('UPDATE public.stream_event_stream SET added_reason=$1',['界'.repeat(67)]);assert.deepEqual((await snapshot()).membership,{status:'oversized_membership'});assert.equal((await mutateBoth('review_event_membership',{expected:emptyMember,event_id:null})).status,'oversized_membership');await compare('stream_event_stream',['stream_id','event_id','added_reason','added_at']);});
  await t.test('parallel aliases cannot attach the same person twice',async()=>{await reset();const s=await snapshot();const outcomes=await Promise.all(['Alias A','Alias B'].map(raw_name=>native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',raw_name,expected:null,value:link(901)})));assert.deepEqual(outcomes.map(x=>x.status).sort(),['already_linked','applied']);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').all()).results[0].n,1);});
  await t.test('late host changes and database deadline violations roll back product writes, preserving admission',async()=>{for(const fault of ['host','time']){await reset();const s=await snapshot();await d1.prepare('CREATE TRIGGER fixture_tool_fault AFTER INSERT ON public__stream_collaborator BEGIN '+(fault==='host'?"UPDATE public__stream SET title='raced' WHERE id=NEW.stream_id;":"UPDATE fixture_clock SET ms=ms+4000;")+'END').run();await assert.rejects(native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',raw_name:'Guest',expected:null,value:link(901)}));await d1.prepare('DROP TRIGGER fixture_tool_fault').run();assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').all()).results[0].n,0);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='corrections'").all()).results[0].day_used,1);}});
  await t.test('lost or malformed write receipts never replay or refund a committed mutation',async()=>{for(const fault of ['lost','missing','malformed']){await reset();const s=await snapshot();if(fault==='lost')after=async sql=>{if(sql.includes('INSERT INTO app_correction_tool'))throw Error('lost tool receipt');};else mutate=(out,sql)=>sql.includes('INSERT INTO app_correction_tool')?(fault==='missing'?[]:out.map((r,i)=>i===1?{...r,results:[{wire:'{}'}]}:r)):out;const start=calls;await assert.rejects(native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',raw_name:'Guest',expected:null,value:link(901)}));assert.equal(calls-start,2);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').all()).results[0].n,1);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='corrections'").all()).results[0].day_used,1);}});
  await t.test('named contracts reject arbitrary SQL, extra fields and oversized input before admission',async()=>{await reset();const count=calls;for(const args of [{stream_id:'invalid'},{stream_id:id(1),sql:'DELETE FROM public__stream'},{stream_id:id(1),raw_name:'x'.repeat(101)}])await assert.rejects(native('review_snapshot',args));assert.equal(calls,count);});

  const classValue={stream_type:'gaming',game_canonical:'VALORANT',resolved_topic_slug:'valorant'};
  const classArgs=(n,value=classValue)=>({stream_id:id(1),host_revision:n.host_revision??'0'.repeat(32),expected_revision:n.classification?.revision??'0'.repeat(32),reason:'Verified classification',value});
  const fixedDate=async fn=>{t.mock.timers.enable({apis:['Date'],now:NOW});try{return await fn();}finally{t.mock.timers.reset();}};
  const classSetup=async(raw='{"private":"audit"}')=>{await reset();await put('stream_classification',{stream_id:id(2),...classValue,confidence:0.75,model:'fixture',raw_json:{}});await update('stream_classification',1,{raw_json:raw});};
  const classBoth=async(value=classValue,extra={})=>{const n=await native('review_snapshot',{stream_id:id(1)}),p=await sourceCall('review_snapshot',{stream_id:id(1)});return fixedDate(async()=>{const actual=await native('review_classification',{...classArgs(n,value),...extra}),expected=await sourceCall('review_classification',{...classArgs(p,value),...extra});assert.deepEqual(actual,expected);return actual;});};
  const classState=async()=>{const n=(await d1.prepare('SELECT stream_type,game_canonical,resolved_topic_slug,confidence,model,classified_at,raw_json FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0],p=(await pg.query('SELECT stream_type,game_canonical,resolved_topic_slug,confidence,model,classified_at FROM public.stream_classification WHERE stream_id=$1',[id(1)])).rows[0];const {raw_json,...columns}=n;assert.deepEqual(columns,p);assert.equal((await pg.query('SELECT raw_json=$1::jsonb equal FROM public.stream_classification WHERE stream_id=$2',[raw_json,id(1)])).rows[0].equal,true,'lossless JSONB equality with original writer');return n;};
  await t.test('named classification preserves audit history, metadata, revision and no-op ordering',async()=>{await classSetup();const old=await snapshot();assert.equal((await classBoth()).status,'applied');const row=await classState();const audit=JSON.parse(row.raw_json);assert.equal(audit.private,'audit');assert.equal(audit.manual_override.by,'grok-second-pass');assert.equal(audit.manual_override.at,new Date(NOW).toISOString());assert.equal(audit.manual_override.reason,'Verified classification');assert.deepEqual(audit.manual_override.previous,{stream_type:'other',game_canonical:null,resolved_topic_slug:null});assert.deepEqual(audit.manual_override_history,[audit.manual_override]);const fresh=await snapshot();assert.notEqual(fresh.classification.revision,old.classification.revision);assert.equal(fresh.host_revision,old.host_revision);assert.equal((await classBoth()).status,'unchanged');await classState();await update('stream_classification',1,{raw_json:'[]'});assert.equal((await classBoth()).status,'unchanged','unchanged precedes audit shape');});
  await t.test('classification scope, version, snapshot byte limits and established mappings retain source priority',async()=>{for(const fault of ['host','host-version','class-version','missing','oversized','mapping']){await classSetup();const extra={};if(fault==='host')await update('stream',1,{is_hidden:true});if(fault==='host-version')extra.host_revision='0'.repeat(32);if(fault==='class-version')extra.expected_revision='0'.repeat(32);if(fault==='missing'){await d1.prepare('DELETE FROM public__stream_classification WHERE stream_id=?').bind(id(1)).run();await pg.query('DELETE FROM public.stream_classification WHERE stream_id=$1',[id(1)]);}if(fault==='oversized')await update('stream_classification',1,{game_canonical:'界'.repeat(134)});const value=fault==='mapping'?{...classValue,resolved_topic_slug:'unknown'}:classValue;assert.equal((await classBoth(value,extra)).status,fault==='host'?'out_of_scope':fault==='mapping'?'unknown_mapping':'stale');}await classSetup();await update('stream_classification',2,{game_canonical:null,resolved_topic_slug:null});assert.equal((await classBoth({...classValue,game_canonical:null,resolved_topic_slug:null})).status,'applied');await classState();});
  await t.test('classification refuses malformed history without changing or truncating it',async()=>{for(const raw of ['null','[]','1','"audit"','{"manual_override_history":null}','{"manual_override_history":{}}','{"manual_override_history":"old"}']){await classSetup(raw);assert.equal((await classBoth()).status,'audit_limit');assert.equal((await classState()).raw_json,raw);}});
  await t.test('classification JSONB history deduplication preserves numeric precision, key order and value types',async()=>{const variants=[
    ['{"n":123456789012345678901234567890.00100,"a":[1,2]}','{"a":[1.00,2e0],"n":123456789012345678901234567890.001}',true],
    ['{"x":-0.000,"a\\\".b":[1e30,true,null]}','{"a\\\".b":[1000000000000000000000000000000,true,null],"x":0}',true],
    ['1.0000000000000000000000000001','1.0000000000000000000000000002',false],
    ['9007199254740993','9007199254740992',false],['[1,2]','[2,1]',false],['true','1',false],['null','null',true],
    ['{"nested":{"空":"界\\n\\u0001","z\\\\x":2.00}}','{"nested":{"z\\\\x":2e0,"空":"界\\n\\u0001"}}',true],
  ];for(const [old,last,same]of variants){const raw='{"keep":123456789012345678901234567890.00001,"manual_override":'+old+',"manual_override_history":['+last+']}';await classSetup(raw);assert.equal((await classBoth()).status,'applied');const row=await classState();assert.equal((await pg.query('SELECT jsonb_array_length($1::jsonb->\'manual_override_history\') n',[row.raw_json])).rows[0].n,same?2:3);}for(const raw of ['{"manual_override":null}','{"manual_override":false,"manual_override_history":[]}']){await classSetup(raw);assert.equal((await classBoth()).status,'applied');assert.equal(JSON.parse((await classState()).raw_json).manual_override_history.length,2);}});
  await t.test('classification audit enforces the exact inclusive16KiB canonical UTF-8 boundary',async()=>{await classSetup('{"padding":""}');assert.equal((await classBoth()).status,'applied');const base=(await pg.query('SELECT octet_length(raw_json::text) n FROM public.stream_classification WHERE stream_id=$1',[id(1)])).rows[0].n;for(const delta of [0,1]){await classSetup(JSON.stringify({padding:'x'.repeat(16384-base+delta)}));assert.equal((await classBoth()).status,delta?'audit_limit':'applied');const row=await classState();if(!delta)assert.equal((await pg.query('SELECT octet_length($1::jsonb::text) n',[row.raw_json])).rows[0].n,16384);}await classSetup(JSON.stringify({padding:'界'.repeat(Math.floor((16384-base)/3)+1)}));assert.equal((await classBoth()).status,'audit_limit');await classState();});
  await t.test('a large duplicate previous override may shrink below the audit limit without numeric loss',async()=>{const large='['+Array(3).fill('1'+'0'.repeat(10000)+'e-10000').join(',')+']';await classSetup('{"manual_override":'+large+',"manual_override_history":[[1,1,1]]}');assert.ok((await pg.query('SELECT octet_length(raw_json::text) n FROM public.stream_classification WHERE stream_id=$1',[id(1)])).rows[0].n>16384);assert.equal((await classBoth()).status,'applied');assert.equal(JSON.parse((await classState()).raw_json).manual_override_history.length,2);await classSetup('{"manual_override":'+large+',"manual_override_history":[[1,1,2]]}');assert.equal((await classBoth()).status,'audit_limit');await classState();});
  await t.test('source input character limits remain distinct from current snapshot UTF-8 limits',async()=>{await classSetup();const value={...classValue,game_canonical:'界'.repeat(200)};await update('stream_classification',2,{game_canonical:value.game_canonical});assert.equal((await classBoth(value)).status,'applied');await classState();assert.equal((await snapshot()).classification,null);});
  await t.test('late classification host changes roll back audit and fields together',async()=>{await classSetup();const body="UPDATE public__stream SET title='late host' WHERE id=NEW.stream_id;";await d1.prepare('CREATE TRIGGER fixture_class_race AFTER UPDATE ON public__stream_classification BEGIN '+body+'END').run();await pg.exec('CREATE FUNCTION fixture_class_race()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$BEGIN '+body.replaceAll('public__','public.')+'RETURN NEW;END$$;CREATE TRIGGER fixture_class_race AFTER UPDATE ON public.stream_classification FOR EACH ROW EXECUTE FUNCTION fixture_class_race()');const n=await native('review_snapshot',{stream_id:id(1)}),p=await sourceCall('review_snapshot',{stream_id:id(1)});await fixedDate(async()=>{await assert.rejects(native('review_classification',classArgs(n)));await assert.rejects(sourceCall('review_classification',classArgs(p)));});await d1.prepare('DROP TRIGGER fixture_class_race').run();await pg.exec('DROP TRIGGER fixture_class_race ON public.stream_classification;DROP FUNCTION fixture_class_race()');assert.equal((await classState()).stream_type,'other');await compare('stream',['id','title']);});
  await t.test('competing classification writers cannot overwrite a previously reviewed revision',async()=>{await classSetup();const n=await native('review_snapshot',{stream_id:id(1)});const values=await fixedDate(()=>Promise.all([native('review_classification',classArgs(n)),native('review_classification',classArgs(n))]));assert.deepEqual(values.map(x=>x.status).sort(),['applied','stale']);assert.equal(JSON.parse((await d1.prepare('SELECT raw_json FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].raw_json).manual_override_history.length,1);});
  await t.test('classification deadline and unknown receipts preserve atomicity, admission and no retry',async()=>{for(const fault of ['expired','lost','malformed']){await classSetup();const n=await native('review_snapshot',{stream_id:id(1)});if(fault==='expired')await d1.prepare('CREATE TRIGGER fixture_class_delay AFTER UPDATE ON public__stream_classification BEGIN UPDATE fixture_clock SET ms=ms+4000;END').run();if(fault==='lost')after=async q=>{if(q.includes('INSERT INTO app_correction_classification'))throw Error('lost classification');};if(fault==='malformed')mutate=(out,q)=>q.includes('INSERT INTO app_correction_classification')?[]:out;const start=calls;await fixedDate(()=>assert.rejects(native('review_classification',classArgs(n))));assert.equal(calls-start,2);if(fault==='expired')await d1.prepare('DROP TRIGGER fixture_class_delay').run();assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).all()).results[0].stream_type,fault==='expired'?'other':'gaming');assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='rows'").all()).results[0].day_used,1);}});
  await t.test('classification stays bounded with large eligible audit arrays and unrelated mappings',async()=>{const values=Array.from({length:5000},(_,i)=>i%10);await classSetup('{"manual_override":['+values.map(n=>n+'.000').join(',')+'],"manual_override_history":[['+values.join(',')+']]}');for(let n=20;n<170;n++){await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'mapping-'+n,title:'Unrelated',status:'live'},'d1');await put('stream_classification',{stream_id:id(n),...classValue,game_canonical:'unrelated-'+n,confidence:0.5,model:'fixture',raw_json:{}},'d1');}const n=await native('review_snapshot',{stream_id:id(1)}),p=await sourceCall('review_snapshot',{stream_id:id(1)});calls=bytes=reads=writes=0;const started=performance.now();const result=await fixedDate(async()=>{const nResult=await native('review_classification',classArgs(n));assert.deepEqual(nResult,await sourceCall('review_classification',classArgs(p)));return nResult;});assert.equal(result.status,'applied');assert.equal(calls,2);assert.ok(bytes<6144);assert.ok(writes<60);assert.ok(reads<75000,JSON.stringify({calls,bytes,reads,writes}));t.diagnostic(JSON.stringify({workflow:'classification with5000number duplicate history/150unrelated mappings including admission',calls,bytes,reads,writes,elapsedMs:performance.now()-started}));await classState();assert.equal((await d1.prepare('SELECT count(*) n FROM app_correction_classification').all()).results[0].n,0);});

  const eventInput=(extra={})=>({reason:'Verified team evidence',event:{id:id(852),slug:'new-team',title:'Synthetic team',event_tag:'FixtureT1',starts_at:'2026-09-29T00:30:00.123456+09:00',ends_at:null},members:[{stream_id:id(1),...emptyMember},{stream_id:id(2),...emptyMember}],...extra});
  const eventBoth=async args=>{const n=await native('review_create_event',args),p=await sourceCall('review_create_event',args);assert.deepEqual(n,p);await compare('stream_event_stream',['stream_id','event_id','added_reason','added_at']);return n;};
  await t.test('named events atomically create orphan memberships and move exact existing members without Cursor ownership',async()=>{await reset();const a=eventInput();await put('stream_event_stream',{stream_id:id(2),event_id:id(850),added_reason:'previous',added_at:'2026-09-28T15:29:59.123456Z'});a.members[1]={stream_id:id(2),expected_event_id:id(850),expected_added_reason:'previous',expected_added_at:'2026-09-29T00:29:59.123456+09:00'};a.members.reverse();assert.deepEqual(await eventBoth(a),{status:'applied',event_id:id(852),changed:2});await compare('stream_event',['id','slug','title','event_tag','detection_method','starts_at','ends_at']);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='rows'").all()).results[0].day_used,3);});
  await t.test('event preflight retains source UUID ordering, stale/scope precedence and conflict without partial moves',async()=>{for(const mode of ['scope-first','stale-first','slug','id']){await reset();const a=eventInput();if(mode==='scope-first'){await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-8*86400000)});a.members[1].expected_event_id=id(851);}if(mode==='stale-first'){a.members[0].expected_event_id=id(851);await update('stream',2,{status:'ended',actual_end_at:stamp(NOW-8*86400000)});}if(mode==='slug')a.event.slug='event-850';if(mode==='id')a.event.id=id(850);a.members.reverse();assert.equal((await eventBoth(a)).status,mode==='scope-first'?'out_of_scope':mode==='stale-first'?'stale':'conflict');assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,2);}});
  await t.test('event named contracts retain team syntax, duplicate rejection and the16-member ceiling',async()=>{await reset();for(const change of [a=>a.event.event_tag='not-a-team',a=>a.members[1].stream_id=a.members[0].stream_id,a=>a.members[1].stream_id=a.members[0].stream_id.toUpperCase(),a=>a.members=Array.from({length:17},()=>a.members[0])]){const a=eventInput();change(a);await assert.rejects(native('review_create_event',a));await assert.rejects(sourceCall('review_create_event',a));}assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,2);});
  await t.test('maximum named event attaches16 hosts within unchanged17 row-unit admission',async()=>{await reset();for(let n=3;n<=16;n++)await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'member-'+n,title:'Member',status:'live'});const a=eventInput({members:Array.from({length:16},(_,i)=>({stream_id:id(i+1),...emptyMember}))});calls=bytes=reads=writes=0;assert.equal((await eventBoth(a)).changed,16);assert.equal(calls,2);assert.ok(bytes<6144);assert.ok(reads<2000);assert.ok(writes<150);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='rows'").all()).results[0].day_used,17);t.diagnostic(JSON.stringify({workflow:'16-member named event including admission',calls,bytes,reads,writes}));});
  await t.test('late event membership races roll back parent and prior attachments in both databases',async()=>{await reset();await d1.prepare("CREATE TRIGGER fixture_event_race AFTER INSERT ON public__stream_event WHEN NEW.id='"+id(852)+"' BEGIN INSERT INTO public__stream_event_stream(stream_id,event_id,added_reason)VALUES('"+id(1)+"','"+id(850)+"','raced');END").run();await pg.exec("CREATE FUNCTION fixture_event_race()RETURNS trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO public.stream_event_stream(stream_id,event_id,added_reason)VALUES('"+id(1)+"','"+id(850)+"','raced');RETURN NEW;END$$;CREATE TRIGGER fixture_event_race AFTER INSERT ON public.stream_event FOR EACH ROW WHEN(NEW.id='"+id(852)+"') EXECUTE FUNCTION fixture_event_race()");await assert.rejects(native('review_create_event',eventInput()));await assert.rejects(sourceCall('review_create_event',eventInput()));await d1.prepare('DROP TRIGGER fixture_event_race').run();await pg.exec('DROP TRIGGER fixture_event_race ON public.stream_event;DROP FUNCTION fixture_event_race()');await compare('stream_event',['id','slug']);await compare('stream_event_stream',['stream_id','event_id']);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,2);});
  await t.test('event deadline rollback and lost acknowledgements never replay or refund independent credits',async()=>{for(const fault of ['expired','lost','malformed']){await reset();if(fault==='expired')await d1.prepare('CREATE TRIGGER fixture_event_delay AFTER INSERT ON public__stream_event BEGIN UPDATE fixture_clock SET ms=ms+4000;END').run();if(fault==='lost')after=async q=>{if(q.includes('INSERT INTO app_correction_event'))throw Error('lost event');};if(fault==='malformed')mutate=(out,q)=>q.includes('INSERT INTO app_correction_event')?[]:out;const start=calls;await assert.rejects(native('review_create_event',eventInput()));assert.equal(calls-start,2);if(fault==='expired')await d1.prepare('DROP TRIGGER fixture_event_delay').run();assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,fault==='expired'?2:3);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='rows'").all()).results[0].day_used,3);}});
  await t.test('two named event callers cannot attach the same orphan to competing parents',async()=>{await reset();const a=eventInput(),b=structuredClone(a);b.event.id=id(853);b.event.slug='other-team';const results=await Promise.all([native('review_create_event',a),native('review_create_event',b)]);assert.deepEqual(results.map(v=>v.status).sort(),['applied','stale']);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').all()).results[0].n,3);});

  const twitchSetup=async({secondary=false,handle='Guest',chipStatus='approved'}={})=>{await reset();await put('external_live_control',{id:true,enabled:true,twitch_day:'2026-09-28'});await update('external_streamer',910,secondary?{platform:'youtube',platform_channel_id:'UC'+'A'.repeat(22),platform_handle:'YouTubeGuest',secondary_platform:'twitch',secondary_channel_id:'555',secondary_handle:handle}:{platform_handle:handle});await put('stream_collaborator',{stream_id:id(1),raw_name:'Guest',...link(910,chipStatus,true),confidence:1,source:'manual:grok-review'});};
  const twitchArgs=()=>({stream_id:id(1),reason:'Verified Twitch evidence',external_streamer_id:id(910),broadcast_id:'888888',broadcaster_id:'555',handle:'guest',started_at:stamp(NOW-3600000),observed_at:stamp(NOW),expected_updated_at:null,title:'Public live title',thumbnail_url:'https://example.test/thumb.jpg'});
  const broadcast=async(extra={})=>put('external_stream',{id:id(980),external_streamer_id:id(910),platform:'twitch',platform_video_id:'888888',title:'Curated title',thumbnail_url:'https://example.test/curated.jpg',status:'ended',actual_start_at:stamp(NOW-3600000),actual_end_at:stamp(NOW-60000),detected_via_stream_id:id(2),expires_at:stamp(NOW-1),last_polled_at:stamp(NOW-60000),updated_at:'2026-09-28T15:29:50.123456Z',...extra});
  const aliasId=async(nativeSide,recordId)=>{if(recordId===null)return null;const rows=nativeSide?(await d1.prepare('SELECT external_streamer_id,platform,platform_video_id FROM public__external_stream WHERE id=?').bind(recordId).all()).results:(await pg.query('SELECT external_streamer_id,platform,platform_video_id FROM public.external_stream WHERE id=$1',[recordId])).rows;assert.equal(rows.length,1);return rows[0];};
  const samePage=async(n,p)=>{if(n.live_page&&p.live_page){assert.deepEqual(await aliasId(true,n.live_page.id),await aliasId(false,p.live_page.id));p.live_page.id=n.live_page.id;}assert.deepEqual(n,p);};
  const twitchBoth=async(extra={})=>{const ns=await native('review_snapshot',{stream_id:id(1)}),ps=await sourceCall('review_snapshot',{stream_id:id(1)}),a={...twitchArgs(),...extra};const n=await native('review_twitch_live',{...a,host_revision:ns.host_revision??'0'.repeat(32)}),p=await sourceCall('review_twitch_live',{...a,host_revision:ps.host_revision??'0'.repeat(32)});await samePage(n,p);return n;};
  const twitchSnapshot=async()=>{const a={stream_id:id(1),twitch:{external_streamer_id:id(910),broadcast_id:'888888'}},n=await native('review_snapshot',a),p=await sourceCall('review_snapshot',a);p.host_revision=n.host_revision;if(p.classification)p.classification.revision=n.classification.revision;if(n.twitch&&p.twitch){if(n.twitch.target_id){assert.deepEqual(await aliasId(true,n.twitch.target_id),await aliasId(false,p.twitch.target_id));p.twitch.target_id=n.twitch.target_id;}await samePage(n.twitch,p.twitch);}assert.deepEqual(n,p);return n.twitch;};
  const compareLive=async()=>{await compare('external_stream',['platform_video_id','external_streamer_id','title','thumbnail_url','status','actual_start_at','actual_end_at','detected_via_stream_id','expires_at','last_polled_at','updated_at']);const columns="q.external_streamer_id,q.platform,q.account_key,q.state,q.checked_at,q.next_check_at,q.wanted_until,CAST(q.revision AS TEXT) revision,CAST(q.archive_pending AS INTEGER) archive_pending,b.platform_video_id current_video";const n=(await d1.prepare('SELECT '+columns+' FROM public__external_streamer_live_state q LEFT JOIN public__external_stream b ON b.id=q.current_stream_id ORDER BY 1,2').all()).results,p=(await pg.query('SELECT '+columns+' FROM public.external_streamer_live_state q LEFT JOIN public.external_stream b ON b.id=q.current_stream_id ORDER BY 1,2')).rows;assert.deepEqual(n,p);const nLinks=(await d1.prepare('SELECT s.raw_name,b.platform_video_id FROM public__stream_collaborator s LEFT JOIN public__external_stream b ON b.id=s.external_twitch_stream_id ORDER BY 1').all()).results,pLinks=(await pg.query('SELECT s.raw_name,b.platform_video_id FROM public.stream_collaborator s LEFT JOIN public.external_stream b ON b.id=s.external_twitch_stream_id ORDER BY 1')).rows;assert.deepEqual(nLinks,pLinks);};
  await t.test('named Twitch publication preserves primary-slot snapshot, destination and trusted shared-state effects',async()=>{await twitchSetup();const before=await twitchSnapshot();assert.equal(before.broadcaster_id,'555');assert.equal(before.live_page,null);const result=await twitchBoth();assert.equal(result.status,'applied');assert.equal(result.live_page.watch_path,'/watch/twitch/888888');await twitchSnapshot();await compareLive();});
  await t.test('a replacement named broadcast preserves the prior worker-known pending archive',async()=>{await twitchSetup();await twitchBoth();await d1.prepare("UPDATE public__external_streamer_live_state SET broadcast_id='888888',archive_pending=1").run();await pg.exec("UPDATE public.external_streamer_live_state SET broadcast_id='888888',archive_pending=true");assert.equal((await twitchBoth({broadcast_id:'999999',started_at:stamp(NOW-1800000)})).status,'applied');await compareLive();const n=JSON.parse((await d1.prepare('SELECT pending_archives FROM public__external_streamer_live_state').all()).results[0].pending_archives),p=(await pg.query('SELECT pending_archives FROM public.external_streamer_live_state')).rows[0].pending_archives;assert.equal(n.length,1);assert.equal(p.length,1);assert.deepEqual(await aliasId(true,n[0].streamId),await aliasId(false,p[0].streamId));assert.equal(n[0].broadcastId,'888888');assert.equal(p[0].broadcastId,n[0].broadcastId);assert.equal(normalize(p[0].expiresAt),n[0].expiresAt);});
  await t.test('secondary Twitch slot and exact target revision update retain curated metadata and provenance',async()=>{await twitchSetup({secondary:true});await broadcast();const before=await twitchSnapshot();assert.equal(before.expected_updated_at,'2026-09-28T15:29:50.123456Z');assert.equal((await twitchBoth({expected_updated_at:'2026-09-29T00:29:50.123456+09:00'})).status,'applied');await compareLive();const row=(await d1.prepare('SELECT title,thumbnail_url,detected_via_stream_id FROM public__external_stream WHERE id=?').bind(id(980)).all()).results[0];assert.deepEqual(row,{title:'Curated title',thumbnail_url:'https://example.test/curated.jpg',detected_via_stream_id:id(2)});});
  await t.test('Twitch evidence uses exact inclusive5m observation and exclusive36h start bounds',async()=>{for(const [extra,status]of [[{observed_at:stamp(NOW-300000)},'applied'],[{observed_at:'2026-09-28T15:24:59.999999Z'},'invalid_live_evidence'],[{observed_at:'2026-09-28T15:30:00.000001Z'},'invalid_live_evidence'],[{started_at:stamp(NOW-36*3600000)},'invalid_live_evidence'],[{started_at:'2026-09-27T03:30:00.000001Z'},'applied'],[{started_at:stamp(NOW+1)},'invalid_live_evidence']]){await twitchSetup();assert.equal((await twitchBoth(extra)).status,status);await compareLive();}});
  await t.test('Twitch scope and exact identity gates prevent unsupported publication',async()=>{for(const mode of ['unapproved','missing-chip','wrong-broadcaster','wrong-handle','hidden-host']){await twitchSetup();const extra={};if(mode==='unapproved')await update('external_streamer',910,{review_status:'pending'});if(mode==='missing-chip'){await d1.prepare('DELETE FROM public__stream_collaborator').run();await pg.exec('DELETE FROM public.stream_collaborator');}if(mode==='wrong-broadcaster')extra.broadcaster_id='999';if(mode==='wrong-handle')extra.handle='other';if(mode==='hidden-host')await update('stream',1,{is_hidden:true});assert.equal((await twitchBoth(extra)).status,mode==='hidden-host'?'out_of_scope':'stale_or_ineligible');await compareLive();}await twitchSetup({chipStatus:'rejected'});assert.equal((await twitchBoth()).status,'applied');await compareLive();});
  await t.test('an existing current VOD destination is reused without a broadcast-ID twin',async()=>{await twitchSetup();await broadcast({platform_video_id:'777777',status:'live',actual_end_at:null,actual_start_at:stamp(NOW-3600000),expires_at:stamp(NOW+3600000)});const result=await twitchBoth();assert.equal(result.status,'unchanged');assert.equal(result.live_page.platform_video_id,'777777');assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').all()).results[0].n,1);await twitchSnapshot();await compareLive();});
  await t.test('later observations, wrong target revision and conflicting ownership/start do not overwrite newer evidence',async()=>{for(const mode of ['newer','revision','no-revision','owner','start']){await twitchSetup();if(mode==='owner')await put('external_streamer',{id:id(911),raw_name:'Other person',review_status:'approved',platform:'twitch',platform_channel_id:'556',platform_handle:'other',aliases:[]});await broadcast(mode==='owner'?{external_streamer_id:id(911)}:mode==='start'?{actual_start_at:stamp(NOW-7200000)}:mode==='newer'?{last_polled_at:stamp(NOW+1)}:{});const expected_updated_at=mode==='revision'?'2026-09-28T15:29:50.123455Z':mode==='no-revision'?null:'2026-09-28T15:29:50.123456Z';assert.equal((await twitchBoth({expected_updated_at})).status,'stale_or_ineligible');await compareLive();}});
  await t.test('Twitch fallback retains source JS millisecond comparison separately from SQL microsecond rounding',async()=>{for(const fraction of ['123789','1239996']){await twitchSetup();await broadcast({platform_video_id:'777777',status:'live',actual_end_at:null,actual_start_at:'2026-09-28T15:29:59.123456Z',expires_at:stamp(NOW+3600000)});await broadcast({id:id(981),platform_video_id:'666666',last_polled_at:stamp(NOW+1)});const result=await twitchBoth({started_at:'2026-09-28T15:29:59.'+fraction+'Z'});assert.equal(result.status,'unchanged');assert.equal(result.live_page.platform_video_id,'777777');await compareLive();}});
  await t.test('Twitch PostgreSQL slot folding and JS final identity check keep their distinct Unicode semantics',async()=>{await twitchSetup({handle:'Kane'});assert.equal((await twitchBoth({handle:'kane'})).status,'applied');await compareLive();await twitchSetup({handle:'İane'});const ns=await native('review_snapshot',{stream_id:id(1)}),ps=await sourceCall('review_snapshot',{stream_id:id(1)}),a={...twitchArgs(),handle:'iane'};await assert.rejects(native('review_twitch_live',{...a,host_revision:ns.host_revision}));await assert.rejects(sourceCall('review_twitch_live',{...a,host_revision:ps.host_revision}));await compareLive();assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').all()).results[0].n,0);});
  await t.test('identity or host changes caused during publication roll back direct and derived effects',async()=>{for(const fault of ['identity','host']){await twitchSetup();const nSql=fault==='identity'?"UPDATE public__external_streamer SET platform_handle='changed' WHERE id=NEW.external_streamer_id;":"UPDATE public__stream SET title='changed' WHERE id=NEW.detected_via_stream_id;",pSql=nSql.replaceAll('public__','public.');await d1.prepare('CREATE TRIGGER fixture_twitch_race AFTER INSERT ON public__external_stream BEGIN '+nSql+'END').run();await pg.exec('CREATE FUNCTION fixture_twitch_race()RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$BEGIN '+pSql+'RETURN NEW;END$$;CREATE TRIGGER fixture_twitch_race AFTER INSERT ON public.external_stream FOR EACH ROW EXECUTE FUNCTION fixture_twitch_race()');const ns=await native('review_snapshot',{stream_id:id(1)}),ps=await sourceCall('review_snapshot',{stream_id:id(1)}),a=twitchArgs();await assert.rejects(native('review_twitch_live',{...a,host_revision:ns.host_revision}));await assert.rejects(sourceCall('review_twitch_live',{...a,host_revision:ps.host_revision}));await d1.prepare('DROP TRIGGER fixture_twitch_race').run();await pg.exec('DROP TRIGGER fixture_twitch_race ON public.external_stream;DROP FUNCTION fixture_twitch_race()');await compareLive();assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').all()).results[0].n,0);}});
  await t.test('Twitch deadline and unknown receipts preserve atomicity, committed credits and no replay',async()=>{for(const fault of ['expired','lost','malformed']){await twitchSetup();const snap=await native('review_snapshot',{stream_id:id(1)});if(fault==='expired')await d1.prepare('CREATE TRIGGER fixture_twitch_delay AFTER INSERT ON public__external_stream BEGIN UPDATE fixture_clock SET ms=ms+4000;END').run();if(fault==='lost')after=async q=>{if(q.includes('INSERT INTO app_correction_twitch'))throw Error('lost Twitch receipt');};if(fault==='malformed')mutate=(out,q)=>q.includes('INSERT INTO app_correction_twitch')?[]:out;const start=calls;await assert.rejects(native('review_twitch_live',{...twitchArgs(),host_revision:snap.host_revision}));assert.equal(calls-start,2);if(fault==='expired')await d1.prepare('DROP TRIGGER fixture_twitch_delay').run();assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_stream').all()).results[0].n,fault==='expired'?0:1);assert.equal((await d1.prepare("SELECT day_used FROM public__grok_correction_budget WHERE bucket='rows'").all()).results[0].day_used,1);}});
  await t.test('one admitted Twitch publication is bounded and leaves no persistent command row',async()=>{await twitchSetup();for(let n=1000;n<1100;n++)await put('external_streamer',{id:id(n),raw_name:'Unrelated'+n,review_status:'approved',platform:'twitch',platform_channel_id:String(n),platform_handle:'unrelated'+n,aliases:[]});const snap=await native('review_snapshot',{stream_id:id(1)});calls=bytes=reads=writes=0;const result=await native('review_twitch_live',{...twitchArgs(),host_revision:snap.host_revision});assert.equal(result.status,'applied');assert.equal(calls,2);assert.ok(bytes<6144);assert.ok(reads<200);assert.ok(writes<100);assert.equal((await d1.prepare('SELECT count(*) n FROM app_correction_twitch').all()).results[0].n,0);t.diagnostic(JSON.stringify({workflow:'named Twitch publication with live-state effects and admission',calls,bytes,reads,writes}));});

  await t.test('one indexed snapshot plus admission has bounded bytes and no snapshot writes',async()=>{await reset();for(let n=10;n<160;n++)await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'unrelated-'+n,title:'Unrelated',status:'live'},'d1');calls=bytes=reads=writes=0;await snapshot();assert.equal(calls,2);assert.ok(bytes<6144);assert.ok(reads<120);assert.equal(writes,6,'only the independent snapshot admission writes');t.diagnostic(JSON.stringify({workflow:'named snapshot including admission',calls,bytes,reads,writes}));const s=await native('review_snapshot',{stream_id:id(1)});calls=bytes=reads=writes=0;await native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',raw_name:'Guest',expected:null,value:link(901)});assert.equal(calls,2);assert.ok(bytes<6144);assert.ok(reads<180);assert.ok(writes<35);t.diagnostic(JSON.stringify({workflow:'named collaborator including admission',calls,bytes,reads,writes}));assert.equal((await d1.prepare('SELECT count(*) n FROM app_correction_tool').all()).results[0].n,0);});

  // Actual authenticated HTTP boundary, the named native store and real workerd
  // share the same fixture; neither PostgreSQL connections nor provider HTTP can
  // be substituted for a missing native operation.
  const httpToken='local-fixture-'.repeat(4);
  const rpc=(name,args={})=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  const endpoint=async(options={})=>{
    // The inert factory captures its default Date.now callback. Keep the denial
    // cache on the same fixture clock as SQL/HTTP; otherwise this test starts
    // missing its cache as soon as the wall clock passes the saved reset date.
    const wallNow=Date.now;let selected;
    try{Date.now=()=>NOW;selected=runtime.createNativeReviewStore(binding,{discovery:{enabled:false},mode:'write'});}
    finally{Date.now=wallNow;}
    let closed=false;
    const handler=runtime.createCorrectionHandler(options===null?undefined:{token:httpToken,store:{call:selected.call,close:async()=>{closed=true;await selected.close();}},now:()=>NOW,...options});
    const server=http.createServer(handler.handle);
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const request=(body,options={})=>fetch(`http://127.0.0.1:${server.address().port}/mcp/corrections`,{
      method:options.method??'POST',headers:{authorization:`Bearer ${httpToken}`,'content-type':'application/json',accept:'application/json, text/event-stream',...options.headers},
      ...(options.method==='GET'?{}:{body:options.raw??JSON.stringify(body)})});
    return {request,async call(name,args){const response=await request(rpc(name,args));assert.equal(response.status,200);return response.json();},
      async close(){await new Promise(resolve=>server.close(resolve));await handler.close();},get closed(){return closed;}};
  };
  const value=message=>{assert.equal(message.error,undefined);assert.notEqual(message.result?.isError,true);return JSON.parse(message.result.content[0].text);};
  // Stream hide/restore and event metadata (owner, Oct 10: close the gap with
  // the old stream-health and Cursor automation). Hides are reversible: the
  // app_review_hide ledger records each one; hidden_reason stays within the
  // stream table's CHECK (upstream_gone, or NULL as the old stream-health hides).
  await t.test('hide: a scheduled or recently ended stream, against its host revision, capped per day; live streams refused',async()=>{
   await reset();await update('stream',1,{status:'scheduled',actual_start_at:null,scheduled_start_at:stamp(NOW+3600000)});
   const s=await native('review_snapshot',{stream_id:id(1)});
   const hide=(extra={})=>native('review_hide_stream',{stream_id:id(1),host_revision:s.host_revision,reason:'YouTube reports the video private',hidden_reason:'upstream_gone',...extra});
   assert.deepEqual(await hide({host_revision:'0'.repeat(32)}),{status:'stale',changed:0});
   assert.deepEqual(await hide(),{status:'applied',changed:1});
   assert.deepEqual((await d1.prepare('SELECT is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(1)).all()).results,[{is_hidden:1,hidden_reason:'upstream_gone'}]);
   assert.deepEqual((await d1.prepare('SELECT reason,restored_at FROM app_review_hide WHERE stream_id=?').bind(id(1)).all()).results,[{reason:'upstream_gone',restored_at:null}]);
   assert.deepEqual(await hide(),{status:'out_of_scope',changed:0});
   const live=await native('review_snapshot',{stream_id:id(2)});
   assert.deepEqual(await native('review_hide_stream',{stream_id:id(2),host_revision:live.host_revision,reason:'fixture',hidden_reason:'duplicate_stream'}),{status:'live_stream',changed:0});
   for(let n=3;n<=8;n++)await put('stream',{id:id(n),channel_id:id(900),platform:'youtube',platform_video_id:'fixture-'+n,title:'Synthetic',status:'ended',actual_start_at:stamp(NOW-7200000),actual_end_at:stamp(NOW-3600000)});
   const results=[];for(let n=3;n<=8;n++){const h=await native('review_snapshot',{stream_id:id(n)});results.push((await native('review_hide_stream',{stream_id:id(n),host_revision:h.host_revision,reason:'fixture',hidden_reason:'duplicate_stream'})).status);}
   assert.deepEqual(results,['applied','applied','applied','applied','applied','hide_limit']);
  });
  await t.test('restore: only a hide this ledger recorded, unhidden as manual_unhide',async()=>{
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});await update('stream',2,{status:'ended',actual_end_at:stamp(NOW-3600000),is_hidden:true,hidden_reason:'upstream_gone'});
   const s=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await native('review_hide_stream',{stream_id:id(1),host_revision:s.host_revision,reason:'Same video listed twice',hidden_reason:'duplicate_stream'})).status,'applied');
   assert.deepEqual((await d1.prepare('SELECT is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(1)).all()).results,[{is_hidden:1,hidden_reason:null}]);
   assert.deepEqual(await native('review_restore_stream',{stream_id:id(2),reason:'fixture'}),{status:'not_reviewer_hidden',changed:0});
   assert.deepEqual(await native('review_restore_stream',{stream_id:id(1),reason:'Duplicate check was wrong'}),{status:'applied',changed:1});
   assert.deepEqual((await d1.prepare('SELECT is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(1)).all()).results,[{is_hidden:0,hidden_reason:'manual_unhide'}]);
   assert.equal((await d1.prepare('SELECT count(*) n FROM app_review_hide WHERE stream_id=? AND restored_at IS NOT NULL').bind(id(1)).all()).results[0].n,1);
   assert.deepEqual(await native('review_restore_stream',{stream_id:id(1),reason:'fixture'}),{status:'not_reviewer_hidden',changed:0});
   // A pipeline that re-hides the stream for its own reason takes it over: restore refuses.
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});
   const again=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await native('review_hide_stream',{stream_id:id(1),host_revision:again.host_revision,reason:'Same video listed twice',hidden_reason:'duplicate_stream'})).status,'applied');
   await d1.prepare("UPDATE public__stream SET hidden_reason='upstream_gone' WHERE id=?").bind(id(1)).run();
   assert.deepEqual(await native('review_restore_stream',{stream_id:id(1),reason:'fixture'}),{status:'not_reviewer_hidden',changed:0});
   assert.deepEqual((await d1.prepare('SELECT is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(1)).all()).results,[{is_hidden:1,hidden_reason:'upstream_gone'}]);
   // GPT-6 Pro round 1 (#1472): a pipeline recovery and a later pipeline hide with
   // the same marker end the reviewer's ownership; restore never undoes it.
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});
   const own=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await native('review_hide_stream',{stream_id:id(1),host_revision:own.host_revision,reason:'YouTube reports the video private',hidden_reason:'upstream_gone'})).status,'applied');
   await d1.prepare('UPDATE public__stream SET is_hidden=0,hidden_reason=NULL WHERE id=?').bind(id(1)).run();
   await d1.prepare("UPDATE public__stream SET is_hidden=1,hidden_reason='upstream_gone' WHERE id=?").bind(id(1)).run();
   assert.deepEqual(await native('review_restore_stream',{stream_id:id(1),reason:'fixture'}),{status:'not_reviewer_hidden',changed:0});
   assert.deepEqual((await d1.prepare('SELECT is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(1)).all()).results,[{is_hidden:1,hidden_reason:'upstream_gone'}]);
  });
  await t.test('hide: repeated hide/restore cycles of one stream still count toward the daily limit',async()=>{
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});
   const results=[];
   for(let n=0;n<7;n++){
    const s=await native('review_snapshot',{stream_id:id(1)});
    results.push((await native('review_hide_stream',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',hidden_reason:'duplicate_stream'})).status);
    if(n<6)assert.equal((await native('review_restore_stream',{stream_id:id(1),reason:'fixture'})).status,'applied');
   }
   assert.deepEqual(results,['applied','applied','applied','applied','applied','applied','hide_limit']);
  });
  await t.test('hide: a stream that ages out of scope inside the batch is a known out_of_scope, and the shared writer stays available',async()=>{
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-7*86400000+500)});
   const s=await native('review_snapshot',{stream_id:id(1)});
   // The database clock advances between the hide batch's first statement and its update, inside one transaction.
   const bump=d1.prepare('UPDATE fixture_clock SET ms=ms+1000');
   const aging={prepare:binding.prepare,batch:async statements=>{
    if(!statements.some(x=>/UPDATE public__stream SET is_hidden=1/.test(texts.get(x)??'')))return binding.batch(statements);
    const out=await d1.batch([raw.get(statements[0]),bump,...statements.slice(1).map(x=>raw.get(x))]);out.splice(1,1);return out;}};
   const dispatch=runtime.createCorrectionDispatch(runtime.createNativeReviewStore(aging,{mode:'write'}));
   assert.deepEqual(await dispatch.call('review_hide_stream',{stream_id:id(1),host_revision:s.host_revision,reason:'fixture',hidden_reason:'upstream_gone'}),{status:'out_of_scope',changed:0});
   assert.equal((await d1.prepare('SELECT is_hidden FROM public__stream WHERE id=?').bind(id(1)).first()).is_hidden,0);
   await update('stream',1,{status:'live',actual_end_at:null});
   const fresh=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:fresh.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  // Event metadata: a snapshot revision guards the edit (GPT-6 Pro round 1, #1472):
  // stored text is never echoed back by the caller, never normalized, and never
  // bounded by the HTTP request size.
  await t.test('event metadata: a snapshot revision guards the description and banner flag',async()=>{
   await reset();
   const snap=()=>native('review_event_snapshot',{event_id:id(850)});
   const edit=(expected_revision,value)=>native('review_event_metadata',{event_id:id(850),reason:'Curated from the official announcement',expected_revision,value});
   const curated={description:{en:'VSPO! team cup, day 1',ja:'ぶいすぽっ！チーム杯 1日目'},banner_hidden:false};
   const s0=await snap();assert.equal(s0.status,'found');assert.match(s0.revision,/^[a-f0-9]{32}$/);assert.equal(s0.banner_hidden,false);assert.deepEqual(s0.locales,{});
   assert.deepEqual(await edit(s0.revision,curated),{status:'applied',changed:1});
   assert.deepEqual(await edit(s0.revision,curated),{status:'stale',changed:0});
   const s1=await snap();assert.notEqual(s1.revision,s0.revision);assert.deepEqual(s1.locales,{en:[...curated.description.en].length,ja:[...curated.description.ja].length});
   assert.deepEqual(await edit(s1.revision,curated),{status:'unchanged',changed:0});
   assert.deepEqual(await edit(s1.revision,{...curated,banner_hidden:true}),{status:'applied',changed:1});
   assert.deepEqual((await d1.prepare('SELECT json(description) description,banner_hidden FROM public__stream_event WHERE id=?').bind(id(850)).all()).results,[{description:JSON.stringify(curated.description),banner_hidden:1}]);
   // Stored text written elsewhere (whitespace, key order) is matched exactly as stored.
   await d1.prepare('UPDATE public__stream_event SET description=? WHERE id=?').bind(JSON.stringify({ja:'  大会 1日目\n',en:' Tournament day one\n'}),id(850)).run();
   const s2=await snap();assert.equal((await edit(s2.revision,{...curated,banner_hidden:false})).status,'applied');
   assert.deepEqual(await native('review_event_snapshot',{event_id:id(999)}),{status:'missing_event'});
   // Locale lengths count the whole decoded value, including NULs written elsewhere (round 3).
   await d1.prepare('UPDATE public__stream_event SET description=? WHERE id=?').bind(JSON.stringify({en:'a\u0000bc',ja:'\u0000'+'x'.repeat(70000),'zh-Hans':'a\\u0000b','zh-Hant':'😀x'}),id(850)).run();
   assert.deepEqual((await snap()).locales,{en:4,ja:70001,'zh-Hans':8,'zh-Hant':2});
   assert.deepEqual(await native('review_event_metadata',{event_id:id(999),reason:'fixture',expected_revision:'0'.repeat(32),value:curated}),{status:'missing_event',changed:0});
   // Any other writer's change to the description or banner makes the revision stale.
   const s4=await snap();await d1.prepare('UPDATE public__stream_event SET description=? WHERE id=?').bind(JSON.stringify({en:'Changed elsewhere'}),id(850)).run();
   assert.notEqual((await snap()).revision,s4.revision);
   assert.deepEqual(await edit(s4.revision,curated),{status:'stale',changed:0});
   assert.equal((await d1.prepare('SELECT description FROM public__stream_event WHERE id=?').bind(id(850)).first()).description,JSON.stringify({en:'Changed elsewhere'}));
   // Descriptions are shown on the site: plain text only, never links, short links, bare domains or markup.
   await reset();const s3=await snap();
   for(const text of ['See https://evil.example/now','Visit www.evil.example','[click](https://x.example)','<script>alert(1)</script>','join discord.gg/abc','See t.co/abc','More info: vspodex.app/events','discord.gg','Mirror at example.com','友達 bit.ly/x','More info at nasa.gov','Join mit.edu/event','Results on example.co.jp','See xn--q9jyb4c.com','詳細は 例え.みんな','Mr.Smith presents','Visit example.भारत','Visit example.சிங்கப்பூர்','Bad\ud800text','NUL\u0000text'])
    assert.deepEqual(await edit(s3.revision,{description:{en:text},banner_hidden:false}),{status:'invalid_description',changed:0},JSON.stringify(text));
   // Ordinary punctuation stays allowed.
   assert.equal((await edit(s3.revision,{description:{en:'Vol.2 of the cup, e.g. No.1 vs Mr. Smith at 3 p.m. JST in the U.S. and ver.2.0',ja:'第2回 大会。3:00～'},banner_hidden:false})).status,'applied');
   const cap=await native('review_capabilities',{});assert.equal(cap.event_metadata,true);assert.equal(cap.hide_streams,true);
  });
  await t.test('event metadata: a stored description far larger than any receipt still gets a revision and definite outcomes, and the shared writer stays available',async()=>{
   await reset();
   const big=Object.fromEntries(['en','ja','zh-Hans','zh-Hant'].map((k,i)=>[k,'告知'.repeat(1500)+i]));
   await d1.prepare('UPDATE public__stream_event SET description=? WHERE id=?').bind(JSON.stringify({ja:big.ja,en:big.en,'zh-Hant':big['zh-Hant'],'zh-Hans':big['zh-Hans']}),id(850)).run();
   const dispatch=runtime.createCorrectionDispatch(store);
   const curated={description:{en:'VSPO! team cup, day 1',ja:'ぶいすぽっ！チーム杯 1日目'},banner_hidden:false};
   const s=await dispatch.call('review_event_snapshot',{event_id:id(850)});assert.equal(s.status,'found');assert.equal(s.locales.ja,3001);
   const edit=expected_revision=>dispatch.call('review_event_metadata',{event_id:id(850),reason:'Curated from the official announcement',expected_revision,value:curated});
   assert.deepEqual(await edit('f'.repeat(32)),{status:'stale',changed:0});
   assert.deepEqual(await edit(s.revision),{status:'applied',changed:1});
   assert.equal((await d1.prepare('SELECT description FROM public__stream_event WHERE id=?').bind(id(850)).first()).description,JSON.stringify(curated.description));
   // GPT-6 Pro round 2 (#1472): no stored text ever crosses a receipt. A very
   // large value, and one the json_valid CHECK accepts but that expands six-fold
   // when serialized (a JSON prefix followed by NULs), still get definite outcomes.
   for(const stored of [JSON.stringify({en:'x'.repeat(70000)}),'{}'+'\u0000'.repeat(65534)]){
    await d1.prepare('UPDATE public__stream_event SET description=? WHERE id=?').bind(stored,id(850)).run();
    const current=await dispatch.call('review_event_snapshot',{event_id:id(850)});
    assert.equal(current.status,'found');assert.match(current.revision,/^[a-f0-9]{32}$/);
    assert.deepEqual(await edit(current.revision),{status:'applied',changed:1});
   }
   const snap=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:snap.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  // Provider tools reserve each Twitch lookup and alert durably before any
  // outbound call, so restarts never reset the bounds (round 1, #1472).
  await t.test('provider reservations: durable alert dedupe and daily bound, hourly lookup bound',async()=>{
   await reset();
   const reserve=r=>runtime.reserveD1ReviewProviderUse(binding,r),at=ms=>d1.prepare('UPDATE fixture_clock SET ms=?').bind(ms).run();
   assert.deepEqual(await reserve({kind:'alert',key:'writer-unknown'}),{status:'reserved'});
   assert.deepEqual(await reserve({kind:'alert',key:'writer-unknown'}),{status:'duplicate'});
   for(let n=1;n<12;n++)assert.deepEqual(await reserve({kind:'alert',key:'k'+n}),{status:'reserved'});
   assert.deepEqual(await reserve({kind:'alert',key:'k12'}),{status:'limit'});
   await at(NOW+6*3600000+1000);assert.deepEqual(await reserve({kind:'alert',key:'writer-unknown'}),{status:'limit'});
   await at(NOW+9*3600000);assert.deepEqual(await reserve({kind:'alert',key:'writer-unknown'}),{status:'reserved'});
   await at(NOW);
   for(let n=0;n<30;n++)assert.deepEqual(await reserve({kind:'lookup',key:'guest'}),{status:'reserved'});
   assert.deepEqual(await reserve({kind:'lookup',key:'other'}),{status:'limit'});
   await at(NOW+3600000+1000);assert.deepEqual(await reserve({kind:'lookup',key:'other'}),{status:'reserved'});
   await assert.rejects(reserve({kind:'other',key:'x'}));
  });
  // External identity review (owner, Oct 10: the old Cursor reviewers created,
  // approved and edited identities; nothing could after the D1 cutover).
  const profile=(extra={})=>({display_name:'NewGuest',aliases:['ニューゲスト'],platform_handle:'newguest',platform_channel_id:'777',secondary_platform:null,secondary_handle:null,secondary_channel_id:null,...extra});
  const identity=args=>native('review_external_identity',{reason:'Verified X profile and Twitch channel',...args});
  const guestProfile={display_name:null,aliases:[],platform_handle:null,platform_channel_id:'555',secondary_platform:null,secondary_handle:null,secondary_channel_id:null};
  await t.test('external identities: create verified, refuse duplicates (even rejected) and roster accounts',async()=>{
   await reset();
   const made=await identity({action:'create',platform:'twitch',value:profile()});
   assert.equal(made.status,'applied');assert.equal(made.changed,1);assert.equal(made.review_status,'approved');assert.match(made.external_streamer_id,/^[a-f0-9-]{36}$/);
   assert.deepEqual((await d1.prepare('SELECT raw_name,display_name,platform,platform_handle,platform_channel_id,channel_url,review_status,aliases FROM public__external_streamer WHERE id=?').bind(made.external_streamer_id).all()).results,[{raw_name:'NewGuest',display_name:'NewGuest',platform:'twitch',platform_handle:'newguest',platform_channel_id:'777',channel_url:'https://www.twitch.tv/newguest',review_status:'approved',aliases:'["ニューゲスト"]'}]);
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({display_name:'Other',platform_handle:'other',platform_channel_id:'555'})}),{status:'duplicate_identity',changed:0,external_streamer_id:id(910),review_status:null});
   await update('external_streamer',910,{review_status:'rejected'});
   assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'Again',platform_handle:'again',platform_channel_id:'555'})})).status,'duplicate_identity');
   await d1.prepare("INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id,platform_handle,discovered_at,poll_interval_seconds)VALUES(?,?,'twitch','999','rosterhandle','2026-09-28T00:00:00.000000Z',300)").bind(id(960),id(900)).run();
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({display_name:'Roster',platform_handle:'RosterHandle',platform_channel_id:null})}),{status:'roster_identity',changed:0,external_streamer_id:null,review_status:null});
  });
  await t.test('external identities: approve or reject only pending ones, with an impact limit on approval',async()=>{
   await reset();
   for(const n of [911,912,913])await put('external_streamer',{id:id(n),raw_name:'Pending'+n,review_status:'pending',platform:'youtube',platform_channel_id:'UC'+String(n).padStart(22,'0'),aliases:[]});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(911)}),{status:'applied',changed:1,external_streamer_id:id(911),review_status:'approved'});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(911)}),{status:'not_pending',changed:0,external_streamer_id:id(911),review_status:'approved'});
   assert.deepEqual(await identity({action:'reject',external_streamer_id:id(912)}),{status:'applied',changed:1,external_streamer_id:id(912),review_status:'rejected'});
   assert.deepEqual(await identity({action:'reject',external_streamer_id:id(999)}),{status:'missing_identity',changed:0,external_streamer_id:id(999),review_status:null});
   for(let n=0;n<17;n++)await put('stream_collaborator',{stream_id:id(1),raw_name:'Chip'+n,external_streamer_id:id(913),confidence:0.5,review_status:'pending',source:'llm'});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(913)}),{status:'impact_overflow',changed:0,external_streamer_id:id(913),review_status:'pending'});
   assert.equal((await identity({action:'reject',external_streamer_id:id(913)})).status,'applied');
  });
  await t.test('external identities: an approval with expected_account applies only while that account is unchanged',async()=>{
   await reset();
   for(const n of [914,915])await put('external_streamer',{id:id(n),raw_name:'Pending'+n,review_status:'pending',platform:'twitch',platform_handle:'guest'+n,platform_channel_id:null,aliases:[]});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(914),expected_account:{platform_handle:'guest914',platform_channel_id:null}}),{status:'applied',changed:1,external_streamer_id:id(914),review_status:'approved'});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(915),expected_account:{platform_handle:'someone_else',platform_channel_id:null}}),{status:'stale',changed:0,external_streamer_id:id(915),review_status:'pending'});
   assert.equal((await d1.prepare('SELECT review_status FROM public__external_streamer WHERE id=?').bind(id(915)).first()).review_status,'pending');
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(915),expected_account:{platform_handle:'guest915',platform_channel_id:'1'}}),{status:'stale',changed:0,external_streamer_id:id(915),review_status:'pending'});
   // Only an approval can carry an expected account.
   await assert.rejects(identity({action:'reject',external_streamer_id:id(915),expected_account:{platform_handle:'guest915',platform_channel_id:null}}));
  });
  await t.test('external identities: an approval checked against an account needs no secondary account, and a chip that is not rejected',async()=>{
   await reset();
   // A secondary account was never part of what the approval checked: refused (round 3 of #1486).
   await put('external_streamer',{id:id(917),raw_name:'Pending917',review_status:'pending',platform:'twitch',platform_handle:'guest917',platform_channel_id:null,secondary_platform:'youtube',secondary_handle:'other917',secondary_channel_id:null,aliases:[]});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(917),expected_account:{platform_handle:'guest917',platform_channel_id:null}}),{status:'stale',changed:0,external_streamer_id:id(917),review_status:'pending'});
   // A chip rejected after the check no longer authorizes approving its identity.
   await put('external_streamer',{id:id(918),raw_name:'Pending918',review_status:'pending',platform:'twitch',platform_handle:'guest918',platform_channel_id:null,aliases:[]});
   await put('stream_collaborator',{stream_id:id(1),raw_name:'Chip918',external_streamer_id:id(918),confidence:0.5,review_status:'rejected',source:'llm'});
   const rejected=(await native('review_snapshot',{stream_id:id(1)})).host_revision;
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(918),expected_account:{platform_handle:'guest918',platform_channel_id:null},expected_stream:{stream_id:id(1),host_revision:rejected,raw_name:'Chip918'}}),{status:'stale',changed:0,external_streamer_id:id(918),review_status:'pending'});
   await d1.prepare("UPDATE public__stream_collaborator SET review_status='pending' WHERE raw_name='Chip918'").run();
   const pending=(await native('review_snapshot',{stream_id:id(1)})).host_revision;
   assert.equal((await identity({action:'approve',external_streamer_id:id(918),expected_account:{platform_handle:'guest918',platform_channel_id:null},expected_stream:{stream_id:id(1),host_revision:pending,raw_name:'Chip918'}})).status,'applied');
  });
  await t.test('external identities: expected_stream makes create and approve atomic with the reviewed stream and chip',async()=>{
   await reset();
   const {host_revision}=await native('review_snapshot',{stream_id:id(1)});
   // Create: refused as stale once the stream's host revision moved; applied while it holds.
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({platform_handle:'fresh_a',platform_channel_id:null}),expected_stream:{stream_id:id(1),host_revision:'f'.repeat(32)}}),{status:'stale',changed:0,external_streamer_id:null,review_status:null});
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__external_streamer WHERE platform_handle='fresh_a'").first()).n,0);
   assert.equal((await identity({action:'create',platform:'twitch',value:profile({platform_handle:'fresh_b',platform_channel_id:null}),expected_stream:{stream_id:id(1),host_revision}})).status,'applied');
   // Approve: only while the identity is still on that chip of that stream, at that host revision.
   await put('external_streamer',{id:id(916),raw_name:'Pending916',review_status:'pending',platform:'twitch',platform_handle:'guest916',platform_channel_id:null,aliases:[]});
   await put('stream_collaborator',{stream_id:id(1),raw_name:'Chip916',external_streamer_id:id(916),confidence:0.5,review_status:'pending',source:'llm'});
   const account={platform_handle:'guest916',platform_channel_id:null};
   for(const expected_stream of[{stream_id:id(1),host_revision:'f'.repeat(32),raw_name:'Chip916'},{stream_id:id(1),host_revision,raw_name:'Other chip'}])
    assert.deepEqual(await identity({action:'approve',external_streamer_id:id(916),expected_account:account,expected_stream}),{status:'stale',changed:0,external_streamer_id:id(916),review_status:'pending'});
   assert.deepEqual(await identity({action:'approve',external_streamer_id:id(916),expected_account:account,expected_stream:{stream_id:id(1),host_revision,raw_name:'Chip916'}}),{status:'applied',changed:1,external_streamer_id:id(916),review_status:'approved'});
   // A stream outside the corrections scope (here hidden) refuses the write even at its current revision.
   await update('stream',1,{is_hidden:true});
   const hidden=(await d1.prepare('SELECT host_revision FROM app_correction_revision WHERE stream_id=?').bind(id(1)).first()).host_revision;
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({platform_handle:'fresh_d',platform_channel_id:null}),expected_stream:{stream_id:id(1),host_revision:hidden}}),{status:'stale',changed:0,external_streamer_id:null,review_status:null});
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__external_streamer WHERE platform_handle='fresh_d'").first()).n,0);
   await update('stream',1,{is_hidden:false});
   // A rejection takes no expected_stream; a create's expected_stream names no chip.
   await assert.rejects(identity({action:'reject',external_streamer_id:id(916),expected_stream:{stream_id:id(1),host_revision}}));
   await assert.rejects(identity({action:'create',platform:'twitch',value:profile({platform_handle:'fresh_c',platform_channel_id:null}),expected_stream:{stream_id:id(1),host_revision,raw_name:'Chip916'}}));
  });
  await t.test('external identities: update a profile only against its exact current values',async()=>{
   await reset();
   await put('external_streamer',{id:id(911),raw_name:'Taken',review_status:'pending',platform:'twitch',platform_handle:'takenhandle',platform_channel_id:'556',aliases:[]});
   const next={...guestProfile,display_name:'Guest',aliases:['ゲスト'],secondary_platform:'youtube',secondary_handle:'GuestYT'};
   assert.deepEqual(await identity({action:'update',external_streamer_id:id(910),expected:guestProfile,value:next}),{status:'applied',changed:1,external_streamer_id:id(910),review_status:'approved'});
   assert.equal((await identity({action:'update',external_streamer_id:id(910),expected:guestProfile,value:next})).status,'stale');
   assert.equal((await identity({action:'update',external_streamer_id:id(910),expected:next,value:next})).status,'unchanged');
   assert.equal((await identity({action:'update',external_streamer_id:id(910),expected:next,value:{...next,platform_handle:'takenhandle'}})).status,'duplicate_identity');
   await update('external_streamer',910,{review_status:'rejected'});
   assert.equal((await identity({action:'update',external_streamer_id:id(910),expected:next,value:{...next,display_name:'Renamed'}})).status,'identity_rejected');
   const cap=await native('review_capabilities',{});assert.equal(cap.identities,true);assert.equal(cap.unsupported.includes('external identity edits'),false);
  });
  await t.test('external identities: links are derived from the platform, never supplied; key changes and aliases are guarded',async()=>{
   await reset();
   await assert.rejects(identity({action:'create',platform:'twitch',value:{...profile(),channel_url:'https://evil.example/phish'}}));
   await assert.rejects(identity({action:'create',platform:'twitch',value:profile({platform_handle:'bad handle!'})}));
   const yt=await identity({action:'create',platform:'youtube',value:profile({display_name:'TubeGuest',aliases:[],platform_handle:'TubeGuest',platform_channel_id:'UC'+'b'.repeat(22),secondary_platform:'twitch',secondary_handle:'TubeGuestLive'})});
   assert.equal(yt.status,'applied');
   assert.deepEqual((await d1.prepare('SELECT channel_url,secondary_channel_url FROM public__external_streamer WHERE id=?').bind(yt.external_streamer_id).all()).results,[{channel_url:'https://www.youtube.com/channel/UC'+'b'.repeat(22),secondary_channel_url:'https://www.twitch.tv/tubeguestlive'}]);
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({display_name:'Alias1',platform_handle:'alias1',platform_channel_id:'901',aliases:['guest']})}),{status:'alias_conflict',changed:0,external_streamer_id:null,review_status:null});
   assert.deepEqual(await identity({action:'create',platform:'twitch',value:profile({display_name:'Alias2',platform_handle:'alias2',platform_channel_id:'902',aliases:['FIXTURE']})}),{status:'alias_conflict',changed:0,external_streamer_id:null,review_status:null});
   for(let n=0;n<17;n++)await put('stream_collaborator',{stream_id:id(1),raw_name:'Chip'+n,external_streamer_id:id(910),confidence:0.5,review_status:'approved',source:'llm'});
   assert.deepEqual(await identity({action:'update',external_streamer_id:id(910),expected:guestProfile,value:{...guestProfile,platform_channel_id:'556'}}),{status:'impact_overflow',changed:0,external_streamer_id:id(910),review_status:'approved'});
   assert.equal((await identity({action:'update',external_streamer_id:id(910),expected:guestProfile,value:{...guestProfile,display_name:'Guest Display'}})).status,'applied');
  });
  await t.test('external identities: unsafe text and same-platform profiles are refused without inhibiting the shared writer',async()=>{
   await reset();
   const dispatch=runtime.createCorrectionDispatch(store);
   const via=args=>dispatch.call('review_external_identity',{reason:'Verified X profile and Twitch channel',...args});
   assert.deepEqual(await via({action:'create',platform:'twitch',value:profile({secondary_platform:'twitch',secondary_handle:'other'})}),{status:'invalid_profile',changed:0,external_streamer_id:null,review_status:null});
   assert.equal((await via({action:'create',platform:'twitch',value:profile({display_name:'Bad\u0000Name',platform_handle:'badname',platform_channel_id:'903'})})).status,'invalid_profile');
   assert.equal((await via({action:'create',platform:'twitch',value:profile({display_name:'Lone',aliases:['bad\ud800'],platform_handle:'lone',platform_channel_id:'904'})})).status,'invalid_profile');
   assert.equal((await via({action:'update',external_streamer_id:id(910),expected:guestProfile,value:{...guestProfile,secondary_platform:'twitch',secondary_handle:'guest2'}})).status,'invalid_profile');
   // The shared writer stays available for ordinary corrections afterwards.
   assert.equal((await via({action:'create',platform:'twitch',value:profile()})).status,'applied');
   const snap=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:snap.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  await t.test('external identities: roster @handles, Unicode case variants in any slot and other identities\' names are guarded',async()=>{
   await reset();
   await d1.prepare("INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id,platform_handle,discovered_at,poll_interval_seconds)VALUES(?,?,'youtube','UC'||?,'@RosterHandle2','2026-09-28T00:00:00.000000Z',300)").bind(id(961),id(900),'c'.repeat(22)).run();
   assert.equal((await identity({action:'create',platform:'youtube',value:profile({display_name:'R2',platform_handle:'rosterhandle2',platform_channel_id:null})})).status,'roster_identity');
   assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'R3',platform_handle:'r3guest',platform_channel_id:'905',secondary_platform:'youtube',secondary_handle:'RosterHandle2'})})).status,'roster_identity');
   await put('external_streamer',{id:id(914),raw_name:'Éclair',review_status:'rejected',platform:'youtube',platform_handle:'Éclair',aliases:[]});
   assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'Eclair Fan',platform_handle:'eclairfan',platform_channel_id:'906',secondary_platform:'youtube',secondary_handle:'ÉCLAIR'})})).status,'duplicate_identity');
   await put('external_streamer',{id:id(915),raw_name:'Original',display_name:'Alias King',review_status:'approved',platform:'twitch',platform_handle:'original',platform_channel_id:'907',aliases:['Shortcut']});
   for(const alias of ['Shortcut','ALIAS KING'])assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'Copycat',platform_handle:'copycat',platform_channel_id:'908',aliases:[alias]})})).status,'alias_conflict');
   // Folded first characters and lengths only narrow the scan; they never hide a match.
   await put('external_streamer',{id:id(916),raw_name:'Unicode',display_name:'ΣΟΦΙΑ',review_status:'approved',platform:'twitch',platform_handle:'unicodeguest',platform_channel_id:'909',aliases:['Éclair Alias','Abé']});
   for(const alias of ['éCLAIR ALIAS','σοφια','ABÉ'])assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'Copycat',platform_handle:'copycat',platform_channel_id:'908',aliases:['unrelated',alias]})})).status,'alias_conflict',alias);
   assert.equal((await identity({action:'create',platform:'twitch',value:profile({display_name:'Copycat',platform_handle:'copycat',platform_channel_id:'908',aliases:['Éclair Alias!','Abd','ΣΟΦΙΕ']})})).status,'applied');
  });
  // GPT-6 Pro round 2 (#1470): admitted identity requests must reach a definite
  // outcome, so a valid request can never inhibit the shared corrections writer.
  await t.test('external identities: the largest admitted alias update has a bounded receipt and leaves the shared writer available',async()=>{
   await reset();
   const dispatch=runtime.createCorrectionDispatch(store);
   const via=args=>dispatch.call('review_external_identity',{reason:'Verified X profile and Twitch channel',...args});
   const wide=profile({aliases:Array.from({length:12},(_,n)=>String(n).padStart(2,'0')+'\u0001'.repeat(98))});
   const made=await via({action:'create',platform:'twitch',value:wide});assert.equal(made.status,'applied');
   assert.deepEqual(await via({action:'update',external_streamer_id:made.external_streamer_id,expected:wide,value:{...wide,aliases:[]}}),{status:'applied',changed:1,external_streamer_id:made.external_streamer_id,review_status:'approved'});
   assert.equal((await d1.prepare('SELECT aliases FROM public__external_streamer WHERE id=?').bind(made.external_streamer_id).first()).aliases,'[]');
   const snap=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:snap.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  // GPT-6 Pro round 3 (#1470): production reaches D1 through the private remote
  // bridge, which redacts database errors. Predictable identity refusals must
  // still arrive as known statuses, and malformed expected text must be refused
  // before any parameter is encoded.
  await t.test('external identities across the production remote D1 bridge: trigger refusals and malformed expected text stay known outcomes',async()=>{
   await reset();
   const secret='c'.repeat(64),namespace='correction-tools',origin='https://staging.vspodex.app';
   const rewrite=sql=>sql.replaceAll(INGEST_CLOCK_SQL,DB_CLOCK).replaceAll(MS,'(SELECT ms FROM fixture_clock)');
   const env={APP_DB:{prepare:sql=>d1.prepare(rewrite(sql)),batch:statements=>d1.batch(statements)},D1_WORKER_ENABLED:'1',D1_WORKER_SECRET:secret,D1_WORKER_ORIGIN:origin,D1_WORKER_NAMESPACE:namespace};
   const remote=runtime.createRemoteD1({url:origin+'/api/internal/d1',namespace,secret,fetch:async(input,init)=>runtime.handleRemoteD1Request(new Request(input,init),env)});
   const dispatch=runtime.createCorrectionDispatch(runtime.createNativeReviewStore(remote,{mode:'write'}));
   const via=args=>dispatch.call('review_external_identity',{reason:'Verified X profile and YouTube channel',...args});
   assert.deepEqual(await via({action:'create',platform:'youtube',value:profile({display_name:'Kamito Fan',aliases:[],platform_handle:'kamitochannel',platform_channel_id:null})}),{status:'blocked_account',changed:0,external_streamer_id:null,review_status:null});
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__external_streamer WHERE display_name='Kamito Fan'").first()).n,0);
   assert.deepEqual(await via({action:'update',external_streamer_id:id(910),expected:{...guestProfile,display_name:'Bad\ud800Name'},value:{...guestProfile,display_name:'Guest'}}),{status:'invalid_profile',changed:0,external_streamer_id:id(910),review_status:null});
   assert.equal((await via({action:'update',external_streamer_id:id(910),expected:{...guestProfile,aliases:['bad\udfff']},value:guestProfile})).status,'invalid_profile');
   // The shared writer stays available for an ordinary correction over the same bridge.
   assert.equal((await via({action:'create',platform:'twitch',value:profile()})).status,'applied');
   const snap=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:snap.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  await t.test('external identities: the alias guard folds each stored name at most once, within the write deadline at the largest admitted profile',async()=>{
   await reset();
   // 1,100 identities (production has 1,125 non-rejected), each with a display
   // name and four aliases of 100 non-ASCII characters whose length and folded
   // first character match every incoming alias: the prefilters cannot help.
   const tail=n=>"substr(replace(hex(zeroblob(50)),'0','ゲ'),1,"+n+")";
   await d1.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1100)
    INSERT INTO public__external_streamer(id,raw_name,display_name,review_status,platform,platform_channel_id,aliases)
    SELECT printf('bbbbbbbb-0000-4000-8000-%012d',i),'Bulk'||i,'É'||printf('%04d',i)||${tail(95)},'approved','youtube','UC'||printf('%022d',i),
     json_array('É'||printf('%04dA',i)||${tail(94)},'É'||printf('%04dB',i)||${tail(94)},'É'||printf('%04dC',i)||${tail(94)},'É'||printf('%04dD',i)||${tail(94)}) FROM n`).run();
   const dispatch=runtime.createCorrectionDispatch(store);
   const via=args=>dispatch.call('review_external_identity',{reason:'Verified X profile and Twitch channel',...args});
   const incoming=k=>Array.from({length:12},(_,n)=>'é'+k+String(n).padStart(2,'0')+'ン'.repeat(96));
   const wide=profile({aliases:incoming('x')});
   let started=Date.now();const made=await via({action:'create',platform:'twitch',value:wide});const createMs=Date.now()-started;
   assert.equal(made.status,'applied');
   started=Date.now();const changed=await via({action:'update',external_streamer_id:made.external_streamer_id,expected:wide,value:{...wide,aliases:incoming('y')}});const updateMs=Date.now()-started;
   assert.equal(changed.status,'applied');
   t.diagnostic(`alias guard at 1,100 identities x 5 names x 100 chars: create ${createMs} ms, update ${updateMs} ms`);
   const snap=await native('review_snapshot',{stream_id:id(1)});
   assert.equal((await dispatch.call('review_collaborator',{stream_id:id(1),host_revision:snap.host_revision,reason:'Verified synthetic evidence',raw_name:'Guest',expected:null,value:link(901)})).status,'applied');
   await dispatch.close();
  });
  await t.test('an ended stream with no date at all stays out of scope everywhere, including event creation',async()=>{
   await reset();await update('stream',1,{status:'ended',actual_start_at:null,actual_end_at:null,scheduled_start_at:null});
   assert.deepEqual(await native('review_snapshot',{stream_id:id(1)}),{status:'out_of_scope',changed:0});
   assert.equal((await native('review_create_event',eventInput({members:[{stream_id:id(1),...emptyMember}]}))).status,'out_of_scope');
   assert.equal((await native('review_create_event',eventInput())).status,'out_of_scope');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event_stream').all()).results[0].n,0);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event WHERE id=?').bind(id(852)).all()).results[0].n,0);
  });
  // Native D1 extends review to streams that ended within the last seven days
  // (owner, Oct 10: close the gap with the old reviewers). The pinned PostgreSQL
  // source keeps live/scheduled only, so these cases check the native writer.
  await t.test('streams that ended within seven days accept native corrections; older ended, hidden and Twitch hosts stay out of scope',async()=>{
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});
   const s=await native('review_snapshot',{stream_id:id(1),raw_name:'Guest'});assert.match(s.host_revision,/^[a-f0-9]{32}$/);
   assert.deepEqual(await native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'Verified VOD credits',raw_name:'Guest',expected:null,value:link(901)}),{status:'applied',changed:1});
   assert.deepEqual(await native('review_event_membership',{stream_id:id(1),host_revision:s.host_revision,reason:'Verified event VOD',expected:emptyMember,event_id:id(850)}),{status:'applied',changed:1});
   await classSetup();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-3600000)});
   const c=await native('review_snapshot',{stream_id:id(1)});assert.equal((await fixedDate(()=>native('review_classification',classArgs(c,classValue)))).status,'applied');
   await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-6*86400000)});assert.equal((await native('review_create_event',eventInput())).status,'applied');
   await twitchSetup();await update('stream',1,{status:'ended',actual_end_at:stamp(NOW-60000)});const t2=await native('review_snapshot',{stream_id:id(1)});assert.equal((await native('review_twitch_live',{...twitchArgs(),host_revision:t2.host_revision})).status,'out_of_scope');
   for(const [ended,hidden]of [[NOW-7*86400000-1000,false],[NOW-3600000,true]]){await reset();await update('stream',1,{status:'ended',actual_end_at:stamp(ended),is_hidden:hidden});assert.deepEqual(await native('review_snapshot',{stream_id:id(1)}),{status:'out_of_scope',changed:0});assert.equal((await native('review_collaborator',{stream_id:id(1),host_revision:'0'.repeat(32),reason:'fixture',raw_name:'Guest',expected:null,value:link(901)})).status,'out_of_scope');}
  });
  // Owner, Oct 10: rejecting an existing chip without changing its links must
  // always be possible. It never creates a link or a duplicate and is reversible,
  // so the identity-status, host and duplicate checks for new links do not apply.
  await t.test('a pure rejection of an existing chip is accepted whatever its identity status, host link or duplicates; other changes stay guarded',async()=>{
   const ext=(n,status='pending')=>({matched_channel_id:null,external_streamer_id:id(n),review_status:status});
   const setup=async()=>{
    await reset();
    await put('external_streamer',{id:id(920),raw_name:'SafuWorks',review_status:'pending',platform:'twitch',platform_handle:'safuworks',aliases:[]});
    await put('external_streamer',{id:id(921),raw_name:'OldCredit',review_status:'rejected',platform:'twitch',platform_handle:'oldcredit',aliases:[]});
    for(const [raw,link]of [['SafuWorks',ext(920)],['OldCredit',ext(921)],['Guest',ext(910,'approved')],['guest_handle',ext(910)],['HostSelf',{matched_channel_id:id(900),external_streamer_id:null,review_status:'pending'}],['Nobody',{matched_channel_id:null,external_streamer_id:null,review_status:'pending'}]])
     await put('stream_collaborator',{stream_id:id(1),raw_name:raw,...link,confidence:0.5,source:'regex'},'d1');
   };
   const rows=async()=>Object.fromEntries((await d1.prepare('SELECT raw_name,review_status FROM public__stream_collaborator WHERE stream_id=?').bind(id(1)).all()).results.map(r=>[r.raw_name,r.review_status]));
   const write=async(raw_name,expected,value)=>{const s=await native('review_snapshot',{stream_id:id(1)});return native('review_collaborator',{stream_id:id(1),host_revision:s.host_revision,reason:'Credit, duplicate or self chip, not a participant',raw_name,expected,value});};
   await setup();
   for(const [raw,link]of [['SafuWorks',ext(920)],['OldCredit',ext(921)],['guest_handle',ext(910)],['HostSelf',{matched_channel_id:id(900),external_streamer_id:null,review_status:'pending'}],['Nobody',{matched_channel_id:null,external_streamer_id:null,review_status:'pending'}]])
    assert.deepEqual(await write(raw,link,{...link,review_status:'rejected'}),{status:'applied',changed:1},raw);
   assert.deepEqual(await rows(),{SafuWorks:'rejected',OldCredit:'rejected',Guest:'approved',guest_handle:'rejected',HostSelf:'rejected',Nobody:'rejected'});
   // Everything that is not a pure rejection keeps its guard.
   await setup();
   assert.equal((await write('SafuWorks',ext(920),ext(920,'approved'))).status,'identity_not_approved');
   assert.equal((await write('guest_handle',ext(910),ext(910,'approved'))).status,'already_linked');
   assert.equal((await write('HostSelf',{matched_channel_id:id(900),external_streamer_id:null,review_status:'pending'},{matched_channel_id:id(900),external_streamer_id:null,review_status:'approved'})).status,'invalid_identity');
  });
  const withEndpoint=async(fn,options={})=>{const f=await endpoint(options);try{return await fn(f);}finally{await f.close();}};
  await t.test('event metadata: the largest admitted request fits the corrections endpoint',async()=>{
   await reset();
   const s=await native('review_event_snapshot',{event_id:id(850)});
   // JSON escapes a control character to six bytes: the worst case per UTF-16 unit.
   const worst='\u0001'.repeat(400);
   const value={description:{en:'a'+worst.slice(1),ja:'a'+worst.slice(1),'zh-Hans':'a'+worst.slice(1),'zh-Hant':'a'+worst.slice(1)},banner_hidden:true};
   await withEndpoint(async f=>{const response=await f.request(rpc('review_event_metadata',{event_id:id(850),reason:'a'+worst.slice(1),expected_revision:s.revision,value}));assert.equal(response.status,200);});
  });
  const counts=async()=>Object.fromEntries((await d1.prepare('SELECT bucket,hour_used,day_used FROM public__grok_correction_budget ORDER BY bucket').all()).results.map(r=>[r.bucket,{hour:r.hour_used,day:r.day_used}]));
  const change=(revision,extra={})=>({stream_id:id(1),host_revision:revision,raw_name:'Guest',expected:null,value:link(901),reason:'Verified fixture identity',...extra});

  await t.test('HTTP native injection stays disabled without strong auth and default construction cannot borrow DATABASE_URL',async()=>{
    await reset();
    for(const options of [{token:undefined},{token:'short'},{store:undefined},{store:undefined,databaseUrl:'postgres://postgres@localhost/forbidden'},{store:undefined,databaseUrl:'not-a-url'}])
      await withEndpoint(async f=>assert.equal((await f.request(rpc('review_capabilities'))).status,503),options);
    const old=Object.fromEntries(['DATABASE_URL','GROK_CORRECTIONS_TOKEN','GROK_CORRECTIONS_DATABASE_URL'].map(k=>[k,process.env[k]]));
    try{
      process.env.DATABASE_URL='postgres://postgres@localhost/forbidden';process.env.GROK_CORRECTIONS_TOKEN=httpToken;delete process.env.GROK_CORRECTIONS_DATABASE_URL;
      await withEndpoint(async f=>assert.equal((await f.request(rpc('review_capabilities'))).status,503),null);
    }finally{for(const [k,v]of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
    assert.equal(calls,0);assert.equal(globalThis.__d1CorrectionHttpPgAttempts,0);
  });
  await t.test('HTTP accepts an explicitly supplied native store without a database URL and keeps all MCP setup memory-only',async()=>{
    await reset();
    await withEndpoint(async f=>{
      for(let n=0;n<7;n++){
        const init=await f.request({jsonrpc:'2.0',id:n,method:'initialize',params:{protocolVersion:'2025-11-25'}});
        assert.equal(init.status,200);assert.equal((await init.json()).result.protocolVersion,'2025-11-25');
        assert.equal((await f.request({jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
        assert.equal((await f.request(null,{method:'GET'})).status,405);
        const list=await (await f.request({jsonrpc:'2.0',id:n,method:'tools/list'})).json();
        assert.equal(list.result.tools.some(x=>x.name==='review_find_collaborators'),true);
        assert.equal(list.result.tools.some(x=>/sql|execute/.test(x.name)),false);
        assert.equal((await f.request({jsonrpc:'2.0',id:n,method:'ping'})).status,200);
      }
      assert.equal(calls,0);const cap=value(await f.call('review_capabilities'));
      assert.equal(cap.storage,'d1');assert.equal(cap.ready,true);assert.equal(cap.budget_policy,'durable-separate-v1');
      assert.equal(calls,1);assert.equal((await counts()).capabilities.day,1);
    });
    assert.equal(globalThis.__d1CorrectionHttpPgAttempts,0);
  });
  await t.test('HTTP auth, Origin, protocol, encoding, body and schema failures do not reach native admission',async()=>{
    await reset();await withEndpoint(async f=>{
      for(const [headers,status]of [[{authorization:'Bearer wrong'},401],[{origin:'https://untrusted.test'},403],[{'mcp-protocol-version':'wrong'},400],[{'content-type':'text/plain'},415],[{accept:'application/json'},406]])
        assert.equal((await f.request(rpc('review_capabilities'),{headers})).status,status);
      assert.equal((await f.request(null,{raw:'broken JSON'})).status,400);
      assert.equal((await f.request(rpc('review_capabilities',{x:'界'.repeat(6000)}))).status,413);
      for(const body of [rpc('execute_sql',{query:'DELETE FROM stream'}),rpc('review_capabilities',{databaseUrl:'postgres://postgres@localhost/test'}),rpc('review_snapshot',{stream_id:'invalid'})]){
        const result=await (await f.request(body)).json();assert.equal(result.error.code,-32602);
      }
      assert.equal(calls,0);assert.deepEqual((await counts()).corrections,{hour:0,day:0});
    });
  });
  await t.test('HTTP snapshot and conditional correction persist source-equivalent fields on D1 with no PostgreSQL fallback',async()=>{
    await reset();await withEndpoint(async f=>{
      const snap=value(await f.call('review_snapshot',{stream_id:id(1)}));
      assert.equal(JSON.stringify(snap).includes('private description'),false);assert.match(snap.host_revision,/^[a-f0-9]{32}$/);
      const result=value(await f.call('review_collaborator',change(snap.host_revision)));
      const original=await sourceCall('review_snapshot',{stream_id:id(1)});
      assert.deepEqual(result,await sourceCall('review_collaborator',change(original.host_revision)));
      await compare('stream_collaborator',['stream_id','raw_name','matched_channel_id','external_streamer_id','review_status','source']);
      const fresh=value(await f.call('review_snapshot',{stream_id:id(1),raw_name:'Guest'}));assert.deepEqual(fresh.collaborator,link(901));
      assert.equal((await counts()).corrections.day,1);assert.equal((await counts()).rows.day,1);
      assert.equal(globalThis.__d1CorrectionHttpPgAttempts,0);
    });
  });
  await t.test('HTTP stale decisions spend only admitted capacity and cannot overwrite the changed host',async()=>{
    await reset();await withEndpoint(async f=>{
      const snap=value(await f.call('review_snapshot',{stream_id:id(1)}));await update('stream',1,{title:'New host evidence'});
      assert.deepEqual(value(await f.call('review_collaborator',change(snap.host_revision))),{status:'stale',changed:0});
      assert.equal((await counts()).corrections.day,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,0);
    });
  });
  await t.test('HTTP correction limits survive new handlers and keep independent reads and exact reset details',async()=>{
    await reset();await withEndpoint(async f=>{
      const snap=value(await f.call('review_snapshot',{stream_id:id(1)}));
      for(let n=0;n<32;n++)value(await f.call('review_collaborator',change(snap.host_revision)));
      assert.equal((await counts()).corrections.hour,32);assert.equal((await counts()).rows.hour,32);
    });
    await withEndpoint(async f=>{
      const snap=value(await f.call('review_snapshot',{stream_id:id(1)})),beforeCalls=calls;
      const denied=await f.request(rpc('review_collaborator',change(snap.host_revision))),message=await denied.json();
      assert.equal(denied.headers.get('retry-after'),'1800');assert.equal(message.error.code,-32000);
      assert.deepEqual(message.error.data,{admitted:false,bucket:'corrections',period:'hour',limit:32,remaining:0,required:1,retryAt:'2026-09-28T16:00:00Z',retryAfterSeconds:1800});
      assert.equal(calls,beforeCalls+1);assert.equal((await counts()).rows.day,32);
      assert.equal((await f.call('review_collaborator',change(snap.host_revision))).error.code,-32000);assert.equal(calls,beforeCalls+1);
      assert.equal(value(await f.call('review_capabilities')).storage,'d1');
    });
  });
  await t.test('HTTP one-operation serialization rejects overlap before another native admission and resumes afterward',async()=>{
    await reset();await withEndpoint(async f=>{
      const entered=Promise.withResolvers(),released=Promise.withResolvers();let pending;
      before=async()=>{entered.resolve();await released.promise;};
      try{
        pending=f.call('review_snapshot',{stream_id:id(1)});void pending.catch(()=>{});await Promise.race([entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('HTTP did not reach native store')),2000).unref())]);
        const count=calls,overlap=await f.call('review_capabilities');assert.equal(overlap.error.message,'writer_busy; defer');assert.equal(calls,count);
        before=null;released.resolve();value(await pending);assert.equal(value(await f.call('review_capabilities')).storage,'d1');
      }finally{before=null;released.resolve();await pending;}
    });
  });
  await t.test('HTTP unknown admission or write receipts never replay and expose only a safe error',async()=>{
    for(const phase of ['admission','write']){
      await reset();await withEndpoint(async f=>{
        const snap=value(await f.call('review_snapshot',{stream_id:id(1)}));let lost=0;
        after=sql=>{if(sql.includes(phase==='admission'?'INSERT INTO app_correction_admission':'INSERT INTO app_correction_tool')){lost++;throw Error('secret-postgres-url and confidential SQL');}};
        const beforeCalls=calls,result=await f.call('review_collaborator',change(snap.host_revision));after=null;
        assert.equal(result.result.isError,true);assert.equal(result.result.content[0].text,'writer_error; verify current state before any future attempt');
        assert.equal(lost,1);assert.equal(calls-beforeCalls,phase==='admission'?1:2);assert.equal((await counts()).corrections.day,1);
        const fresh=value(await f.call('review_snapshot',{stream_id:id(1),raw_name:'Guest'}));assert.deepEqual(fresh.collaborator,phase==='write'?link(901):null);
      });
    }
  });
  await t.test('HTTP output ceiling and close apply to the explicitly selected store',async()=>{
    await reset();const selected=runtime.createNativeReviewStore(binding,{discovery:{enabled:false}});let closed=0;
    const f=await endpoint({store:{close:async()=>{closed++;await selected.close();},call:async(...args)=>({...await selected.call(...args),padding:'界'.repeat(800)})}});
    try{const message=await f.call('review_capabilities');assert.equal(message.result.isError,true);assert.equal(message.result.content[0].text,'response_limit; verify with native reader');assert.equal((await counts()).capabilities.day,1);}
    finally{await f.close();}assert.equal(closed,1);assert.equal(globalThis.__d1CorrectionHttpPgAttempts,0);
  });

 }finally{delete globalThis.__d1CorrectionHttpPgAttempts;await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
