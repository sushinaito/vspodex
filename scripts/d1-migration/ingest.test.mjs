import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {ingestSchemaStatements,INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(require.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=dbRequire('@electric-sql/pglite');
const NOW='2026-09-27T13:10:00.000Z',NOW6='2026-09-27T13:10:00.000000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const opid=(n,at=NOW)=>{const stamp=Date.parse(at).toString(16).padStart(12,'0');return stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-'+String(n).padStart(12,'0');};
const before='2026-09-27T13:08:00.000Z',after='2026-09-27T14:00:00.000Z';
const sample=(extra={})=>({platformVideoId:'abcdefghijk',title:'APEX 配信',description:'fixture',status:'live',scheduledStartAt:null,actualStartAt:before,actualEndAt:null,concurrentViewers:42,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null,...extra});
const args=(streams,extra={})=>({channelId:id(1),platform:'youtube',streams,skipOrphanReconciliation:true,...extra});
const revive=value=>({...value,streams:value.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))});
const names=['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'];
const quote=v=>'"'+v.replaceAll('"','""')+'"';

async function oracleDatabase() {
  const pg=new PGlite();
  try {
  const tables=catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name));
  const enums=new Map(catalog.enums.map(e=>[e.name,e.labels]));
  for(const [name,values]of enums)await pg.exec(`CREATE TYPE ${name} AS ENUM (${values.map(v=>"'"+v+"'").join(',')})`);
  for(const t of tables) {
    const defs=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
    for(const c of t.constraints.filter(c=>c.kind==='p'||c.kind==='u'))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
    await pg.exec(`CREATE TABLE ${quote(t.name)} (${defs.join(',')})`);
    for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  const migration=readFileSync(new URL('../../packages/db/migrations/0098_snapshot_writer_locking.sql',import.meta.url),'utf8');
  for(const name of ['lock_channel_snapshot','youtube_snapshot_state_v2']) {
    const fn=migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))?.[0];assert.ok(fn);await pg.exec(fn);
    const actual=(await pg.query('SELECT md5(pg_get_functiondef(oid)) AS hash FROM pg_proc WHERE proname=$1',[name])).rows[0].hash;
    assert.equal(actual,catalog.functions.find(f=>f.name===name&&f.schema==='public').definitionMd5);
  }
  return pg;
  } catch(error) {await pg.close();throw error;}
}

test('native ingestion rejects drift in its source lifecycle contract',()=>{
  const changed=structuredClone(catalog);changed.functions.find(f=>f.name==='youtube_snapshot_state_v2').definitionMd5='0'.repeat(32);
  assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/ingestion.*drift/i);
});

test('target title provenance is nullable and has no inferred/backfilled default',()=>{
  const columns=catalog.tables.find(t=>t.schema==='public'&&t.name==='stream').columns;
  for(const [name,type]of [['title_observed_at','timestamp with time zone'],['title_observed_hash','text']]){
    const column=columns.find(c=>c.name===name);assert.ok(column,name);assert.equal(column.type,type);assert.equal(column.nullable,true);assert.equal(column.default,null);
  }
});

test('native atomic ingestion against actual PostgreSQL lifecycle and side effects',async t=>{
  const oracleBundle=await build({stdin:{resolveDir:root,contents:`
    import {drizzle} from 'drizzle-orm/pglite';
    import {applyChannelSnapshot} from './packages/db/src/ingest.ts';
    const wrap=pg=>new Proxy(pg,{get(target,key){if(key==='query')return (text,params,opts)=>target.query(text.replaceAll('now()',"TIMESTAMPTZ '${NOW}'"),params,opts);if(key==='transaction')return cb=>target.transaction(tx=>cb(wrap(tx)));const value=target[key];return typeof value==='function'?value.bind(target):value;}});
    export async function apply(pg,args){return applyChannelSnapshot(drizzle(wrap(pg)),args);}
  `},banner:{js:`const NativeDate=globalThis.Date; const Date=class extends NativeDate {constructor(...args){super(...(args.length?args:['${NOW}']));} static now(){return NativeDate.parse('${NOW}');}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,format:'esm',platform:'node',target:'node22'});
  const oracle=await import('data:text/javascript;base64,'+Buffer.from(oracleBundle.outputFiles[0].text).toString('base64'));
  const bundle=await build({stdin:{resolveDir:root,contents:`
    import {prepareChannelSnapshot,applyChannelSnapshot} from './packages/db/src/d1/index.ts';
    export default {async fetch(request,env){
      const data=await request.json();let batches=0;let metrics=[];const db={prepare:q=>env.DB.prepare(q.replaceAll("(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')","'${NOW6}'")),batch:async q=>{batches++;const result=await env.DB.batch(q);metrics=result.map(r=>r.meta);if(data.failAfterCommit)throw Error('fixture lost acknowledgement');return result}};
      try {
        const args={...data.args,streams:data.args.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))};
        let command=await prepareChannelSnapshot(args,{id:data.id,issuedAt:new Date(data.issuedAt)});
        if(data.tamper){const body=JSON.parse(command.payload);if(data.tamper==='title-hash')body.streams[0].titleObservedHash='0'.repeat(32);else body.skipOrphanReconciliation='true';const payload=JSON.stringify(body);const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(payload));command={...command,payload,requestHash:[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,'0')).join('')};}
        const result=await applyChannelSnapshot(db,command);
        return Response.json({result,batches,metrics});
      }catch(error){return Response.json({error:error.message,batches});}
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,format:'esm',platform:'browser',target:'es2022',metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
  assert.ok(!Object.keys(bundle.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|\/node_modules\/drizzle-orm\/postgres-js\//.test(p)));
  assert.ok(!Object.keys(bundle.metafile.inputs).includes('packages/db/src/schema.ts'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'ingest',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'ingest-local'}}]}),telemetry:{enabled:false}});
  let pg;let operation=100;
  try {
    pg=await oracleDatabase();
    const d1=await mf.getD1Database('DB');
    const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
    assert.ok(ingestSchemaStatements.every(statement=>plan.statements.some(s=>s.id===statement.id&&s.sql===statement.sql)),'the complete local schema includes the native ingestion protocol');
    for(const s of plan.statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();
    const call=async(input,opts={})=>{
      const response=await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({args:input,id:opts.id??opid(operation++,opts.issuedAt??NOW),issuedAt:opts.issuedAt??NOW,failAfterCommit:opts.failAfterCommit,tamper:opts.tamper})});
      assert.equal(response.status,200);return response.json();
    };
    const setup=async(mode='legacy')=>{
      await pg.exec('TRUNCATE stream,stream_status_history,stream_viewer_snapshot,notification_outbox,channel,channel_platform_link,youtube_status_control');
      for(const table of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control'])await d1.prepare('DELETE FROM public__'+table).run();
      await d1.prepare('DELETE FROM app_ingest_operation').run();
      await pg.query("INSERT INTO channel(id,slug,display_name,primary_platform)VALUES($1,'fixture','fixture','youtube')",[id(1)]);
      await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform)VALUES(?,'fixture','fixture','youtube')").bind(id(1)).run();
      await pg.query('INSERT INTO youtube_status_control(id,mode,strict_since)VALUES(true,$1,$2)',[mode,mode==='legacy'?null:'2026-09-27']);
      await d1.prepare('INSERT INTO public__youtube_status_control(id,mode,strict_since)VALUES(1,?,?)').bind(mode,mode==='legacy'?null:'2026-09-27').run();
    };
    const apply=async(input)=>{
      const expected=await oracle.apply(pg,revive(input));const actual=await call(input);
      assert.equal(actual.error,undefined);assert.deepEqual(actual.result,expected);assert.equal(actual.batches,1);return actual;
    };
    const state=async()=>{
      const cols=['platform_video_id','title','description','status','is_hidden','hidden_reason','is_members_only','has_archive','game_name_raw','topic_slug','concurrent_viewers','youtube_evidence','title_observed_hash'];
      const times=['scheduled_start_at','actual_start_at','actual_end_at','title_observed_at'];
      const expected=(await pg.query(`SELECT ${cols.join(',')},${times.map(c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`).join(',')} FROM stream ORDER BY platform_video_id`)).rows;
      const actual=(await d1.prepare(`SELECT ${[...cols,...times].join(',')} FROM public__stream ORDER BY platform_video_id`).all()).results;
      for(const row of actual)for(const key of ['is_hidden','is_members_only','has_archive'])row[key]=Boolean(row[key]);
      assert.deepEqual(actual,expected);
      for(const [table,projection]of [['stream_status_history','s.platform_video_id,h.from_status,h.to_status'],['notification_outbox','s.platform_video_id,h.kind']]) {
        const expected=(await pg.query(`SELECT ${projection} FROM ${table} h JOIN stream s ON s.id=h.stream_id ORDER BY 1,2 NULLS FIRST${table==='stream_status_history'?',3':''}`)).rows;
        const actual=(await d1.prepare(`SELECT ${projection} FROM public__${table} h JOIN public__stream s ON s.id=h.stream_id ORDER BY 1,2 NULLS FIRST${table==='stream_status_history'?',3':''}`).all()).results;
        assert.deepEqual(actual.map(r=>JSON.stringify(r)).sort(),expected.map(r=>JSON.stringify(r)).sort());
      }
    };
    await t.test('exact UTF-8 title hash and receipt stamp match source; no-op/status updates never renew them',async()=>{
      for(const title of ['', 'abc', '猫汰つな ガール 😀', 'Ａ'.repeat(257)]){
        await setup();const input=args([sample({title})]);await apply(input);await state();
        const expectedHash=createHash('md5').update(title).digest('hex');
        assert.deepEqual(await d1.prepare('SELECT title_observed_at,title_observed_hash FROM public__stream').first(),{title_observed_at:NOW6,title_observed_hash:expectedHash});
        for(const sql of ["UPDATE stream SET title_observed_at='2026-09-27T12:00:00.123456Z'", "UPDATE stream SET status='ended',updated_at='2026-09-27T14:00:00.000000Z'"]){await pg.exec(sql);await d1.prepare(sql.replace('UPDATE stream','UPDATE public__stream')).run();}
        assert.equal(await d1.prepare('SELECT title_observed_at FROM public__stream').first('title_observed_at'),'2026-09-27T12:00:00.123456Z');
        await apply(args([sample({title,status:'ended'})]));await state();
        assert.equal(await d1.prepare('SELECT title_observed_at FROM public__stream').first('title_observed_at'),'2026-09-27T12:00:00.123456Z');
        await apply(args([sample({title:title+' changed',status:'ended'})]));await state();
        assert.equal(await d1.prepare('SELECT title_observed_at FROM public__stream').first('title_observed_at'),NOW6);
      }
      await setup();const original='2026-09-27T13:09:58.000Z',input=args([sample()]),key=opid(operation++,original);
      assert.equal((await call(input,{id:key,issuedAt:original})).error,undefined);
      assert.equal(await d1.prepare('SELECT title_observed_at FROM public__stream').first('title_observed_at'),'2026-09-27T13:09:58.000000Z');
      assert.equal((await call(input,{id:key,issuedAt:original})).error,undefined);
      const forged=await call(input,{tamper:'title-hash'});assert.ok(forged.error);assert.equal(forged.batches,0);
    });
    await t.test('all canonical PostgreSQL UUID bit patterns remain valid channel identities',async()=>{
      for(const channelId of ['00000000-0000-0000-0000-000000000000','11111111-1111-1111-1111-111111111111','ffffffff-ffff-ffff-ffff-ffffffffffff']) {
        await setup();await pg.query('UPDATE channel SET id=$1',[channelId]);await d1.prepare('UPDATE public__channel SET id=?').bind(channelId).run();
        await apply(args([sample()],{channelId}));await state();assert.equal(await d1.prepare('SELECT channel_id FROM public__stream').first('channel_id'),channelId);
      }
    });
    await t.test('legacy and strict scheduled/live/ended transitions preserve DTO counters and side effects',async()=>{
      for(const mode of ['legacy','fast']) {
        await setup(mode);
        for(const s of [sample({status:'scheduled',scheduledStartAt:after,actualStartAt:null,concurrentViewers:null}),sample(),sample({status:'ended',actualEndAt:'2026-09-27T13:09:00.000Z',concurrentViewers:null})]) {await apply(args([s]));await state();}
      }
    });
    await t.test('notification freshness boundaries and members-only update policy match PostgreSQL',async()=>{
      for(const mode of ['legacy','fast']) {
        await setup(mode);
        for(const [n,start]of ['2026-09-27T12:40:00.000Z','2026-09-27T12:39:59.999Z','2026-09-27T13:10:00.001Z',null].entries()) {
          await apply(args([sample({platformVideoId:'boundary-'+n,actualStartAt:start})]));
        }
        await apply(args([sample({platformVideoId:'boundary-0',actualStartAt:'2026-09-27T12:40:00.000Z',isMembersOnly:true})]));
        await state();assert.equal(await d1.prepare("SELECT count(*)n FROM public__notification_outbox WHERE kind='live'").first('n'),1);
        assert.equal(await d1.prepare("SELECT is_members_only FROM public__stream WHERE platform_video_id='boundary-0'").first('is_members_only'),0);
      }
    });
    await t.test('strict lower/equal evidence retains exact stored microseconds and moderator hides',async()=>{
      await setup('fast');await apply(args([sample({status:'ended',actualEndAt:'2026-09-27T13:09:00.654Z'})]));
      await pg.exec("UPDATE stream SET actual_start_at='2026-09-27T13:08:00.123456Z',actual_end_at='2026-09-27T13:09:00.654321Z',is_hidden=true,hidden_reason=NULL");
      await d1.prepare("UPDATE public__stream SET actual_start_at='2026-09-27T13:08:00.123456Z',actual_end_at='2026-09-27T13:09:00.654321Z',is_hidden=1,hidden_reason=NULL").run();
      for(const s of [sample({concurrentViewers:0}),sample({status:'ended',actualStartAt:'2026-09-27T13:08:00.123Z',actualEndAt:'2026-09-27T13:09:00.654Z'}),sample({title:'metadata only'})]) {await apply(args([s]));await state();}
    });
    await t.test('unchanged live rows avoid update churn while every new poll still samples viewers',async()=>{
      await setup('fast');await apply(args([sample()]));
      await d1.prepare('CREATE TABLE test_stream_writes(n INTEGER)').run();
      await d1.prepare('CREATE TRIGGER test_stream_writes AFTER UPDATE ON public__stream BEGIN INSERT INTO test_stream_writes VALUES(1); END').run();
      try {await apply(args([sample()]));assert.equal(await d1.prepare('SELECT count(*)n FROM test_stream_writes').first('n'),0);
        assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_viewer_snapshot').first('n'),2);
      }finally{await d1.prepare('DROP TRIGGER test_stream_writes').run();await d1.prepare('DROP TABLE test_stream_writes').run();}
    });
    await t.test('legacy rejected live cannot resurrect or unhide a confirmed end',async()=>{
      await setup();await apply(args([sample({status:'ended',actualEndAt:'2026-09-27T13:09:00.000Z',concurrentViewers:null})]));
      await pg.exec("UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show'");await d1.prepare("UPDATE public__stream SET is_hidden=1,hidden_reason='youtube_no_show'").run();
      await apply(args([sample({concurrentViewers:null})]));await state();
      await apply(args([sample({title:'new title',concurrentViewers:null})]));await state();
      await apply(args([sample({concurrentViewers:0})]));await state();
    });
    await t.test('automatic reschedule hides, primary description and once-daily media retain policy',async()=>{
      await setup();await apply(args([sample({status:'scheduled',actualStartAt:null,scheduledStartAt:before})]));
      await pg.exec("UPDATE stream SET is_hidden=true,hidden_reason='youtube_no_show'");await d1.prepare("UPDATE public__stream SET is_hidden=1,hidden_reason='youtube_no_show'").run();
      await apply(args([sample({status:'scheduled',actualStartAt:null,scheduledStartAt:after})],{channelMeta:{description:'Primary',avatarUrl:'https://example.test/avatar.png'}}));await state();
      await apply(args([],{platform:'twitch',channelMeta:{description:'Secondary',avatarUrl:'https://example.test/other.png'}}));
      const expected=(await pg.query('SELECT description,avatar_url FROM channel')).rows;
      assert.deepEqual((await d1.prepare('SELECT description,avatar_url FROM public__channel').all()).results,expected);
    });
    // Worker request cadence (R2): a poll inside the six-hour metadata window
    // applies streams without channelMeta. Profile fields must stay untouched.
    await t.test('an apply without channel metadata leaves description, avatar, banner and media refresh untouched',async()=>{
      for(const meta of [undefined,{}]){
        await setup();const stamp6='2026-09-26T00:00:00.000000Z';
        await pg.query("UPDATE channel SET description='Kept',avatar_url='https://example.test/kept.png',banner_url='https://example.test/banner.png',media_refreshed_at=$1",[stamp6]);
        await d1.prepare("UPDATE public__channel SET description='Kept',avatar_url='https://example.test/kept.png',banner_url='https://example.test/banner.png',media_refreshed_at=?").bind(stamp6).run();
        await apply(args([sample()],meta===undefined?{}:{channelMeta:meta}));await state();
        const expected=(await pg.query(`SELECT description,avatar_url,banner_url,to_char(media_refreshed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS media_refreshed_at FROM channel`)).rows;
        assert.deepEqual(expected,[{description:'Kept',avatar_url:'https://example.test/kept.png',banner_url:'https://example.test/banner.png',media_refreshed_at:stamp6}]);
        assert.deepEqual((await d1.prepare('SELECT description,avatar_url,banner_url,media_refreshed_at FROM public__channel').all()).results,expected);
      }
    });
    await t.test('Twitch orphan end, archive/category retention and schedule-placeholder filtering',async()=>{
      await setup();const input=args([sample({gameNameRaw:'VALORANT',hasArchive:false})],{platform:'twitch'});
      await apply(input);await apply(args([sample({hasArchive:true})],{platform:'twitch'}));await state();
      await apply(args([sample({platformVideoId:'schedule:old',status:'scheduled',actualStartAt:null})],{platform:'twitch',skipOrphanReconciliation:false}));await state();
    });
    await t.test('replay returns the saved result, different payload under one id fails, and input is erased',async()=>{
      await setup();const key=opid(operation++),input=args([sample()]);const first=await call(input,{id:key});assert.equal(first.error,undefined);
      const beforeRows=(await d1.prepare('SELECT (SELECT count(*) FROM public__stream_status_history)h,(SELECT count(*) FROM public__stream_viewer_snapshot)v,(SELECT count(*) FROM public__notification_outbox)n').first());
      assert.deepEqual((await call(input,{id:key})).result,first.result);
      const retimed=await call(input,{id:key,issuedAt:'2026-09-27T13:10:01.000Z'});assert.ok(retimed.error);assert.equal(retimed.batches,0,'a forgotten receipt cannot be revived by changing its timestamp');
      const mismatch=await call(args([sample({title:'different'})]),{id:key});assert.ok(mismatch.error);
      assert.deepEqual(await d1.prepare('SELECT (SELECT count(*) FROM public__stream_status_history)h,(SELECT count(*) FROM public__stream_viewer_snapshot)v,(SELECT count(*) FROM public__notification_outbox)n').first(),beforeRows);
      assert.deepEqual(await d1.prepare('SELECT input,state FROM app_ingest_operation WHERE id=?').bind(key).first(),{input:null,state:null});
    });
    await t.test('a lost acknowledgement recovers the original receipt without repeating effects',async()=>{
      await setup();const key=opid(operation++),input=args([sample()]);
      const lost=await call(input,{id:key,failAfterCommit:true});assert.match(lost.error,/lost acknowledgement/);assert.equal(lost.batches,1);
      const recovered=await call(input,{id:key});assert.equal(recovered.error,undefined);assert.equal(recovered.result.inserted,1);assert.equal(recovered.result.transitions,1);
      assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_viewer_snapshot').first('n'),1);
      assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_status_history').first('n'),1);
    });
    await t.test('finite receipt capacity and cleanup bound are enforced by the actual database',async()=>{
      await setup();const seed=await call(args([]));assert.equal(seed.error,undefined);
      await d1.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<4095)
        INSERT INTO app_ingest_operation(id,request_hash,created_at,expires_at,input,state,result)
        SELECT 'fixture-'||v,printf('%064d',0),'${NOW6}','2026-09-27T13:20:00.000000Z',NULL,NULL,'{}' FROM n`).run();
      const full=await call(args([sample()]));assert.match(full.error,/capacity/);assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream').first('n'),0);
      await d1.prepare("UPDATE app_ingest_operation SET expires_at='2026-09-27T12:00:00.000000Z' WHERE id LIKE 'fixture-%'").run();
      const admitted=await call(args([]));assert.equal(admitted.error,undefined);
      assert.equal(await d1.prepare('SELECT count(*)n FROM app_ingest_operation').first('n'),4096-256+1);
    });
    await t.test('maximum admitted snapshot stays bounded and unchanged ended rows are not rewritten',async()=>{
      await setup();const input=args(Array.from({length:1000},(_,i)=>sample({platformVideoId:'fixture-'+i,status:'ended',actualEndAt:'2026-09-27T13:09:00.000Z',concurrentViewers:null})));
      const started=performance.now();const first=await call(input);assert.equal(first.error,undefined);assert.equal(first.result.inserted,1000);
      const second=await call(input);assert.equal(second.error,undefined);assert.equal(second.result.visibleChanges,0);
      assert.ok(second.metrics.reduce((n,m)=>n+m.rows_read,0)<50000,'unchanged snapshot must use linear bounded reads, not quadratic JSON joins');
      const writes=second.metrics.reduce((n,m)=>n+m.rows_written,0);assert.ok(writes<30,'only bounded receipt bookkeeping may write for unchanged ended rows');
      console.log('D1 ingestion local bounds',JSON.stringify({streams:1000,elapsedMs:Math.round(performance.now()-started),initial:first.metrics.map(m=>({read:m.rows_read,written:m.rows_written})),unchanged:second.metrics.map(m=>({read:m.rows_read,written:m.rows_written}))}));
    });
    await t.test('late side-effect failure rolls back metadata, streams, history and receipt together',async()=>{
      await setup();await d1.prepare("CREATE TRIGGER fail_notification BEFORE INSERT ON public__notification_outbox BEGIN SELECT RAISE(ABORT,'fixture late failure'); END").run();
      try {const r=await call(args([sample()],{channelMeta:{description:'rollback'}}));assert.ok(r.error);assert.equal(r.batches,1);
        for(const table of ['public__stream','public__stream_status_history','public__stream_viewer_snapshot','app_ingest_operation'])assert.equal(await d1.prepare('SELECT count(*)n FROM '+table).first('n'),0);
        assert.equal(await d1.prepare('SELECT description FROM public__channel').first('description'),null);
      }finally{await d1.prepare('DROP TRIGGER fail_notification').run();}
    });
    await t.test('competing initial snapshots serialize; history and notification are not duplicated',async()=>{
      await setup('fast');const results=await Promise.all(Array.from({length:12},()=>call(args([sample()]))));
      for(const r of results){assert.equal(r.error,undefined);assert.equal(r.batches,1);}
      assert.equal(results.reduce((n,r)=>n+r.result.inserted,0),1);assert.equal(results.reduce((n,r)=>n+r.result.transitions,0),1);
      assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_status_history').first('n'),1);assert.equal(await d1.prepare('SELECT count(*)n FROM public__notification_outbox').first('n'),1);
    });
    await t.test('missing control, duplicate identities, invalid data and over-limit inputs cannot partially write',async()=>{
      await setup();await d1.prepare('DELETE FROM public__youtube_status_control').run();assert.ok((await call(args([]))).error);
      for(const input of [args([sample(),sample()]),args([sample({actualStartAt:'invalid'})]),args([sample({title:'x'.repeat(1024*1024)})]),args(Array.from({length:1001},(_,i)=>sample({platformVideoId:String(i)})))]) {
        const result=await call(input);assert.ok(result.error);assert.equal(result.batches,0);
      }
      assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream').first('n'),0);
    });
    await t.test('saved commands are fully revalidated even when malformed payloads have a matching hash',async()=>{
      await setup();await apply(args([sample()]));
      const changed=await call(args([]),{tamper:true});assert.ok(changed.error);assert.equal(changed.batches,0);
      assert.equal(await d1.prepare('SELECT status FROM public__stream').first('status'),'live');
    });
    await t.test('receipt retention covers the full original issue window despite permitted clock skew',async()=>{
      await setup();const issuedAt='2026-09-27T13:00:04.000Z',key=opid(operation++,issuedAt),input=args([sample()]);
      const first=await call(input,{id:key,issuedAt});assert.equal(first.error,undefined);
      // A legitimate earlier commit: server 12:59:59, client issue clock five
      // seconds ahead. At 13:10 the original command still has four seconds.
      await d1.prepare("UPDATE app_ingest_operation SET created_at='2026-09-27T12:59:59.000000Z' WHERE id=?").bind(key).run();
      const replay=await call(input,{id:key,issuedAt});assert.equal(replay.error,undefined);assert.deepEqual(replay.result,first.result);
      assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_viewer_snapshot').first('n'),1);
    });
    await t.test('expired operations fail instead of replaying after their receipt retention window',async()=>{
      await setup();const r=await call(args([sample()]),{issuedAt:'2026-09-27T12:59:59.000Z'});assert.ok(r.error);assert.equal(r.batches,1);assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream').first('n'),0);
    });
  } finally {await pg?.close();await mf.dispose();}
});
