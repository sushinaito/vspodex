import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';

// staging 3fc9ba53: a transient admission failure earns one early retry per
// failure streak; the failed attempt then leaves last_polled_at untouched.
// The ACTUAL poll.ts runs three times over the same provider script: its
// PostgreSQL lease mode and its legacy transaction mode against PGlite (the
// oracle), and its native store against local workerd D1. Only providers,
// logging and revalidation transport are fixtures. Each mode imports its own
// module instance, so each has its own in-memory early-retry state.
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-30T14:00:00.000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const TABLES=['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'];
const row={link_id:id(101),channel_id:id(1),platform:'youtube',platform_channel_id:'provider-1',last_polled_at:null,poll_interval_seconds:300};
const stream=()=>({platformVideoId:'video000001',title:'配信 1',description:null,status:'live',scheduledStartAt:null,
  actualStartAt:new Date(Date.parse(NOW)-60000),actualEndAt:null,concurrentViewers:42,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null});

async function createOracle(){
  const pg=new PGlite();
  try{
    for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
    for(const t of catalog.tables.filter(t=>t.schema==='public'&&TABLES.includes(t.name))){
      const cols=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
      for(const c of t.constraints.filter(c=>c.kind==='p'||c.kind==='u'))cols.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
      await pg.exec(`CREATE TABLE ${quote(t.name)} (${cols.join(',')})`);
      for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
    }
    const migration=readFileSync(root+'packages/db/migrations/0098_snapshot_writer_locking.sql','utf8');
    for(const name of ['lock_channel_snapshot','youtube_snapshot_state_v2']){
      await pg.exec(migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))[0]);
      assert.equal((await pg.query('SELECT md5(pg_get_functiondef(oid)) hash FROM pg_proc WHERE proname=$1',[name])).rows[0].hash,catalog.functions.find(f=>f.name===name).definitionMd5);
    }
    return pg;
  }catch(e){await pg.close();throw e;}
}

test('actual poll.ts early retry: PostgreSQL lease and legacy modes and native D1 agree step by step',{timeout:180000},async t=>{
  const f=globalThis.__pollEarlyRetry={now:Date.parse(NOW),pgDb:null,pgCalls:0,providerCalls:0,fetch:null,logs:[]};
  const dir=mkdtempSync(tmpdir()+'/d1-poll-early-retry-');
  let mf,pg;
  try{
    const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:`
      export {pollOneChannel} from './apps/worker/src/cli/poll.ts';
      export {createD1PollStore} from './apps/worker/src/lib/d1-poll-store.ts';
      export {PlatformError} from '@tsukimi/platform';
      export {QueryDeadlineError} from './packages/db/src/query-deadline.ts';
      import {drizzle} from 'drizzle-orm/pglite';
      const clockSql=()=>"TIMESTAMPTZ '"+new globalThis.__pollEarlyRetryNativeDate(globalThis.__pollEarlyRetry.now).toISOString()+"'";
      const wrapPg=pg=>new Proxy(pg,{get(target,key){if(key==='query')return async(text,params,opts)=>{text=text.replaceAll('clock_timestamp()',clockSql()).replaceAll('now()',clockSql());if(text.startsWith('SET LOCAL')){await target.exec(text);return {rows:[]};}return target.query(text,params,opts);};if(key==='transaction')return cb=>target.transaction(tx=>cb(wrapPg(tx)));const v=target[key];return typeof v==='function'?v.bind(target):v;}});
      const wrapDb=db=>new Proxy(db,{get(target,key){if(key==='execute')return async q=>(await target.execute(q)).rows;if(key==='transaction')return cb=>target.transaction(tx=>cb(wrapDb(tx)));const v=target[key];return typeof v==='function'?v.bind(target):v;}});
      export const sourceDb=pg=>wrapDb(drizzle(wrapPg(pg)));
    `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],
      define:{'process.env.POLL_BATCH_SIZE':'"20"','process.env.POLL_TICK_MS':'"5000"'},
      banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;globalThis.__pollEarlyRetryNativeDate??=NativeDate;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__pollEarlyRetry.now]));}static now(){return globalThis.__pollEarlyRetry.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`},
      plugins:[{name:'offline-poll',setup(b){
        b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
        b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
        b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')?{path:'revalidate',namespace:'fixture'}:undefined);
        b.onResolve({filter:/^@tsukimi\/platform$/},()=>({path:'platform',namespace:'fixture'}));
        b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='db'
          ? `export function db(){const f=globalThis.__pollEarlyRetry;if(!f.pgDb){f.pgCalls++;throw Error('PostgreSQL fallback forbidden');}return f.pgDb;}export async function closeDb(){}`
          : a.path==='log' ? `export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...args)=>globalThis.__pollEarlyRetry.logs.push({k,args})]));export async function sleep(){}`
          : a.path==='revalidate' ? `export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(){}`
          : `export * from './packages/platform/src/index.ts';const adapter=platform=>({async fetchChannelSnapshot(key,options,request){const f=globalThis.__pollEarlyRetry;f.providerCalls++;return f.fetch(platform,key,options,request);}});export const youtubeAdapter=adapter('youtube'),twitchAdapter=adapter('twitch');`}));
      }}]});
    writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);
    const url=pathToFileURL(dir+'/runtime.mjs').href;
    pg=await createOracle();
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'poll-early-retry',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'poll-early-retry'}}]}),telemetry:{enabled:false}});
    const d1=await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(now TEXT NOT NULL)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(stamp(f.now)).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,/^CREATE TRIGGER/i.test(s.sql)?'(SELECT now FROM fixture_clock)':"'"+stamp(f.now)+"'")).run();
    let nativeCalls=0;const originals=new WeakMap();
    const wrap=s=>{const w={bind:(...v)=>wrap(s.bind(...v)),all:async()=>{nativeCalls++;return s.all();}};originals.set(w,s);return w;};
    const binding={prepare:sql=>{let fixtureSQL=sql.replaceAll(INGEST_CLOCK_SQL,'(SELECT now FROM fixture_clock)');
      if(fixtureSQL.includes('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)'))fixtureSQL=fixtureSQL.replace('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)','INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll,created_at)').replace('SELECT ?,?,?,?,?','SELECT ?,?,?,?,?,(SELECT now FROM fixture_clock)');
      return wrap(d1.prepare(fixtureSQL));},batch:async statements=>{nativeCalls++;return d1.batch(statements.map(s=>originals.get(s)));}};

    const setClock=async ms=>{f.now=ms;await d1.prepare('UPDATE fixture_clock SET now=?').bind(stamp(ms)).run();};
    const setup=async mode=>{
      await setClock(Date.parse(NOW));f.pgCalls=0;f.providerCalls=0;f.logs=[];nativeCalls=0;
      if(mode==='native'){
        for(const table of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control'])await d1.prepare('DELETE FROM public__'+table).run();
        await d1.prepare('DELETE FROM app_ingest_operation').run();
        await d1.prepare("INSERT INTO public__youtube_status_control(id,mode)VALUES(1,'legacy')").run();
        await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES(?,'fixture-1','fixture 1','youtube',1,'approved')").bind(row.channel_id).run();
        await d1.prepare('INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds)VALUES(?,?,?,?,300)').bind(row.link_id,row.channel_id,row.platform,row.platform_channel_id).run();
      }else{
        await pg.exec('TRUNCATE '+TABLES.join(','));
        await pg.exec("INSERT INTO youtube_status_control(id,mode)VALUES(true,'legacy')");
        await pg.query("INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,'fixture-1','fixture 1','youtube',true,'approved')",[row.channel_id]);
        await pg.query('INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds)VALUES($1,$2,$3,$4,300)',[row.link_id,row.channel_id,row.platform,row.platform_channel_id]);
      }
    };
    const linkState=async mode=>mode==='native'
      ? d1.prepare('SELECT last_polled_at,last_successful_poll_at,poll_interval_seconds,poll_lease_owner,poll_lease_expires_at FROM public__channel_platform_link WHERE id=?').bind(row.link_id).first()
      : (await pg.query(`SELECT ${['last_polled_at','last_successful_poll_at'].map(c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`).join(',')},poll_interval_seconds,poll_lease_owner,poll_lease_expires_at FROM channel_platform_link WHERE id=$1`,[row.link_id])).rows[0];

    // One step = optional clock advance, one provider behaviour, one actual pollOneChannel.
    const steps=runtime=>[
      {advance:0,name:'first admission deadline earns the early retry',fail:()=>new runtime.QueryDeadlineError(900)},
      {advance:0,name:'second admission deadline in the streak takes the ordinary cadence',fail:()=>new runtime.QueryDeadlineError(900)},
      {advance:0,name:'not due after the stamped failure',fail:()=>new Error('must not be fetched')},
      {advance:301000,name:'success settles the streak'},
      {advance:31000,name:'a new streak earns a new early retry',fail:()=>new runtime.QueryDeadlineError(900)},
      {advance:0,name:'any failure after the retry stamps cadence',fail:()=>new Error('provider unavailable')},
      {advance:31000,name:'a deadline wrapped as a cause is still transient',fail:()=>new Error('admission failed',{cause:new runtime.QueryDeadlineError(900)})},
      {advance:0,name:'quota refusal settles the streak and stamps cadence',fail:()=>new runtime.PlatformError('quota',null,'quota_exceeded')},
      {advance:31000,name:'after a settled streak the next deadline retries early again',fail:()=>new runtime.QueryDeadlineError(900)},
      {advance:0,name:'the failure after that early retry stamps cadence',fail:()=>new Error('provider unavailable')},
      {advance:31000,name:'a non-transient first failure stamps cadence',fail:()=>new Error('provider unavailable')},
      {advance:31000,name:'a later success restores the ordinary state'},
    ];
    const run=async mode=>{
      // A fresh module instance per mode: its own early-retry memory.
      const runtime=await import(url+'?'+mode);
      await setup(mode);process.env.POLL_LEASES_ENABLED=mode==='lease'?'1':'0';
      const store=mode==='native'?runtime.createD1PollStore(binding,async()=>{throw Error('quota snapshot not used by one channel');}):undefined;
      const trace=[];
      for(const step of steps(runtime)){
        if(step.advance)await setClock(f.now+step.advance);
        const before=f.providerCalls;
        f.fetch=async(platform,key,options)=>{assert.equal(platform,row.platform);assert.equal(key,row.platform_channel_id);if(step.fail)throw step.fail();return {channel:{},streams:[stream()]};};
        f.pgDb=mode==='native'?null:runtime.sourceDb(pg);
        const verdict=await runtime.pollOneChannel({...row},new AbortController().signal,store);
        f.pgDb=null;
        trace.push({step:step.name,at:stamp(f.now),fetched:f.providerCalls-before,verdict,link:await linkState(mode)});
      }
      if(mode==='native')assert.equal(f.pgCalls,0,'native mode never reaches PostgreSQL');
      return trace;
    };
    const traces={};
    for(const mode of ['lease','legacy','native'])traces[mode]=await run(mode);
    t.diagnostic(JSON.stringify({nativeCalls,steps:traces.native.length}));

    await t.test('native steps equal the actual PostgreSQL lease path',()=>assert.deepEqual(traces.native,traces.lease));
    await t.test('the PostgreSQL legacy transaction path agrees with the lease path',()=>assert.deepEqual(traces.legacy,traces.lease));
    await t.test('the shared trace honours retryEarly exactly as poll-early-retry.ts describes',()=>{
      const at=n=>traces.native[n].at,lp=n=>traces.native[n].link.last_polled_at,verdict=n=>traces.native[n].verdict.outcome;
      assert.deepEqual(traces.native.map(s=>s.fetched),[1,1,0,1,1,1,1,1,1,1,1,1]);
      assert.deepEqual(traces.native.map((_,n)=>verdict(n)),['adapter_failed','adapter_failed','locked','success','adapter_failed','adapter_failed','adapter_failed','quota_deferred','adapter_failed','adapter_failed','adapter_failed','success']);
      assert.equal(lp(0),null,'first early retry leaves the never-polled link due');
      assert.equal(lp(1),at(1));assert.equal(lp(2),at(1));
      assert.equal(lp(3),at(3));assert.equal(traces.native[3].link.last_successful_poll_at,at(3));assert.equal(traces.native[3].link.poll_interval_seconds,30);
      assert.equal(lp(4),at(3),'retry after success keeps the success stamp');
      assert.equal(lp(5),at(5));assert.equal(lp(6),at(5));assert.equal(lp(7),at(7));assert.equal(lp(8),at(7));assert.equal(lp(9),at(9));assert.equal(lp(10),at(10));
      assert.equal(lp(11),at(11));assert.equal(traces.native[11].link.last_successful_poll_at,at(11));
      for(const [n,s] of traces.native.entries()){assert.equal(s.link.poll_lease_owner,null,'step '+n+' released');assert.equal(s.link.poll_lease_expires_at,null);if(n>3&&n<11)assert.equal(s.link.last_successful_poll_at,at(3),'failures never advance the success clock');}
    });
  }finally{await mf?.dispose();await pg?.close();delete globalThis.__pollEarlyRetry;delete globalThis.__pollEarlyRetryNativeDate;delete process.env.POLL_LEASES_ENABLED;rmSync(dir,{recursive:true,force:true});}
});
