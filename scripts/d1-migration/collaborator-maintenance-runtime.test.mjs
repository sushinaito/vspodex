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
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json')),{PGlite}=dr('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000000Z',id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const q=s=>'"'+s.replaceAll('"','""')+'"';
const tables=['channel','channel_platform_link','external_streamer','stream','stream_collaborator','stream_event','stream_event_stream'];
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');

test('actual collaborator maintenance matches source event and exact external-link behavior',async t=>{
 const f={now:Date.parse(NOW),calls:0,bytes:0,reads:0,writes:0,loss:false,malformed:false,before:null,afterRead:null};
 globalThis.__maintenance=f;
 const dir=mkdtempSync(tmpdir()+'/d1-collaborator-maintenance-');let pg,mf,r,store;
 try{
  const contents=[
   "export {createD1CollaboratorMaintenanceStore} from './apps/worker/src/lib/d1-collaborator-maintenance.ts';",
   "export {sweepCollabOverlapEvents,attachReverseNamedOrphans,recomputeEventTiming} from './apps/worker/src/lib/group-events.ts';",
   "export {linkKnownExternalMentions} from './apps/worker/src/lib/link-known-external-mentions.ts';",
   "export {sweepCollabOverlapEvents as sourceSweep,attachReverseNamedOrphans as sourceReverse,recomputeEventTiming as sourceTiming} from './scripts/d1-migration/fixtures/group-events-source.ts';",
   "export {linkKnownExternalMentions as sourceKnown} from './scripts/d1-migration/fixtures/known-external-mentions-source.ts';",
   "export {drizzle} from 'drizzle-orm/pglite';",
   "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';"
  ].join('\n');
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__maintenance.now]));}static now(){return globalThis.__maintenance.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>({path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}));
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){throw Error('PostgreSQL fallback forbidden')}":"export const log={info(){},warn(){},error(){},debug(){}};"}));
   b.onResolve({filter:/^\.\/extract-external-streamers$/},a=>a.importer.includes('/fixtures/')?{path:root+'apps/worker/src/lib/extract-external-streamers.ts'}:undefined);
  }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);r=await import(pathToFileURL(dir+'/runtime.mjs').href);
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'maintenance',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'maintenance-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  await d1.prepare('CREATE TABLE fixture_clock(stamp TEXT,ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?,?)').bind(NOW,f.now).run();
  const clock=sql=>sql.replaceAll(INGEST_CLOCK_SQL,'(SELECT stamp FROM fixture_clock)').replaceAll(YOUTUBE_CLOCK_MS,'(SELECT ms FROM fixture_clock)');
  for(const item of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(item.sql.startsWith('CREATE TABLE')?item.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW+"'").replaceAll(YOUTUBE_CLOCK_MS,String(f.now)):clock(item.sql)).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const guard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');
  await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&tables.includes(t.name))){
   const defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+q(table.name)+'('+defs.join(',')+')');
   for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&tables.includes(t.name)))for(const c of table.constraints.filter(c=>c.kind==='f'&&c.refSchema==='public'&&tables.includes(c.refTable)))await pg.exec('ALTER TABLE '+q(table.name)+' ADD CONSTRAINT '+q(c.name)+' '+c.definition);
  const rawQuery=pg.query.bind(pg);pg.query=(sql,params,...rest)=>rawQuery(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stamp(f.now)+"'"),params,...rest);
  const wrap=db=>new Proxy(db,{get(target,key){if(key==='execute')return async(...args)=>(await target.execute(...args)).rows;const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}}),pgdb=wrap(r.drizzle(pg));
  const record=result=>{f.bytes+=Buffer.byteLength(JSON.stringify(result));for(const row of Array.isArray(result)?result:[result]){f.reads+=row.meta?.rows_read??0;f.writes+=row.meta?.rows_written??0;}};
  const binding={prepare:sql=>{const wrap=s=>({__raw:s,bind:(...args)=>{assert.ok(args.length<=100);return wrap(s.bind(...args));},all:async()=>{f.calls++;const loss=f.loss,malformed=f.malformed;const out=await s.all();record(out);if(f.afterRead){const fn=f.afterRead;f.afterRead=null;await fn();}if(loss)throw Error('lost maintenance read');return malformed?{...out,results:[]}:out;}});return wrap(d1.prepare(clock(sql)));},batch:async statements=>{f.calls++;if(f.before){const fn=f.before;f.before=null;await fn();}const out=await d1.batch(statements.map(s=>s.__raw));record(out);if(f.loss)throw Error('lost maintenance commit');return f.malformed?out.map(v=>({...v,results:[]})):out;}};
  const insert=async(table,values)=>{
   const keys=Object.keys(values),vs=Object.values(values),source=catalog.tables.find(t=>t.schema==='public'&&t.name===table);
   await pg.query('INSERT INTO '+q(table)+'('+keys.map(q)+')VALUES('+keys.map((_,i)=>'$'+(i+1))+')',vs);
   await d1.prepare('INSERT INTO public__'+table+'('+keys.map(q)+')VALUES('+keys.map(()=>'?')+')').bind(...vs.map((v,i)=>{const ty=source.columns.find(c=>c.name===keys[i]).type;return typeof v==='boolean'?Number(v):v!==null&&(ty.endsWith('[]')||ty==='jsonb')?JSON.stringify(v):v;})).run();
  };
  const channel=(n,over={})=>insert('channel',{id:id(n),slug:'talent'+n,display_name:'Talent '+n,primary_platform:'youtube',review_status:'approved',...over});
  const stream=(n,host=n-100,over={})=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title:'Stream '+n,status:'live',created_at:NOW,actual_start_at:'2026-09-28T13:00:00.000000Z',...over});
  const collab=(s,c,over={})=>insert('stream_collaborator',{stream_id:id(s),raw_name:'Talent '+c,matched_channel_id:id(c),confidence:1,review_status:'approved',source:'llm',...over});
  const event=(n,over={})=>insert('stream_event',{id:id(n),slug:'event-'+n,title:'Event '+n,detection_method:'collab_overlap',starts_at:'2026-09-28T13:00:00.000000Z',...over});
  const member=(s,e,over={})=>insert('stream_event_stream',{stream_id:id(s),event_id:id(e),added_reason:'fixture',...over});
  const change=async(table,values,whereId)=>{
   const keys=Object.keys(values),vs=Object.values(values);
   await pg.query('UPDATE '+q(table)+' SET '+keys.map((k,i)=>q(k)+'=$'+(i+1))+' WHERE id=$'+(keys.length+1),[...vs,id(whereId)]);
   await d1.prepare('UPDATE public__'+table+' SET '+keys.map(k=>q(k)+'=?')+' WHERE id=?').bind(...vs.map(v=>typeof v==='boolean'?Number(v):v),id(whereId)).run();
  };
  const reset=async()=>{
   f.loss=f.malformed=false;f.before=f.afterRead=null;f.now=Date.parse(NOW);
   await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(NOW,f.now).run();await d1.prepare('DROP TRIGGER IF EXISTS fixture_event_delay').run();
   await pg.exec('TRUNCATE '+tables.join(','));
   for(const table of ['stream_event_stream','stream_collaborator','external_streamer','stream','stream_event','channel_platform_link','channel'])await d1.prepare('DELETE FROM public__'+table).run();
   store=r.createD1CollaboratorMaintenanceStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
   f.calls=f.bytes=f.reads=f.writes=0;
  };
  const snapshot=async native=>{
   const eventSql='SELECT slug,title,event_tag,detection_method,'+(native?'starts_at,ends_at':"to_char(starts_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS starts_at,to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ends_at")+' FROM '+(native?'public__':'')+'stream_event ORDER BY slug';
   const members='SELECT m.stream_id,e.slug,m.added_reason FROM '+(native?'public__':'')+'stream_event_stream m JOIN '+(native?'public__':'')+'stream_event e ON e.id=m.event_id ORDER BY m.stream_id';
   return {events:native?(await d1.prepare(eventSql).all()).results:(await pg.query(eventSql)).rows,members:native?(await d1.prepare(members).all()).results:(await pg.query(members)).rows};
  };
  const same=async(fn='sweep')=>{
   const expected=await r[fn==='sweep'?'sourceSweep':'sourceReverse'](pgdb);
   const actual=await r[fn==='sweep'?'sweepCollabOverlapEvents':'attachReverseNamedOrphans'](store);
   assert.equal(actual,expected);assert.deepEqual(await snapshot(true),await snapshot(false));return actual;
  };
  const trio=async()=>{
   for(let n=1;n<=4;n++){await channel(n);await stream(100+n);}
   await event(500);for(let n=1;n<=3;n++){await member(100+n,500);for(let c=1;c<=4;c++)if(c!==n)await collab(100+n,c);}
  };
  await t.test('construction is inert and validates the native profile',async()=>{await reset();assert.equal(f.calls,0);assert.throws(()=>r.createD1CollaboratorMaintenanceStore(binding,{textProfile:'unknown'}),/profile/i);assert.equal(f.calls,0);});
  await t.test('a single initial orphan preserves source early return, while direct reverse maintenance can attach it',async()=>{
   await reset();await trio();assert.equal(await same(),0);assert.equal(await same('reverse'),1);
  });
  await t.test('pair grouping, greedy chaining, disconnected groups and slug collisions match actual source',async()=>{
   await reset();for(let n=1;n<=6;n++){await channel(n);await stream(100+n);}
   for(const [s,c] of [[101,2],[102,1],[103,1],[103,2],[104,5],[105,4]])await collab(s,c);
   assert.equal(await same(),5);assert.equal(await same(),0);
  });
  await t.test('pair graph multiplicity and phase scope preserve source behavior',async()=>{
   await reset();for(let n=1;n<=5;n++){await channel(n);await stream(100+n);}
   await collab(101,3);await collab(102,3);await collab(102,3,{raw_name:'alternate 3'});
   await change('stream',{is_hidden:true},104);await change('stream',{status:'ended',actual_end_at:NOW},105);
   await collab(104,1);await collab(105,1);await same();
  });
  await t.test('explicit pair graph evidence retains source scheduling policy',async()=>{
   await reset();for(let n=1;n<=2;n++){await channel(n);await stream(100+n,n,{actual_start_at:null,status:'scheduled',scheduled_start_at:n===1?'2026-09-28T01:00:00.000000Z':'2026-09-30T01:00:00.000000Z'});}
   await collab(101,2);await collab(102,1);assert.equal(await same(),2);
  });
  await t.test('forward overlap uses actual ends, inclusive six-hour anchors and full SQL microseconds',async()=>{
   for(const delta of ['2026-09-28T19:00:00.000000Z','2026-09-28T19:00:00.000001Z','2026-09-28T13:30:00.000000Z']){
    await reset();for(let n=1;n<=4;n++){await channel(n);await stream(100+n);}
    await event(500);await member(101,500);await member(102,500);await change('stream',{actual_end_at:'2026-09-28T20:00:00.000000Z'},101);await change('stream',{actual_end_at:'2026-09-28T20:00:00.000000Z'},102);
    await change('stream',{actual_start_at:delta},103);await collab(103,1);await collab(103,2);await same();
   }
   await reset();for(let n=1;n<=4;n++){await channel(n);await stream(100+n);}
   await event(500);await member(101,500);await member(102,500);
   await change('stream',{actual_end_at:'2026-09-28T13:30:00.000000Z'},101);await change('stream',{actual_end_at:'2026-09-28T13:30:00.000000Z'},102);
   await change('stream',{actual_start_at:'2026-09-28T13:30:00.000000Z'},103);await collab(103,1);await collab(103,2);assert.equal(await same(),0);
  });
  await t.test('forward ties and collab-size limits count all current participants',async()=>{
   for(const count of [6,7]){
    await reset();for(let n=1;n<=count+2;n++){await channel(n);await stream(100+n);}
    await event(500);for(let n=1;n<=count;n++)await member(100+n,500);
    await change('stream',{is_hidden:true,status:'ended',actual_end_at:NOW},100+count);
    await collab(101+count,1);await collab(101+count,2);assert.equal(await same(),count===6?1:0);
   }
   await reset();for(let n=1;n<=6;n++){await channel(n);await stream(100+n);}
   await event(500);await event(501);await member(101,500);await member(102,500);await member(103,501);await member(104,501);
   for(const c of [1,2,3,4])await collab(105,c);assert.equal(await same(),1);
  });
  await t.test('reverse trust, review state, closure and next-host broadcast protections match source',async()=>{
   for(const mode of ['valid','rejected','untrusted','closed','same-host']){
    await reset();await trio();
    if(mode==='rejected')for(let n=1;n<=3;n++){await pg.query("UPDATE stream_collaborator SET review_status='rejected' WHERE stream_id=$1",[id(100+n)]);await d1.prepare("UPDATE public__stream_collaborator SET review_status='rejected' WHERE stream_id=?").bind(id(100+n)).run();}
    if(mode==='untrusted'){await pg.query('DELETE FROM stream_collaborator WHERE matched_channel_id<>$1',[id(4)]);await d1.prepare('DELETE FROM public__stream_collaborator WHERE matched_channel_id<>?').bind(id(4)).run();}
    if(mode==='closed')await change('stream_event',{ends_at:NOW},500);
    if(mode==='same-host'){await stream(105,4);await member(105,500);}
    assert.equal(await same('reverse'),mode==='valid'?1:0);
   }
  });
  await t.test('two reverse candidates for one host cannot both join; explicit restarts remain',async()=>{
   await reset();await trio();await stream(105,4);assert.equal(await same('reverse'),1);
   assert.equal((await snapshot(true)).members.filter(m=>[id(104),id(105)].includes(m.stream_id)).length,1);
   await reset();await trio();await stream(105,4);await member(104,500);await member(105,500,{added_reason:'hashtag:explicit'});assert.equal(await same('reverse'),0);
  });
  await t.test('recompute preserves empty-event NULLs and ended fallbacks with microsecond precision',async()=>{
   await reset();for(let n=1;n<=2;n++){await channel(n);await stream(100+n,n,{status:'ended',actual_start_at:'2026-09-28T13:00:00.123456Z',scheduled_start_at:'2026-09-28T12:00:00.654321Z',actual_end_at:n===1?'2026-09-28T14:00:00.999999Z':null});}
   await event(500);await member(101,500);await member(102,500);
   await r.sourceTiming(pgdb,id(500));await r.recomputeEventTiming(store,id(500));assert.deepEqual(await snapshot(true),await snapshot(false));
   await event(501);await r.sourceTiming(pgdb,id(501));await r.recomputeEventTiming(store,id(501));assert.deepEqual(await snapshot(true),await snapshot(false));
  });
  await t.test('graph race rejects pair preparation before any native event or membership mutation',async()=>{
   await reset();for(let n=1;n<=2;n++){await channel(n);await stream(100+n);}await collab(101,2);await collab(102,1);
   f.afterRead=async()=>d1.prepare("UPDATE public__stream SET is_hidden=1 WHERE id=?").bind(id(102)).run();
   await assert.rejects(r.sweepCollabOverlapEvents(store),/stale|changed/i);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,0);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event_stream').first()).n,0);
  });
  await t.test('unknown commit has no automatic replay or duplicate parent when the next sweep resumes',async()=>{
   for(const kind of ['loss','malformed']){
    await reset();for(let n=1;n<=2;n++){await channel(n);await stream(100+n);}await collab(101,2);await collab(102,1);
    f.afterRead=async()=>{f[kind]=true;};
    await assert.rejects(r.sweepCollabOverlapEvents(store));assert.equal(f.calls,2);
    assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,1);
    assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event_stream').first()).n,2);
    f[kind]=false;assert.equal(await r.sweepCollabOverlapEvents(store),0);
    assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,1);
   }
  });
  await t.test('late final fence rolls back the complete pair phase including generated event',async()=>{
   await reset();for(let n=1;n<=2;n++){await channel(n);await stream(100+n);}await collab(101,2);await collab(102,1);
   await d1.prepare('CREATE TRIGGER fixture_event_delay AFTER INSERT ON public__stream_event_stream BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   await assert.rejects(r.sweepCollabOverlapEvents(store),/expired/i);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,0);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event_stream').first()).n,0);
  });
  await t.test('known external links match exact source slots, case-sensitive channel IDs and reviewer decisions',async()=>{
   await reset();await channel(1);await stream(101,1);
   const uc='UC'+'a'.repeat(22);
   for(const row of [{id:id(20),raw_name:'Approved',platform:'twitch',platform_handle:'main_login',secondary_platform:'youtube',secondary_handle:'side_name',secondary_channel_id:uc,review_status:'approved'},
    {id:id(21),raw_name:'Pending',platform:'youtube',platform_handle:'pending_name',review_status:'pending'},
    {id:id(22),raw_name:'Existing decision',platform:'youtube',platform_handle:'curated_name',review_status:'approved'}])await insert('external_streamer',row);
   await insert('stream_collaborator',{stream_id:id(101),raw_name:'Curated',external_streamer_id:id(22),confidence:1,review_status:'rejected',source:'regex'});
   const input=[{id:id(101),title:'Collab',description:'https://youtube.com/@side_name https://twitch.tv/main_login https://youtube.com/@pending_name https://youtube.com/@curated_name https://youtube.com/channel/'+uc}];
   assert.equal(await r.linkKnownExternalMentions(store,input),await r.sourceKnown(pgdb,input));
   const sql="SELECT raw_name,external_streamer_id,review_status,source FROM stream_collaborator ORDER BY raw_name";
   assert.deepEqual((await d1.prepare(sql.replaceAll('stream_collaborator','public__stream_collaborator')).all()).results,(await pg.query(sql)).rows);
   assert.equal(await r.linkKnownExternalMentions(store,input),0);
   await stream(102,1);const lower=[{id:id(102),title:'Link',description:'https://youtube.com/channel/UC'+('A'.repeat(22))}];
   assert.equal(await r.linkKnownExternalMentions(store,lower),await r.sourceKnown(pgdb,lower));
  });
  await t.test('known external matching excludes actual host handles and preserves literal underscore semantics',async()=>{
   await reset();await channel(1);await stream(101,1);
   await insert('channel_platform_link',{id:id(40),channel_id:id(1),platform:'youtube',platform_channel_id:'UC'+'b'.repeat(22),platform_handle:'my_name'});
   await insert('external_streamer',{id:id(20),raw_name:'Host duplicate',platform:'youtube',platform_handle:'my_name',review_status:'approved'});
   await insert('external_streamer',{id:id(21),raw_name:'Real other',platform:'youtube',platform_handle:'myxname',review_status:'approved'});
   const input=[{id:id(101),title:'Links',description:'https://youtube.com/@my_name https://youtube.com/@myxname'}];
   assert.equal(await r.linkKnownExternalMentions(store,input),await r.sourceKnown(pgdb,input));
   assert.equal((await d1.prepare('SELECT external_streamer_id FROM public__stream_collaborator').first()).external_streamer_id,id(21));
  });
  await t.test('known external matching with handles longer than the D1 50-byte GLOB limit matches source host exclusion',async()=>{
   // Production 2026-10-08: a case-class GLOB of a 13+ character handle exceeds
   // D1's 50-byte LIKE/GLOB pattern limit and the whole `known` batch failed.
   await reset();await channel(1);await stream(101,1);
   const host='VeryLongHostHandleName_01',other='AnotherVeryLongExternalHandle';
   await insert('channel_platform_link',{id:id(40),channel_id:id(1),platform:'youtube',platform_channel_id:'UC'+'c'.repeat(22),platform_handle:host});
   await insert('external_streamer',{id:id(20),raw_name:'Host duplicate',platform:'youtube',platform_handle:host.toLowerCase(),review_status:'approved'});
   await insert('external_streamer',{id:id(21),raw_name:'Real other',platform:'youtube',platform_handle:other,review_status:'approved'});
   const input=[{id:id(101),title:'Links',description:'https://youtube.com/@'+host.toUpperCase()+' https://youtube.com/@'+other.toLowerCase()}];
   assert.equal(await r.linkKnownExternalMentions(store,input),await r.sourceKnown(pgdb,input));
   assert.deepEqual((await d1.prepare('SELECT external_streamer_id FROM public__stream_collaborator ORDER BY external_streamer_id').all()).results.map(x=>x.external_streamer_id),[id(21)]);
  });
  await t.test('a host change between the host-handle read and the known batch applies nothing and is not retried',async()=>{
   // GPT-6 Pro review of #1416 (P2): the source evaluates both predicates in one
   // statement; no single snapshot here permits the self-collaborator.
   await reset();await channel(1);await stream(101,1);
   await insert('channel_platform_link',{id:id(40),channel_id:id(1),platform:'youtube',platform_channel_id:'UC'+'d'.repeat(22),platform_handle:'oldhost'});
   await insert('external_streamer',{id:id(20),raw_name:'Self',platform:'youtube',platform_handle:'selfuser',review_status:'pending'});
   const input=[{id:id(101),title:'Links',description:'https://youtube.com/@selfuser'}];
   f.afterRead=async()=>{
    await d1.prepare("UPDATE public__channel_platform_link SET platform_handle='selfuser' WHERE id=?").bind(id(40)).run();
    await d1.prepare("UPDATE public__external_streamer SET review_status='approved' WHERE id=?").bind(id(20)).run();
    await pg.query("UPDATE channel_platform_link SET platform_handle='selfuser' WHERE id=$1",[id(40)]);
    await pg.query("UPDATE external_streamer SET review_status='approved' WHERE id=$1",[id(20)]);
   };
   const calls=f.calls;
   await assert.rejects(r.linkKnownExternalMentions(store,input),/stale host handle snapshot/i);
   assert.equal(f.calls-calls,2,'one read and one batch, no automatic resubmission');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,0);
   assert.equal((await d1.prepare('SELECT count(*) n FROM app_collab_maintenance').first()).n,0);
   assert.equal(await r.linkKnownExternalMentions(store,input),await r.sourceKnown(pgdb,input),'a fresh run agrees with the source');
  });
  await t.test('over-limit graphs and reverse candidates stop before applying partial membership',async()=>{
   await reset();await channel(1);
   const seed="WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<1025) INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,created_at) SELECT '00000000-0000-4000-8000-'||printf('%012d',1000+x),?,'youtube','overflow'||x,'bounded fixture','live',?,? FROM n";
   await d1.prepare(seed).bind(id(1),NOW,NOW).run();
   await assert.rejects(r.sweepCollabOverlapEvents(store),/bound|acknowledgement/i);
   assert.equal(f.calls,1);assert.ok(f.bytes<1024);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event').first()).n,0);
   await reset();await trio();await d1.prepare(seed).bind(id(4),'2026-09-28T13:00:00.000000Z',NOW).run();
   await assert.rejects(r.attachReverseNamedOrphans(store),/candidate bound/);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event_stream').first()).n,3);
   assert.equal((await d1.prepare('SELECT count(*) n FROM app_collab_maintenance').first()).n,0);
  });
  await t.test('byte gates and malformed graph receipts authorize no mutation or automatic retry',async()=>{
   await reset();await d1.prepare('UPDATE app_classify_revision SET generation=? WHERE id=1').bind('x'.repeat(1048576)).run();
   await assert.rejects(r.sweepCollabOverlapEvents(store),/byte bound/);assert.equal(f.calls,1);assert.ok(f.bytes<1024);
   await d1.prepare('UPDATE app_classify_revision SET generation=? WHERE id=1').bind(id(999)).run();
   f.malformed=true;await assert.rejects(r.sweepCollabOverlapEvents(store),/acknowledgement/);assert.equal(f.calls,2);f.malformed=false;
   const ref={streamId:id(101),rawName:'name',platform:'youtube',platformHandle:'other',platformChannelId:null,channelUrl:'https://youtube.com/@other'};
   await assert.rejects(store.linkKnownExternalReferences(Array.from({length:251},()=>ref)),/reference bound/);
   await assert.rejects(store.linkKnownExternalReferences(Array.from({length:5},()=>({...ref,rawName:'x'.repeat(65536)}))),/byte bound/);assert.equal(f.calls,2);
  });
  await t.test('known-link extraction caps, Unicode equality, concurrent deduplication and late rollback',async()=>{
   await reset();await channel(1);await stream(101,1);
   for(let n=1;n<=9;n++)await insert('external_streamer',{id:id(20+n),raw_name:'Known '+n,platform:'youtube',platform_handle:'collab_'+n,review_status:'approved'});
   const input=[{id:id(101),title:'Collab',description:Array.from({length:9},(_,n)=>'https://youtube.com/@collab_'+(n+1)).join(' ')}];
   assert.equal(await r.sourceKnown(pgdb,input),8);
   assert.equal((await Promise.all([r.linkKnownExternalMentions(store,input),r.linkKnownExternalMentions(store,input)])).reduce((a,b)=>a+b,0),8);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,8);
   await reset();await channel(1);await stream(101,1);
   await insert('external_streamer',{id:id(21),raw_name:'Unicode',platform:'youtube',platform_handle:'ÄNDER',review_status:'approved'});
   const ref={streamId:id(101),rawName:'Unicode',platform:'youtube',platformHandle:'änder',platformChannelId:null,channelUrl:'https://youtube.com/@änder'};
   assert.equal(await store.linkKnownExternalReferences([ref]),1);
   await d1.prepare('DELETE FROM public__stream_collaborator').run();
   await d1.prepare('CREATE TRIGGER fixture_event_delay AFTER INSERT ON public__stream_collaborator BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   await assert.rejects(store.linkKnownExternalReferences([ref]),/expired/);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,0);
  });
  await t.test('dense forty-stream grouping has constant RPC count and bounded receipts',async()=>{
   await reset();for(let n=1;n<=40;n++){await channel(n);await stream(100+n);}for(let n=1;n<=40;n++)for(const c of [1,2])if(c!==n)await collab(100+n,c);
   f.calls=f.bytes=f.reads=f.writes=0;assert.equal(await r.sweepCollabOverlapEvents(store),40);assert.ok(f.calls<=4);assert.ok(f.bytes<1048576);assert.ok(f.reads<200000);assert.ok(f.writes<5000);
   t.diagnostic(JSON.stringify({case:'dense40',calls:f.calls,responseBytes:f.bytes,rowsRead:f.reads,rowsWritten:f.writes}));
  });
 }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__maintenance;}
});
