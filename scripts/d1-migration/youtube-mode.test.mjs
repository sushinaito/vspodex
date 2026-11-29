import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',MS=Date.parse(NOW),clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const names=['channel','stream','youtube_status_control','youtube_admission_day'];
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');const q=s=>'"'+s.replaceAll('"','""')+'"';
async function oracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=t.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);for(const c of t.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);await pg.exec(`CREATE TABLE ${q(t.name)} (${defs.join(',')})`);}
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  const src=readFileSync(root+'packages/db/migrations/0097_youtube_status_admission.sql','utf8');for(const n of ['youtube_charge_dates','lock_youtube_admission','set_youtube_status_mode'])await pg.exec(src.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+n+'\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;'))[0].replaceAll('clock_timestamp()','test_now()'));return pg;
}catch(e){await pg.close();throw e;}}

test('native operator mode barrier against the source function',async t=>{
  const built=await build({stdin:{resolveDir:root,contents:`import {setYouTubeStatusMode} from './packages/db/src/d1/youtube-mode.ts';
    export default {async fetch(request,env){const d=await request.json();wall=Date.parse(d.at);let calls=0,metrics=[];const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),rawStatement:s});
      const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clockSQL)},q.includes('SET final_ms=')&&d.finalAt?String(Date.parse(d.finalAt)):'(SELECT t FROM test_clock)'))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(x=>x.meta);if(d.lostAck)throw Error('lost mode acknowledgement');if(d.missingAck)r[1].results=[];return r;}};
      try{const ctl=new AbortController();if(d.aborted)ctl.abort(Error('fixture aborted'));return Response.json({result:await setYouTubeStatusMode(db,d.input,ctl.signal),calls,metrics});}catch(error){return Response.json({error:error.message,calls,metrics});}}};`},banner:{js:`let wall=${MS};const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[wall]));}static now(){return wall;}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true});
  assert.ok(!Object.keys(built.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'youtube-mode',modules:true,script:built.outputFiles[0].text,compatibilityDate:'2026-09-01',d1Databases:{DB:'youtube-mode-local'}}]}),telemetry:{enabled:false}});let pg;
  try{
    pg=await oracle();const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE test_clock(t INTEGER)').run();await d1.prepare('INSERT INTO test_clock VALUES(?)').bind(MS).run();for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll('DEFAULT ('+clockSQL+')','DEFAULT ('+MS+')').replaceAll(clockSQL,'(SELECT t FROM test_clock)')).run();
    let at=NOW;const base={generation:9,mode:'fallback',paused:true,drained:false};
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setTime=async time=>{at=time;await pg.query('UPDATE test_clock SET t=$1',[time]);await d1.prepare('UPDATE test_clock SET t=?').bind(Date.parse(time)).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['stream','channel','youtube_admission_day','youtube_status_control'])await d1.prepare('DELETE FROM public__'+n).run();await setTime(NOW);await both("INSERT INTO youtube_status_control(id,mode,generation,strict_since,entered_at)VALUES(true,'fallback',9,'2026-09-25','2026-09-25T07:05:32.000000Z')");await both("INSERT INTO channel(id,slug,display_name,primary_platform)VALUES($1,'fixture','fixture','youtube')",[id(1)]);};
    const call=async(input={},options={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({at,input:{...base,...input},...options})})).json();
    const source=async input=>{const a={...base,...input};return (await pg.query('SELECT set_youtube_status_mode($1,$2,$3,$4) AS result',[a.generation,a.mode,a.paused,a.drained])).rows[0].result;};
    const compare=async()=>{const c=catalog.tables.find(t=>t.schema==='public'&&t.name==='youtube_status_control');const cols=c.columns.map(c=>c.name);const project=c.columns.map(c=>c.type==='boolean'?c.name+'::int AS '+c.name:c.type==='date'?c.name+'::text AS '+c.name:c.type==='timestamp with time zone'?`to_char(${c.name} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c.name}`:c.name).join(',');assert.deepEqual((await d1.prepare(`SELECT ${cols.join(',')} FROM public__youtube_status_control`).all()).results,(await pg.query(`SELECT ${project} FROM youtube_status_control`)).rows);assert.deepEqual((await d1.prepare('SELECT id,youtube_evidence FROM public__stream ORDER BY id').all()).results,(await pg.query('SELECT id,youtube_evidence FROM stream ORDER BY id')).rows);assert.deepEqual((await d1.prepare('SELECT usage_date,ordinary,status,search FROM public__youtube_admission_day ORDER BY usage_date').all()).results,(await pg.query('SELECT usage_date::text,ordinary,status,search FROM youtube_admission_day ORDER BY usage_date')).rows);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_youtube_mode_command').first()).n,0);};
    const same=async input=>{const p=await source(input),r=await call(input);assert.equal(r.error,undefined);assert.equal(r.result,p);await compare();return r;};
    const denied=async(input,pattern)=>{await assert.rejects(()=>source(input),pattern);const r=await call(input);assert.match(r.error,pattern);await compare();};
    const fresh=async()=>{await setup();await setTime('2026-09-28T07:02:00.000Z');await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL,dispatch_paused=true,dispatch_paused_at='2026-09-28T06:59:25.000000Z'");};
    const activation={mode:'fast',paused:false,drained:true};
    const seedLive=async n=>{for(let offset=1;offset<=n;offset+=32){const rows=Array.from({length:Math.min(32,n-offset+1)},(_,i)=>`('${id(100+offset+i)}','${id(1)}','youtube','${String(offset+i).padStart(11,'0')}','fixture','live','2026-09-28T06:50:00.000000Z')`).join(',');await both('INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at)VALUES'+rows);}};
    await t.test('generation CAS and mandatory drain preserve strict accounting and exact pause/entered timestamps',async()=>{
      await setup();await same({});await denied({generation:10,paused:false},/drain/);await same({generation:10,paused:false,drained:true});await denied({generation:11,mode:'legacy'},/legacy rollback/);await denied({generation:10},/invalid mode transition/);await same({generation:11,paused:false});
      await same({generation:12,mode:'maintenance',paused:true});await compare();
    });
    await t.test('maintenance recovery requires a matching finite reconciliation and retains the ten-minute inclusive boundary',async()=>{
      await setup();await same({mode:'maintenance',paused:true});await denied({generation:10,mode:'fallback',paused:false,drained:true},/reconciliation/);
      await both("UPDATE youtube_status_control SET reconciled_generation=10,reconciled_at='2026-09-28T14:19:59.999999Z'");await denied({generation:10,mode:'fallback',paused:false,drained:true},/reconciliation/);
      await both("UPDATE youtube_status_control SET reconciled_at='2026-09-28T14:20:00.000000Z'");await same({generation:10,mode:'fallback',paused:false,drained:true});
    });
    await t.test('fresh-day activation enforces original pre-reset pause and two-to-ten-minute window',async()=>{
      await fresh();await seedLive(2);await same(activation);
      for(const time of ['2026-09-28T07:01:59.999Z','2026-09-28T07:10:00.001Z']){await fresh();await setTime(time);await denied(activation,/fresh Pacific day/);}
      await fresh();await setTime('2026-09-28T07:10:00.000Z');await same(activation);
      await fresh();await both("UPDATE youtube_status_control SET dispatch_paused_at='2026-09-28T06:59:25.000001Z'");await denied(activation,/fresh Pacific day/);
      await fresh();await denied({...activation,drained:false},/drain/);
    });
    await t.test('evidence initialization stops at1000 and refuses1001 without partial changes',async()=>{
      await fresh();await seedLive(1001);await denied(activation,/exceeds bound/);
      await both('DELETE FROM stream WHERE id=$1',[id(1101)]);const r=await same(activation);assert.equal((await d1.prepare('SELECT sum(youtube_evidence) AS n FROM public__stream').first()).n,1000);t.diagnostic(JSON.stringify({case:'1000-live-activation',metrics:r.metrics}));
    });
    await t.test('retention prunes only older-than90days and cannot reset current usage',async()=>{
      await setup();for(const day of ['2026-06-01','2026-06-30','2026-07-01','2026-09-28','2026-09-29'])await both('INSERT INTO youtube_admission_day(usage_date,ordinary,status,search)VALUES($1,123,45,6)',[day]);await same({});assert.equal((await d1.prepare("SELECT ordinary FROM public__youtube_admission_day WHERE usage_date='2026-09-28'").first()).ordinary,123);
    });
    await t.test('final fence and errors roll back; ambiguous acknowledgements retain CAS ownership without retries',async()=>{
      await setup();let r=await call({}, {finalAt:'2026-09-28T14:30:05.000Z'});assert.match(r.error,/expired/);await compare();
      await d1.prepare("CREATE TRIGGER fail_mode BEFORE UPDATE ON public__youtube_status_control BEGIN SELECT RAISE(ABORT,'fixture mode failure');END").run();r=await call();assert.match(r.error,/fixture mode failure/);await compare();await d1.prepare('DROP TRIGGER fail_mode').run();
      r=await call({}, {lostAck:true});assert.match(r.error,/lost mode/);assert.equal(r.calls,1);assert.equal((await d1.prepare('SELECT generation FROM public__youtube_status_control').first()).generation,10);assert.match((await call()).error,/invalid mode transition/);
      for(const options of [{aborted:true},{input:{...base,generation:1.5}}]){r=await call({},options);assert.ok(r.error);assert.equal(r.calls,0);}
    });
  }finally{await pg?.close();await mf.dispose();}
});
