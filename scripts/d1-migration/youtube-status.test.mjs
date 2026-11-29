import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {youtubeStatusSourceFingerprints} from './youtube-status-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-27T14:30:02.000Z',MS=Date.parse(NOW),FRAME=Math.floor(MS/30000);
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner='UC'+'a'.repeat(22),video='abcdefghijk';
const names=['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control','youtube_status_frame'];
const obs=(over={})=>({video,channel:owner,start:'2026-09-27T14:29:00.123456Z',end:null,archive:false,...over});
// Migration 0107 withdrawals: no top-level start; `withdrawn` decides the branch.
const gone=(withdrawn,over={})=>({video,channel:owner,withdrawn,...over});
const ended=(w={},over={})=>gone({reason:'ended',start:'2026-09-27T14:00:00.5Z',end:'2026-09-27T14:20:00.25Z',...w},over);
const absent=(w={},over={})=>gone({reason:'absent',end:'2026-09-27T14:15:00Z',...w},over);
const START='2026-09-27T14:10:00.000000Z';
// apply_youtube_status is 0107's replacement; completion is unchanged since 0097.
const sources={apply_youtube_status:'0107_youtube_status_withdrawn.sql',complete_youtube_status_reconcile:'0097_youtube_status_admission.sql'};
const sourceHashes={};
const q=s=>'"'+s.replaceAll('"','""')+'"';
async function oracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
    const defs=table.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
    for(const c of table.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);
    await pg.exec(`CREATE TABLE ${q(table.name)} (${defs.join(',')})`);
    for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  for(const [name,file] of Object.entries(sources)){
    const definition=readFileSync(root+'packages/db/migrations/'+file,'utf8').match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$\\$;'))[0];
    await pg.exec(definition);sourceHashes[name]=(await pg.query("SELECT md5(pg_get_functiondef(p.oid)) AS hash FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname=$1",[name])).rows[0].hash;
    await pg.exec(definition.replaceAll('clock_timestamp()','test_now()'));
  }
  return pg;
}catch(e){await pg.close();throw e;}}

test('native YouTube status lifecycle and maintenance acknowledgement',async t=>{
  const native=await build({stdin:{resolveDir:root,contents:`
    import {applyYouTubeStatus,completeYouTubeStatusReconcile} from './packages/db/src/d1/youtube-status.ts';
    export default {async fetch(request,env){const d=await request.json();let calls=0,metrics=[];
      const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),rawStatement:s});
      const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clockSQL)},q.includes('SET final_ms=')&&d.finalAt?String(Date.parse(d.finalAt)):'(SELECT t FROM test_clock)'))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(x=>x.meta);if(d.lostAck)throw Error('lost status acknowledgement');if(d.missingAck)r[1].results=[];return r;}};
      try{const ctl=new AbortController();if(d.aborted)ctl.abort(Error('fixture aborted'));const result=d.complete?await completeYouTubeStatusReconcile(db,d.generation,d.frame,ctl.signal):await applyYouTubeStatus(db,d.generation,d.items,d.frame,ctl.signal);return Response.json({result,calls,metrics});}
      catch(error){return Response.json({error:error.message,calls,metrics});}
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true});
  assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'youtube-status',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',d1Databases:{DB:'youtube-status-local'}}]}),telemetry:{enabled:false}});
  let pg;
  try{
    pg=await oracle();const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE test_clock(t INTEGER)').run();await d1.prepare('INSERT INTO test_clock VALUES(?)').bind(MS).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll('DEFAULT ('+clockSQL+')','DEFAULT ('+MS+')').replaceAll(clockSQL,'(SELECT t FROM test_clock)')).run();
    const call=async(items=[obs()],options={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({generation:6,frame:FRAME,items,...options})})).json();
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['notification_outbox','stream_status_history','stream_viewer_snapshot','stream','channel_platform_link','channel','youtube_status_frame','youtube_status_control'])await d1.prepare('DELETE FROM public__'+n).run();await pg.query('UPDATE test_clock SET t=$1',[NOW]);await d1.prepare('UPDATE test_clock SET t=?').bind(MS).run();await both("INSERT INTO youtube_status_control(id,mode,generation,strict_since)VALUES(true,'fast',6,'2026-09-01')");await both('INSERT INTO youtube_status_frame(id,last_frame,reconcile_generation)VALUES(true,$1,6)',[FRAME]);await both("INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,'fixture','fixture','youtube',true,'approved')",[id(1)]);await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube',$3)",[id(2),id(1),owner]);await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,description,status,concurrent_viewers,has_archive)VALUES($1,$2,'youtube',$3,'metadata','retain this description','scheduled',123,false)",[id(3),id(1),video]);};
    const compare=async()=>{
      const cols='id,platform_video_id,status,youtube_evidence,title,description,concurrent_viewers';
      const times=['actual_start_at','actual_end_at'];
      const p=(await pg.query(`SELECT ${cols},is_hidden::int,hidden_reason,has_archive::int,${times.map(c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`).join(',')} FROM stream ORDER BY id`)).rows;
      const d=(await d1.prepare(`SELECT ${cols},is_hidden,hidden_reason,has_archive,${times.join(',')} FROM public__stream ORDER BY id`).all()).results;assert.deepEqual(d,p);
      for(const [table,projection] of [['stream_status_history','stream_id,from_status,to_status'],['notification_outbox','stream_id,kind'],['stream_viewer_snapshot','stream_id,viewers']])assert.deepEqual((await d1.prepare(`SELECT ${projection} FROM public__${table} ORDER BY ${projection}`).all()).results,(await pg.query(`SELECT ${projection.replaceAll('from_status','from_status::text AS from_status').replaceAll('to_status','to_status::text AS to_status')} FROM ${table} ORDER BY ${projection}`)).rows);
      assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_youtube_status_write').first()).n,0);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_youtube_status_item').first()).n,0);
    };
    const same=async(items=[obs()],options={})=>{const p=(await pg.query('SELECT apply_youtube_status($1,$2::jsonb,$3) AS changed',[options.generation??6,JSON.stringify(items),options.frame===undefined?FRAME:options.frame])).rows[0].changed;const d=await call(items,options);assert.equal(d.error,undefined);assert.equal(d.result,p);await compare();return d;};
    await t.test('positive evidence preserves metadata, exact timestamps, history and one outbox event without viewers or freshness writes',async()=>{
      await setup();assert.equal((await same()).result,1);assert.equal((await same()).result,0);assert.equal((await same([obs({end:'2026-09-27T14:29:59.123457Z',archive:true})])).result,1);assert.equal((await same()).result,0);
      assert.equal((await d1.prepare('SELECT last_polled_at FROM public__channel_platform_link').first()).last_polled_at,null);
    });
    await t.test('provider sub-microsecond timestamps round like PostgreSQL without losing lifecycle order',async()=>{
      for(const fraction of ['1234564','1234565','1234567','1234575','9999995','0000005']){await setup();assert.equal((await same([obs({start:'2026-09-27T14:29:00.'+fraction+'Z'})])).result,1);}
    });
    await t.test('duplicate observations preserve sequential lifecycle semantics and concurrent retries deduplicate transitions',async()=>{
      await setup();assert.equal((await same([obs(),obs({end:'2026-09-27T14:30:01Z',archive:true})])).result,2);
      await setup();const r=await Promise.all(Array.from({length:8},()=>call()));assert.equal(r.reduce((n,r)=>n+r.result,0),1);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__notification_outbox').first()).n,1);
    });
    await t.test('generation, mode, pause, ownership, approval and editorial hide gates match source',async()=>{
      for(const sql of ["UPDATE youtube_status_control SET generation=7","UPDATE youtube_status_control SET mode='legacy'","UPDATE youtube_status_control SET dispatch_paused=true","UPDATE channel SET is_active=false","UPDATE channel SET review_status='rejected'","UPDATE channel_platform_link SET platform_channel_id='other'","UPDATE stream SET is_hidden=true,hidden_reason='upstream_gone'","UPDATE stream SET is_hidden=true,hidden_reason=NULL"]){await setup();await both(sql);assert.equal((await same()).result,0);}
      await setup();await both("UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show'");assert.equal((await same()).result,1);
      await setup();await both("UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show'");assert.equal((await same([obs({end:'2026-09-27T14:30:01Z'})])).result,0);assert.equal((await same([obs({end:'2026-09-27T14:30:01Z',archive:true})])).result,1);
    });
    await t.test('missing evidence and backwards timestamps never fabricate a transition; old starts suppress notification',async()=>{
      await setup();for(const item of [obs({start:null}),obs({start:null,end:'2026-09-27T14:30:01Z'}),obs({end:'2026-09-27T14:29:00.123455Z'}),obs({video:'missing-id'}),obs({start:'infinity'})])assert.equal((await same([item])).result,0);
      assert.equal((await same([obs({start:'2026-09-27T13:59:59Z'})])).result,1);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__notification_outbox').first()).n,0);
    });
    await t.test('frame expiry and any late write failure roll back stream/history/outbox; unknown acknowledgement retains committed state',async()=>{
      await setup();let r=await call([obs()],{finalAt:'2026-09-27T14:30:10.000Z'});assert.match(r.error,/expired/);await compare();
      await d1.prepare("CREATE TRIGGER status_failure BEFORE INSERT ON public__notification_outbox BEGIN SELECT RAISE(ABORT,'fixture status write failed');END").run();r=await call();assert.match(r.error,/fixture status write failed/);await compare();await d1.prepare('DROP TRIGGER status_failure').run();
      r=await call([obs()],{lostAck:true});assert.match(r.error,/lost status/);assert.equal(r.calls,1);assert.equal((await call()).result,0);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__stream_status_history').first()).n,1);
      await setup();r=await call([obs()],{frame:FRAME-1});assert.match(r.error,/expired/);await compare();r=await call([obs()],{frame:FRAME+1});assert.match(r.error,/expired/);await compare();
    });
    await t.test('100-item batch stays bounded, malformed/oversized input is rejected before SQL and missing control is not success',async()=>{
      await setup();const items=Array.from({length:100},()=>obs());const r=await same(items);assert.equal(r.result,1);assert.ok(r.metrics.reduce((n,m)=>n+m.rows_read,0)<3000);t.diagnostic(JSON.stringify({case:'100-duplicate-observations',metrics:r.metrics}));
      for(const [items,options] of [[Array.from({length:101},()=>obs()),{}],[[obs()],{generation:1.5}],[[obs({start:'bad-time'})],{}],[[obs()],{aborted:true}],[[obs({video:'x'.repeat(65536)})],{}]]){const r=await call(items,options);assert.ok(r.error);assert.equal(r.calls,0);}
      await both('DELETE FROM youtube_status_control');assert.ok((await call()).error);
    });
    await t.test('a full 100-video transition preserves every effect within finite local read/write bounds',async()=>{
      await setup();const batch=[obs()];
      for(let n=1;n<100;n++){const v=String(n).padStart(11,'0');await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,has_archive)VALUES($1,$2,'youtube',$3,'metadata','scheduled',false)",[id(100+n),id(1),v]);batch.push(obs({video:v}));}
      const r=await same(batch.reverse());assert.equal(r.result,100);assert.ok(r.metrics.reduce((n,m)=>n+m.rows_read,0)<20000);assert.ok(r.metrics.reduce((n,m)=>n+m.rows_written,0)<3000);t.diagnostic(JSON.stringify({case:'100-distinct-transitions',metrics:r.metrics}));
      assert.equal((await same(batch)).result,0);
    });
    await t.test('the oracle is the pinned source: 0107 apply and unchanged 0097 completion',()=>{
      for(const name of Object.keys(sources)){assert.equal(sourceHashes[name],catalog.functions.find(f=>f.schema==='public'&&f.name===name).definitionMd5,name);assert.equal(sourceHashes[name],youtubeStatusSourceFingerprints[name],name);}
    });
    const live=async(start=START)=>both("UPDATE stream SET status='live',youtube_evidence=1,actual_start_at=$1",[start]);
    const endAt=async()=>(await d1.prepare('SELECT actual_end_at AS e FROM public__stream WHERE id=?').bind(id(3)).first()).e;
    await t.test('a provider-ended withdrawal records both provider times and evidence 2, hides upstream_gone and never notifies',async()=>{
      await setup();assert.equal((await same([ended()])).result,1);assert.equal((await same([ended()])).result,0);assert.equal((await same([obs({end:'2026-09-27T14:29:59Z',archive:true})])).result,0);
      await setup();await live();assert.equal((await same([ended({end:'2026-09-27T15:00:00Z'})])).result,1);assert.equal(await endAt(),'2026-09-27T15:00:00.000000Z');
      await setup();await live();assert.equal((await same([ended({start:'2026-09-27T14:20:00Z',end:'2026-09-27T14:20:00Z'})])).result,1);
      await setup();await live('2026-09-27T14:31:00.000000Z');assert.equal((await same([ended()])).result,1);
      await setup();await live();assert.equal((await same([ended({},{start:'2026-09-27T14:29:00Z',end:null,archive:true})])).result,1);
      await setup();await live();await both("UPDATE stream SET hidden_reason='manual_unhide'");assert.equal((await same([ended()])).result,1);
      assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__notification_outbox').first()).n,0);
    });
    await t.test('an absence ends a live row at the first omission, clamped to the stored start and the commit, keeping evidence',async()=>{
      for(const [start,end,expected] of [[START,'2026-09-27T14:15:00Z','2026-09-27T14:15:00.000000Z'],[START,'2026-09-27T13:50:00Z',START],[START,'2026-09-27T15:00:00Z','2026-09-27T14:30:02.000000Z'],
        [null,'2026-09-27T14:15:00.1234565Z','2026-09-27T14:15:00.123456Z'],[null,'2026-09-27T15:00:00Z','2026-09-27T14:30:02.000000Z'],['2026-09-27T14:30:02.000000Z','2026-09-27T14:00:00Z','2026-09-27T14:30:02.000000Z']]){
        await setup();await live(start);assert.equal((await same([absent({end})])).result,1);assert.equal(await endAt(),expected);assert.equal((await same([absent({end})])).result,0);
      }
      await setup();await live();assert.equal((await same([absent({start:null})])).result,1);
    });
    await t.test('an absence never ends a scheduled row, an item carrying a start, or a row whose stored start is after the commit',async()=>{
      await setup();assert.equal((await same([absent()])).result,0);
      await setup();await live();for(const item of [absent({start:START}),absent({start:'infinity'}),absent({start:'-infinity'})])assert.equal((await same([item])).result,0);
      await setup();await live('2026-09-27T14:30:02.000001Z');assert.equal((await same([absent()])).result,0);
      await setup();await live('2026-09-27T14:31:00.000000Z');assert.equal((await same([absent({end:'2026-09-27T15:00:00Z'})])).result,0);
    });
    await t.test('withdrawals never touch a hidden row, settled evidence or a finished row',async()=>{
      for(const sql of ["UPDATE stream SET is_hidden=true,hidden_reason=NULL","UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show'","UPDATE stream SET is_hidden=true,hidden_reason='upstream_gone'","UPDATE stream SET youtube_evidence=2","UPDATE stream SET status='ended'"])
        for(const item of [ended(),absent()]){await setup();await live();await both(sql);assert.equal((await same([item])).result,0);}
    });
    await t.test('withdrawals keep the generation, mode, pause, ownership and approval gates',async()=>{
      for(const sql of ["UPDATE youtube_status_control SET generation=7","UPDATE youtube_status_control SET mode='legacy'","UPDATE youtube_status_control SET dispatch_paused=true","UPDATE channel SET is_active=false","UPDATE channel SET review_status='rejected'","UPDATE channel_platform_link SET platform_channel_id='other'","UPDATE stream SET platform_video_id='other-video'"])
        for(const item of [ended(),absent()]){await setup();await live();await both(sql);assert.equal((await same([item])).result,0);}
      for(const item of [ended({},{channel:'UC'+'b'.repeat(22)}),absent({},{channel:'UC'+'b'.repeat(22)})]){await setup();await live();assert.equal((await same([item])).result,0);}
    });
    await t.test('invalid withdrawn payloads are skipped like source; unparsable timestamps fail before SQL',async()=>{
      await setup();await live();
      for(const item of [gone({reason:'bogus',end:'2026-09-27T14:15:00Z'}),gone({end:'2026-09-27T14:15:00Z'}),gone({reason:'ENDED',start:'2026-09-27T14:00:00Z',end:'2026-09-27T14:15:00Z'}),gone({reason:5,end:'2026-09-27T14:15:00Z'}),gone({reason:'ended',start:'2026-09-27T14:00:00Z'}),
        ended({end:null}),ended({end:'infinity'}),ended({start:'infinity'}),ended({start:'-infinity'}),ended({start:null}),ended({start:'2026-09-27T14:20:00Z',end:'2026-09-27T14:19:59.999999Z'}),absent({end:'infinity'}),absent({end:'-infinity'}),absent({end:null})])
        assert.equal((await same([item])).result,0);
      for(const item of [ended({start:'bad-time'}),absent({end:'2026-02-30T00:00:00Z'}),gone({reason:'bogus',end:'bad-time'})]){
        await assert.rejects(pg.query('SELECT apply_youtube_status($1,$2::jsonb,$3)',[6,JSON.stringify([item]),FRAME]));const r=await call([item]);assert.ok(r.error);assert.equal(r.calls,0);await compare();
      }
    });
    await t.test('concurrent duplicate withdrawals end a row once; expiry and late failures roll a withdrawal back',async()=>{
      await setup();await live();const r=await Promise.all(Array.from({length:8},()=>call([absent()])));assert.equal(r.reduce((n,r)=>n+r.result,0),1);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__stream_status_history').first()).n,1);
      await setup();await live();let e=await call([ended()],{finalAt:'2026-09-27T14:30:10.000Z'});assert.match(e.error,/expired/);await compare();
      await d1.prepare("CREATE TRIGGER status_failure BEFORE INSERT ON public__stream_status_history BEGIN SELECT RAISE(ABORT,'fixture history write failed');END").run();e=await call([absent()]);assert.match(e.error,/fixture history write failed/);await compare();await d1.prepare('DROP TRIGGER status_failure').run();
    });
    await t.test('a 100-item mix of transitions and withdrawals matches source within bounds and repeats as a no-op',async()=>{
      await setup();const batch=[obs()],v=n=>'mix'+String(n).padStart(8,'0');
      const add=(n,status,evidence,start,hidden=null)=>both(`INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,youtube_evidence,actual_start_at,concurrent_viewers,is_hidden,hidden_reason,has_archive)VALUES($1,$2,'youtube',$3,'metadata',$4,$5,$6,40,${hidden?'true':'false'},$7,false)`,[id(100+n),id(1),v(n),status,evidence,start,hidden==='moderator'?null:hidden]);
      const ends=['2026-09-27T13:50:00Z','2026-09-27T14:15:00Z','2026-09-27T15:00:00Z'];
      const invalid=[gone({reason:'bogus',end:ends[1]}),absent({start:START}),ended({start:'2026-09-27T14:20:00Z',end:'2026-09-27T14:19:00Z'}),ended({start:null}),absent({end:'infinity'})];
      for(let n=1;n<100;n++){const o={video:v(n)};
        if(n<30){await add(n,'scheduled',0,null);batch.push(obs(o));}
        else if(n<40){await add(n,'live',1,START);batch.push(obs({...o,end:'2026-09-27T14:29:30Z',archive:true}));}
        else if(n<60){await add(n,'live',1,START);batch.push(ended({},o));}
        else if(n<65){await add(n,'scheduled',0,null);batch.push(ended({},o));}
        else if(n<85){await add(n,'live',1,n%5?START:null);batch.push(absent({end:ends[n%3]},o));}
        else if(n<90){await add(n,'live',1,START,n%2?'youtube_no_show':'moderator');batch.push(n%2?ended({},o):absent({},o));}
        else if(n<95){await add(n,'scheduled',0,null);batch.push(absent({},o));}
        else {await add(n,'live',1,START);batch.push({...invalid[n-95],video:v(n)});}
      }
      const r=await same(batch.reverse());assert.equal(r.result,85);
      const read=r.metrics.reduce((n,m)=>n+m.rows_read,0),written=r.metrics.reduce((n,m)=>n+m.rows_written,0);
      assert.ok(read<20000,'rows_read '+read);assert.ok(written<3000,'rows_written '+written);t.diagnostic(JSON.stringify({case:'100-mixed-transitions-and-withdrawals',rows_read:read,rows_written:written,metrics:r.metrics}));
      assert.equal((await same(batch)).result,0);
    });
    await t.test('maintenance completion requires the original generation/frame and final deadline',async()=>{
      await setup();const source=async(g=6,f=FRAME)=>(await pg.query('SELECT complete_youtube_status_reconcile($1,$2) AS done',[g,f])).rows[0].done;
      assert.equal((await call([],{complete:true})).result,await source());await both("UPDATE youtube_status_control SET mode='maintenance'");
      for(const [g,f] of [[5,FRAME],[6,FRAME-1],[6,FRAME]])assert.equal((await call([],{complete:true,generation:g,frame:f})).result,await source(g,f));
      await both('UPDATE youtube_status_control SET reconciled_generation=NULL,reconciled_at=NULL');const r=await call([],{complete:true,finalAt:'2026-09-27T14:30:10Z'});assert.match(r.error,/expired/);assert.equal((await d1.prepare('SELECT reconciled_generation FROM public__youtube_status_control').first()).reconciled_generation,null);
    });
  }finally{await pg?.close();await mf.dispose();}
});
