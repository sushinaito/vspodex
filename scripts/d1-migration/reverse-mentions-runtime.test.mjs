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

test('actual reverse-mention runtime matches PostgreSQL policy and bounded text work',async t=>{
 const f={now:Date.parse(NOW),calls:0,bytes:0,reads:0,writes:0,loss:false,malformed:false,before:null,afterRead:null};
 globalThis.__maintenance=f;
 const dir=mkdtempSync(tmpdir()+'/d1-collaborator-maintenance-');let pg,mf,r,store;
 try{
  const contents=[
   "export {createD1ReverseMentionStore} from './apps/worker/src/lib/d1-reverse-mentions.ts';",
   "export {linkReverseMentions,loadHostTokens,resetReverseMentionDigest} from './apps/worker/src/lib/link-reverse-mentions.ts';",
   "export {linkReverseMentions as sourceLink,resetReverseMentionDigest as resetSource} from './scripts/d1-migration/fixtures/reverse-mentions-source.ts';",
   "export {drizzle} from 'drizzle-orm/pglite';",
   "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';"
  ].join('\n');
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__maintenance.now]));}static now(){return globalThis.__maintenance.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>({path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}));
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){throw Error('PostgreSQL fallback forbidden')}":"export const log={info(){},warn(){},error(){},debug(){}};"}));
   b.onResolve({filter:/^\.\/(?:link-known-external-mentions|group-events)$/},a=>a.importer.includes('/fixtures/')?{path:root+'apps/worker/src/lib/'+a.path.slice(2)+'.ts'}:undefined);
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
   store=r.createD1ReverseMentionStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
   r.resetSource();r.resetReverseMentionDigest();f.calls=f.bytes=f.reads=f.writes=0;
  };
  const snapshot=async native=>{
   const eventSql='SELECT slug,title,event_tag,detection_method,'+(native?'starts_at,ends_at':"to_char(starts_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS starts_at,to_char(ends_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ends_at")+' FROM '+(native?'public__':'')+'stream_event ORDER BY slug';
   const members='SELECT m.stream_id,e.slug,m.added_reason FROM '+(native?'public__':'')+'stream_event_stream m JOIN '+(native?'public__':'')+'stream_event e ON e.id=m.event_id ORDER BY m.stream_id';
   const chips="SELECT stream_id,raw_name,matched_channel_id,external_streamer_id,match_score,confidence,review_status,source FROM "+(native?'public__':'')+"stream_collaborator ORDER BY stream_id,raw_name";
   return {chips:native?(await d1.prepare(chips).all()).results:(await pg.query(chips)).rows,events:native?(await d1.prepare(eventSql).all()).results:(await pg.query(eventSql)).rows,members:native?(await d1.prepare(members).all()).results:(await pg.query(members)).rows};
  };
  const same=async()=>{
   const expected=await r.sourceLink(pgdb),actual=await r.linkReverseMentions(store);
   assert.deepEqual(actual,expected);assert.deepEqual(await snapshot(true),await snapshot(false));return actual;
  };
  const trio=async()=>{
   for(let n=1;n<=4;n++){await channel(n);await stream(100+n);}
   await event(500);for(let n=1;n<=3;n++){await member(100+n,500);for(let c=1;c<=4;c++)if(c!==n)await collab(100+n,c);}
  };
  await t.test('native construction is inert and profile must be explicit',async()=>{
   await reset();assert.equal(f.calls,0);assert.throws(()=>r.createD1ReverseMentionStore(binding,{textProfile:'unknown'}),/profile/i);assert.equal(f.calls,0);
  });
  await t.test('reciprocal matching and quiet digest probe match the original source',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'Playing with talent1'});
   assert.equal((await same()).linked,2);f.calls=f.bytes=f.reads=f.writes=0;
   assert.equal((await same()).skipped,true);assert.equal(f.calls,1);assert.ok(f.bytes<1024);
  });
  await t.test('CJK aliases, ASCII token boundaries and roster-footer title-only rules remain shared',async()=>{
   await reset();await channel(1,{aliases:['なずな']});await channel(2);await stream(101);await stream(102,2,{description:'今日はなずなと遊びます'});assert.equal((await same()).linked,2);
   await reset();for(let n=1;n<=5;n++){await channel(n);await stream(100+n);}
   await change('stream',{description:'talent1 talent2 talent3 talent4'},105);assert.equal((await same()).linked,0);
   await change('stream',{title:'with talent1'},105);assert.equal((await same()).linked,2);
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'notalent1suffix'});assert.equal((await same()).linked,0);
  });
  await t.test('candidate visibility, host approval/activity and organization exclusions match source',async()=>{
   for(const mode of ['hidden','ended','inactive','rejected','org']){
    await reset();await channel(1);await channel(2,mode==='inactive'?{is_active:false}:mode==='rejected'?{review_status:'rejected'}:mode==='org'?{slug:'vspo-official'}:{});
    await stream(101);await stream(102,2,{title:'with talent1',...(mode==='hidden'?{is_hidden:true}:mode==='ended'?{status:'ended'}:{})});assert.equal((await same()).linked,0);
   }
  });
  await t.test('PostgreSQL bigint epoch rounding preserves inclusive six-hour pair boundary',async()=>{
   for(const [stamp2,expected] of [['2026-09-28T19:00:01.499999Z',2],['2026-09-28T19:00:01.500000Z',0]]){
    await reset();await channel(1);await channel(2);await stream(101,1,{actual_start_at:'2026-09-28T13:00:00.500000Z'});await stream(102,2,{title:'with talent1',actual_start_at:stamp2});assert.equal((await same()).linked,expected);
   }
  });
  await t.test('multiple broadcasts retain reciprocal intent while target identity is deduplicated',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});await stream(103,2,{title:'with talent1'});assert.equal((await same()).linked,3);
  });
  await t.test('review decisions and an approved duplicate survivor control event piggyback',async()=>{
   for(const survivor of [false,true]){
    await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});await event(500);await member(102,500);
    await collab(101,2,{review_status:'rejected',raw_name:'Talent 2'});
    if(survivor)await collab(101,2,{raw_name:'kept alias',source:'llm',match_score:0.9});
    const result=await same();assert.equal(result.linked,1);assert.equal(result.eventsAttached,survivor?1:0);
   }
  });
  await t.test('event closure, six-channel threshold and same-host next broadcasts use current guards',async()=>{
   for(const mode of ['open','closed','six','seven','next']){
    await reset();const n=mode==='six'?7:mode==='seven'?8:3;
    for(let c=1;c<=n;c++){await channel(c);await stream(100+c,c,{title:c===2?'with talent1':'solo',status:c>2?'ended':'live'});}
    await event(500,mode==='closed'?{ends_at:NOW}:{});await member(102,500);
    if(mode==='six'||mode==='seven')for(let c=3;c<=n;c++)await member(100+c,500);
    if(mode==='next'){await stream(200,1);await member(200,500);}
    const result=await same();assert.equal(result.eventsAttached,mode==='open'||mode==='six'?1:0);
    if(mode==='next')assert.equal((await snapshot(true)).chips.filter(c=>c.stream_id===id(101)).length,0);
   }
  });
  await t.test('reconciliation only removes evaluated reverse-lane rows with current provenance',async()=>{
   for(const over of [{source:'reverse_mention'},{source:null},{source:'llm'},{source:'regex'},{review_status:'rejected'},{raw_name:'curated alias'},{source:null,match_score:0.8}]){
    await reset();await channel(1);await channel(2);await stream(101);await stream(102);await collab(101,2,{source:'reverse_mention',...over});
    const expected=(over.source==='reverse_mention'||over.source===null&&over.match_score===undefined)&&!over.review_status&&!over.raw_name?1:0;
    assert.equal((await same()).unlinked,expected);
   }
  });
  await t.test('ended or unseen counterpart broadcasts never authorize deletion',async()=>{
   await reset();await channel(1);await channel(2);await channel(3);await stream(101);await stream(102,2,{status:'ended'});await stream(103);
   await collab(101,2,{source:'reverse_mention'});await stream(104,2,{status:'scheduled',actual_start_at:null,scheduled_start_at:'2026-10-10T13:00:00.000000Z'});
   assert.equal((await same()).unlinked,0);
  });
  await t.test('partial text hydrates over admitted passes before any reconciliation',async()=>{
   await reset();await channel(1);await channel(2);await stream(101,1,{description:'x'.repeat(60000)});await stream(102,2,{title:'with talent1',description:'x'.repeat(60000)});
   await collab(101,2,{source:'reverse_mention'});assert.equal((await same()).skipped,true);
   assert.equal((await snapshot(true)).chips.length,1);assert.equal((await same()).linked,1);assert.equal((await same()).skipped,true);
  });
  await t.test('oversized and row-limited coverage preserve previously written rows',async()=>{
   await reset();await channel(1);await channel(2);await channel(3);await stream(101);await stream(102);await stream(103,3,{description:'x'.repeat(100000)});
   await collab(101,2,{source:'reverse_mention'});assert.equal((await same()).unlinked,0);
   await reset();await channel(1);await channel(2);for(let n=101;n<=351;n++)await stream(n,n===101?1:2,{actual_start_at:n>102?'2026-10-10T13:00:00.000000Z':'2026-09-28T13:00:00.000000Z'});
   await collab(101,2,{source:'reverse_mention'});const result=await same();assert.equal(result.scanned,250);assert.equal(result.unlinked,0);
  });
  await t.test('viewer and event writes keep digest quiet; token expiry refreshes aliases',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with specialtoken'});assert.equal((await same()).linked,0);
   await change('stream',{concurrent_viewers:99},101);await event(500);await member(102,500);assert.equal((await same()).skipped,true);
   await pg.query('UPDATE channel SET aliases=$1 WHERE id=$2',[['specialtoken'],id(1)]);await d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind(JSON.stringify(['specialtoken']),id(1)).run();
   assert.equal((await same()).skipped,true);f.now+=300001;await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(stamp(f.now),f.now).run();assert.equal((await same()).linked,2);
  });
  await t.test('unrelated channel changes do not defeat the compact skip digest',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102);await same();
   await channel(99,{is_active:false,review_status:'rejected'});assert.equal((await same()).skipped,true);
   await change('channel',{is_active:true,review_status:'approved'},99);assert.equal((await same()).skipped,true);
  });
  await t.test('missing host token reloads and candidate eligibility invalidates the compact digest',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102);await same();
   await channel(3);await stream(103,3,{title:'with talent1'});assert.equal((await same()).linked,2);
   await change('channel',{is_active:false},3);assert.equal((await same()).scanned,2);
  });
  await t.test('stale candidate preparation rejects the whole native mutation',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});
   f.before=async()=>d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind('changed',id(102)).run();
   await assert.rejects(r.linkReverseMentions(store),/stale/);assert.equal((await snapshot(true)).chips.length,0);
  });
  await t.test('a reviewer change before the atomic delete remains durable',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102);await collab(101,2,{source:'reverse_mention'});
   f.before=async()=>d1.prepare("UPDATE public__stream_collaborator SET review_status='rejected'").run();
   const result=await r.linkReverseMentions(store);assert.equal(result.unlinked,0);assert.equal((await snapshot(true)).chips[0].review_status,'rejected');
  });
  await t.test('late final clock rolls back chips and event attachments together',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});await event(500);await member(102,500);
   await channel(3);await stream(103);await collab(101,3,{source:'reverse_mention'});
   await d1.prepare('CREATE TRIGGER fixture_event_delay AFTER INSERT ON public__stream_collaborator BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   await assert.rejects(r.linkReverseMentions(store),/expired/);assert.equal((await snapshot(true)).chips.length,1);assert.equal((await snapshot(true)).chips[0].matched_channel_id,id(3));assert.equal((await snapshot(true)).members.length,1);
  });
  await t.test('lost acknowledgement retains committed rows without retry and can resume safely',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});
   f.before=async()=>{f.loss=true;};await assert.rejects(r.linkReverseMentions(store),/lost/);assert.equal(f.calls,4);assert.equal((await snapshot(true)).chips.length,2);
   f.loss=false;assert.equal((await r.linkReverseMentions(store)).linked,0);assert.equal((await snapshot(true)).chips.length,2);
  });
  await t.test('three-fill text burst, refill and store-local cache match source admission',async()=>{
   await reset();await channel(1);await stream(101,1,{description:'x'.repeat(89000)});
   for(let n=0;n<3;n++){await change('stream',{title:'pass '+n},101);assert.equal((await same()).scanned,1);}
   await change('stream',{title:'exhausted'},101);assert.equal((await same()).skipped,true);
   const other=r.createD1ReverseMentionStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
   assert.equal((await r.linkReverseMentions(other)).scanned,1);
   f.now+=180000;await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(stamp(f.now),f.now).run();assert.equal((await same()).scanned,1);
  });
  await t.test('negative epoch rounding retains PostgreSQL half-away-from-zero behavior',async()=>{
   for(const [end,expected] of [['1970-01-01T05:59:59.499999Z',2],['1970-01-01T05:59:59.500000Z',0]]){
    await reset();await channel(1);await channel(2);await stream(101,1,{actual_start_at:'1969-12-31T23:59:59.500000Z'});await stream(102,2,{actual_start_at:end,title:'with talent1'});assert.equal((await same()).linked,expected);
   }
  });
  await t.test('concurrent native stores cannot create duplicate chips or event membership',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});await event(500);await member(102,500);
   const other=r.createD1ReverseMentionStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
   const results=await Promise.all([r.linkReverseMentions(store),r.linkReverseMentions(other)]);
   assert.equal(results.reduce((n,v)=>n+v.linked,0),2);assert.equal(results.reduce((n,v)=>n+v.eventsAttached,0),1);
   assert.equal((await snapshot(true)).chips.length,2);assert.equal((await snapshot(true)).members.length,2);
  });
  await t.test('malformed acknowledgement stops without retry; event closure is reread before attach',async()=>{
   await reset();await channel(1);await channel(2);await stream(101);await stream(102,2,{title:'with talent1'});await event(500);await member(102,500);
   f.before=async()=>{await d1.prepare('UPDATE public__stream_event SET ends_at=? WHERE id=?').bind(NOW,id(500)).run();f.malformed=true;};
   await assert.rejects(r.linkReverseMentions(store),/acknowledgement/);assert.equal(f.calls,4);
   assert.equal((await snapshot(true)).chips.length,2);assert.equal((await snapshot(true)).members.length,1);
  });
  await t.test('dense twenty-stream pass remains one mutation RPC rather than one per pair',async()=>{
   await reset();for(let n=1;n<=20;n++)await channel(n);const title=Array.from({length:20},(_,i)=>'talent'+(i+1)).join(' ');
   for(let n=1;n<=20;n++)await stream(100+n,n,{title});
   f.calls=f.bytes=f.reads=f.writes=0;assert.equal((await same()).linked,380);
   assert.ok(f.calls<=5);assert.ok(f.bytes<1048576);assert.ok(f.reads<1000000);assert.ok(f.writes<10000);
   t.diagnostic(JSON.stringify({case:'dense20-reverse',calls:f.calls,responseBytes:f.bytes,rowsRead:f.reads,rowsWritten:f.writes}));
  });
 }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__maintenance;}
});
