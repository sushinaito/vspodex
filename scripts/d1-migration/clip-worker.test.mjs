import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild'),dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url)),{PGlite}=dbRequire('@electric-sql/pglite'),ts=dbRequire('typescript');
const NOW='2026-09-28T14:30:00.000Z',NOW6=NOW.replace('.000Z','.000000Z'),DAY='2026-09-28';
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')",clockMS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const names=['channel','channel_platform_link','clip_channel','websub_event','youtube_status_control','youtube_admission_day','youtube_quota_usage','clip_rss_fallback_budget'];
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
async function oracle(){const pg=new PGlite();try{for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=t.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()','test_now()').replaceAll('clock_timestamp()','test_now()'):''}`);for(const c of t.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);await pg.exec(`CREATE TABLE ${q(t.name)} (${defs.join(',')})`);for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}
  const source=readFileSync(root+'packages/db/migrations/0097_youtube_status_admission.sql','utf8');await pg.exec(source.match(/CREATE OR REPLACE FUNCTION public\.youtube_accounted_units\([\s\S]*?AS \$\$[\s\S]*?\$\$;/)[0]);return pg;
}catch(e){await pg.close();throw e;}}
function find(root,predicate){let result;const visit=n=>{if(!result&&predicate(n))result=n;if(!result)ts.forEachChild(n,visit);};visit(root);assert.ok(result);return result;}
const fallbackSource=ts.createSourceFile('fallback.ts',readFileSync(root+'apps/worker/src/lib/clip/rss-fallback-budget.ts','utf8'),ts.ScriptTarget.Latest,true);
const reservation=find(fallbackSource,n=>ts.isTaggedTemplateExpression(n)&&n.getText().includes('INSERT INTO clip_rss_fallback_budget')).getText();
const pushText=readFileSync(root+'apps/worker/src/lib/clip/push-drain.ts','utf8'),pushSource=ts.createSourceFile('push.ts',pushText,ts.ScriptTarget.Latest,true);
const sourceSelection=find(pushSource,n=>ts.isFunctionDeclaration(n)&&n.name?.text==='selectPostgresClipPushWork').getText();
const partition=find(pushSource,n=>ts.isFunctionDeclaration(n)&&n.name?.text==='partitionPushEvents').getText();

test('native clip recovery reservation and shared inbox operations',async t=>{
  const source=await build({stdin:{resolveDir:root,loader:'ts',contents:`import {drizzle} from 'drizzle-orm/pglite';import {PgDialect} from 'drizzle-orm/pg-core';import {sql,eq,and,inArray,clipChannel,websubEvent,channelPlatformLink} from '@tsukimi/db';import {loadStreamWebsubChannelKeys,partitionWebsubEventsByOwner,planClipWebsubDrain,websubChannelKey} from './apps/worker/src/lib/websub-routing.ts';
    const CLIP_RSS_FALLBACK_DAILY_UNITS=300,CLIP_RSS_FALLBACK_SWEEP_UNITS=100,PUSH_RETRY_WINDOW_MS=1200000;
    export function budgetQuery(units,sweepUnits,quotaCeiling){return new PgDialect().sqlToQuery(${reservation});}
    ${sourceSelection}
    export async function selectAndNudge(pg,options={}){return selectPostgresClipPushWork(drizzle(pg),options);}
    ${partition}`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],plugins:[{name:'pure-db',setup(b){b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'pure-db',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`export {sql,eq,and,inArray} from 'drizzle-orm';export * from './packages/db/src/schema.ts';`,resolveDir:root}));}}]});
  const dir=mkdtempSync(join(tmpdir(),'d1-clip-oracle-'));writeFileSync(join(dir,'oracle.mjs'),source.outputFiles[0].text);const src=await import(pathToFileURL(join(dir,'oracle.mjs')).href);let mf,pg;
  try{
    const native=await build({stdin:{resolveDir:root,contents:`import {reserveClipRssFallback,selectClipPushWork,settleClipPushEvents} from './packages/db/src/d1/clip-worker.ts';
      export default {async fetch(request,env){const d=await request.json();wall=Date.parse(d.at);let calls=0,metrics=[];
        const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),rawStatement:s,all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);if(d.lostAck)throw Error('lost clip acknowledgement');if(d.missingAck)r.results=[];return r;}});
        const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clock)},"(strftime('%Y-%m-%dT%H:%M:%f',(SELECT t FROM test_clock)/1000.0,'unixepoch')||'000Z')").replaceAll(${JSON.stringify(clockMS)},'(SELECT t FROM test_clock)'))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(s=>s.meta);if(d.lostAck)throw Error('lost clip acknowledgement');if(d.missingAck)r[0].results=[];return r;}};
        try{const a=new AbortController();if(d.aborted)a.abort(Error('fixture aborted'));let result;if(d.action==='reserve')result=await reserveClipRssFallback(db,d.input,a.signal);else if(d.action==='select')result=await selectClipPushWork(db,d.limit??200,a.signal);else result=await settleClipPushEvents(db,d.ids,a.signal);return Response.json({result,calls,metrics});}catch(error){return Response.json({error:error.message,calls,metrics});}}};`},banner:{js:`let wall=${Date.parse(NOW)};const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[wall]));}static now(){return wall;}};`},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',nodePaths:[root+'packages/db/node_modules'],metafile:true});
    assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'clip-worker',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',d1Databases:{DB:'clip-worker-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');pg=await oracle();await d1.prepare('CREATE TABLE test_clock(t INTEGER)').run();await d1.prepare('INSERT INTO test_clock VALUES(?)').bind(Date.parse(NOW)).run();for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
    let at=NOW;const input={source:'push',units:1,dailyLimit:60000};
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setTime=async time=>{at=time;await pg.query('UPDATE test_clock SET t=$1',[time]);await d1.prepare('UPDATE test_clock SET t=?').bind(Date.parse(time)).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['websub_event','clip_channel','channel_platform_link','channel',...names.slice(4)])await d1.prepare('DELETE FROM public__'+n).run();await setTime(NOW);await both("INSERT INTO youtube_status_control(id,mode,strict_since)VALUES(true,'fallback','2026-09-25')");await both("INSERT INTO channel(id,slug,display_name,primary_platform)VALUES($1,'fixture','fixture','youtube')",[id(1)]);};
    const call=async(action='reserve',extras={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({action,at,input,...extras})})).json();
    const compareBudget=async()=>assert.deepEqual((await d1.prepare('SELECT usage_date,units_reserved,sweep_units_reserved,updated_at FROM public__clip_rss_fallback_budget').all()).results,(await pg.query(`SELECT usage_date::text,units_reserved,sweep_units_reserved,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM clip_rss_fallback_budget`)).rows);
    const same=async(over={})=>{const a={...input,...over},query=src.budgetQuery(a.units,a.source==='sweep'?a.units:0,Math.floor(a.dailyLimit*.75));const rows=(await pg.query(query.sql.replaceAll(/\b(?:clock_timestamp|now)\(\)/g,'test_now()'),query.params)).rows;const r=await call('reserve',{input:a});assert.equal(r.error,undefined);assert.equal(r.result,rows.length===1);assert.equal(r.calls,1);await compareBudget();return r;};
    const seedClip=async(n,over={})=>{const key='UC'+String(n).padStart(22,'0');await both("INSERT INTO clip_channel(id,platform,platform_channel_id,review_status)VALUES($1,'youtube',$2,$3)",[id(100+n),key,over.review??'approved']);if(over.shared)await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,last_polled_at)VALUES($1,$2,'youtube',$3,$4)",[id(200+n),id(1),key,NOW]);return key;};
    const event=async(n,key,time=NOW)=>{await both("INSERT INTO websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES($1,'youtube',$2,$3,$4)",[id(1000+n),key,String(n).padStart(11,'0'),time]);};
    const checkNudges=async()=>assert.deepEqual((await d1.prepare('SELECT id,last_polled_at FROM public__channel_platform_link ORDER BY id').all()).results,(await pg.query(`SELECT id,to_char(last_polled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_polled_at FROM channel_platform_link ORDER BY id`)).rows);
    await t.test('source reservation keeps strict and legacy accounting and the strict75percent boundary',async()=>{
      await setup();assert.equal((await same()).result,true);await both('INSERT INTO youtube_admission_day(usage_date,ordinary,status,search)VALUES($1,44000,998,100)',[DAY]);assert.equal((await same()).result,true);await both('UPDATE youtube_admission_day SET status=999');assert.equal((await same()).result,false);await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");await both("INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)VALUES($1,'abcdef',44999,1)",[DAY]);assert.equal((await same()).result,false);await both('UPDATE youtube_quota_usage SET units_used=1');assert.equal((await same()).result,true);await both('DELETE FROM youtube_status_control');assert.equal((await same()).result,false);
    });
    await t.test('push/sweep caps remain separate and only a past Pacific day resets the singleton',async()=>{
      await setup();await both('INSERT INTO clip_rss_fallback_budget(id,usage_date,units_reserved,sweep_units_reserved,updated_at)VALUES(true,$1,299,99,$2)',[DAY,NOW]);assert.equal((await same({source:'sweep'})).result,true);assert.equal((await same()).result,false);
      await setup();await both('INSERT INTO clip_rss_fallback_budget(id,usage_date,units_reserved,sweep_units_reserved,updated_at)VALUES(true,$1,100,100,$2)',[DAY,NOW]);assert.equal((await same({source:'sweep'})).result,false);assert.equal((await same({units:20})).result,true);
      await both("UPDATE clip_rss_fallback_budget SET usage_date='2026-09-29'");assert.equal((await same()).result,false);await setTime('2026-09-30T07:00:00.000Z');assert.equal((await same({source:'sweep',units:20})).result,true);
      assert.deepEqual((await d1.prepare('SELECT usage_date,units_reserved,sweep_units_reserved FROM public__clip_rss_fallback_budget').first()),{usage_date:'2026-09-30',units_reserved:20,sweep_units_reserved:20});
    });
    await t.test('concurrent callers cannot reserve the final unit twice; unknown outcomes keep spent counters',async()=>{
      await setup();await both('INSERT INTO clip_rss_fallback_budget(id,usage_date,units_reserved,sweep_units_reserved,updated_at)VALUES(true,$1,299,0,$2)',[DAY,NOW]);const results=await Promise.all(Array.from({length:8},()=>call()));assert.equal(results.filter(r=>r.result===true).length,1);assert.ok(results.every(r=>!r.error));
      await setup();let r=await call('reserve',{lostAck:true});assert.match(r.error,/lost clip/);assert.equal(r.calls,1);assert.equal((await d1.prepare('SELECT units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,1);
      r=await call('reserve',{missingAck:true});assert.match(r.error,/Unknown/);assert.equal((await d1.prepare('SELECT units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,2);
      for(const extras of [{aborted:true},{input:{...input,units:21}},{input:{...input,source:'invalid'}},{input:{...input,dailyLimit:0}}]){r=await call('reserve',extras);assert.ok(r.error);assert.equal(r.calls,0);}
    });
    await t.test('a stale application day is refused by the database clock and failed writes do not refund or partially reserve',async()=>{
      await setup();await d1.prepare('UPDATE test_clock SET t=?').bind(Date.parse('2026-09-29T14:30:00.000Z')).run();assert.equal((await call()).result,false);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_rss_fallback_budget').first()).n,0);
      await setTime(NOW);await d1.prepare("CREATE TRIGGER fail_clip_budget BEFORE INSERT ON public__clip_rss_fallback_budget BEGIN SELECT RAISE(ABORT,'fixture budget failure');END").run();assert.match((await call()).error,/fixture budget failure/);await compareBudget();await d1.prepare('DROP TRIGGER fail_clip_budget').run();
    });
    await t.test('clip queue matches actual source owner routing and coalesces shared stream nudges without settling',async()=>{
      await setup();const shared=await seedClip(1,{shared:true}),clip=await seedClip(2),rejected=await seedClip(3,{review:'rejected'});await event(1,shared,'2026-09-28T14:10:00.000Z');await event(2,shared,'2026-09-28T14:11:00.000Z');await event(3,clip,'2026-09-28T14:12:00.000Z');await event(4,rejected);await event(5,'orphan');
      const expected=JSON.parse(JSON.stringify(await src.selectAndNudge(pg)));const r=await call('select');assert.equal(r.error,undefined);assert.deepEqual(r.result.events,expected);assert.equal(r.result.nudged,1);assert.equal(r.calls,1);await checkNudges();assert.equal((await d1.prepare('SELECT count(*) n FROM public__websub_event WHERE processed_at IS NOT NULL').first()).n,0);
      const replay=await call('select');assert.equal(replay.result.nudged,0);assert.equal(replay.metrics.reduce((n,m)=>n+m.rows_written,0),0);
    });
    await t.test('inbox selection and settlement are bounded to200, preserving deferred feed entries',async()=>{
      await setup();const key=await seedClip(1,{shared:true});for(let n=1;n<=220;n++)await event(n,key,new Date(Date.parse(NOW)-n*1000).toISOString());const expected=JSON.parse(JSON.stringify(await src.selectAndNudge(pg)));const r=await call('select');assert.equal(r.error,undefined);assert.deepEqual(r.result.events,expected);assert.equal(r.result.events.length,200);
      const done=src.partitionPushEvents(r.result.events.map(e=>({...e,receivedAt:new Date(e.receivedAt)})),new Set([String(220).padStart(11,'0'),String(219).padStart(11,'0')]),Date.parse(NOW),1200000,new Set([String(219).padStart(11,'0')]));assert.equal(done.settled.length,1);assert.equal(done.deferred.length,199);
      const settled=await call('settle',{ids:done.settled});assert.equal(settled.result,1);const replay=await call('settle',{ids:done.settled});assert.equal(replay.result,0);assert.equal(replay.metrics.reduce((a,m)=>a+m.rows_written,0),0);assert.equal((await d1.prepare('SELECT count(*) n FROM public__websub_event WHERE processed_at IS NULL').first()).n,219);
      t.diagnostic(JSON.stringify({case:'200-clip-inbox',metrics:r.metrics,bytes:Buffer.byteLength(JSON.stringify(r.result))}));
    });
    await t.test('read plus nudge fails atomically; missing or lost acknowledgement gives no feed work',async()=>{
      await setup();const key=await seedClip(1,{shared:true});await event(1,key);await d1.prepare("CREATE TRIGGER fail_nudge BEFORE UPDATE ON public__channel_platform_link BEGIN SELECT RAISE(ABORT,'fixture nudge failure');END").run();assert.match((await call('select')).error,/fixture nudge failure/);await checkNudges();await d1.prepare('DROP TRIGGER fail_nudge').run();
      assert.match((await call('select',{missingAck:true})).error,/Unknown/);assert.equal((await d1.prepare('SELECT last_polled_at FROM public__channel_platform_link').first()).last_polled_at,null);assert.match((await call('select',{lostAck:true})).error,/lost clip/);
      for(const extras of [{aborted:true},{limit:201},{limit:0}]){const r=await call('select',extras);assert.ok(r.error);assert.equal(r.calls,0);}
      const invalid=await call('settle',{ids:['not-a-uuid']});assert.ok(invalid.error);assert.equal(invalid.calls,0);
    });
  }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
