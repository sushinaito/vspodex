import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/correction-admission-source.sql',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'bf3dc3ac0ebde8e1cf40be1a9706b9d2c6830beadd47340b5fc1706c63c75cb0');
assert.equal(createHash('sha256').update(readFileSync(new URL('./fixtures/correction-budget-caller-source.ts',import.meta.url))).digest('hex'),'ca237716597703edb374b5196af9e46a263e0b5690134427089ee32a35e3917c');
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const table='public__grok_correction_budget',keys=['capabilities','corrections','rows','snapshots'];

test('correction admission rejects changed source definitions',()=>{const changed=structuredClone(catalog);changed.functions.find(f=>f.schema==='public'&&f.name==='admit_grok_correction').definitionMd5='drift';assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/source definition drift/);});
test('actual correction admission on native D1 matches source PostgreSQL and caller',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-correction-admission-');let pg,mf;const f={now:NOW};
 try{
  pg=new PGlite();await pg.exec("SET TIME ZONE 'UTC';CREATE TABLE fixture_clock(at timestamptz);CREATE FUNCTION public.fixture_now()RETURNS timestamptz LANGUAGE SQL STABLE SECURITY DEFINER AS $$SELECT at FROM public.fixture_clock$$;CREATE ROLE grok_bot_corrections NOLOGIN;");
  await pg.query('INSERT INTO fixture_clock VALUES($1)',[stamp(NOW)]);
  const target=catalog.tables.find(t=>t.schema==='public'&&t.name==='grok_correction_budget');
  await pg.exec('CREATE TABLE public.grok_correction_budget('+[...target.columns.map(c=>'"'+c.name+'" '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:'')),...target.constraints.filter(c=>['p','c','u'].includes(c.kind)).map(c=>c.definition)].join(',')+')');
  const definition=source.slice(source.indexOf('CREATE OR REPLACE FUNCTION public.admit_grok_correction'),source.indexOf('\nREVOKE ALL ON FUNCTION'));
  await pg.exec(definition);assert.equal((await pg.query("SELECT md5(pg_get_functiondef('public.admit_grok_correction(text,integer)'::regprocedure)) hash")).rows[0].hash,catalog.functions.find(f=>f.name==='admit_grok_correction').definitionMd5);
  await pg.exec(definition.replaceAll('clock_timestamp()','public.fixture_now()'));
  await pg.exec('REVOKE ALL ON FUNCTION public.admit_grok_correction(text,integer) FROM PUBLIC;GRANT USAGE ON SCHEMA public TO grok_bot_corrections;GRANT SELECT,UPDATE(hour_start,day_start,hour_used,day_used) ON public.grok_correction_budget TO grok_bot_corrections;GRANT EXECUTE ON FUNCTION public.admit_grok_correction(text,integer) TO grok_bot_corrections');
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createD1CorrectionAdmissionStore} from './packages/db/src/d1/correction-admission.ts';export {createCorrectionAdmission} from './apps/worker/src/review/budget.ts';export {createCorrectionAdmission as originalAdmission} from './scripts/d1-migration/fixtures/correction-budget-caller-source.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules']});writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const runtime=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'correction-admission',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'correction-admission-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(MS,/^CREATE TRIGGER/i.test(s.sql)?'(SELECT ms FROM fixture_clock)':String(NOW))).run();
  const raw=new WeakMap();let calls,bytes,reads,writes,sourceCalls,before,after,mutate;
  const wrap=s=>{const w={bind:(...a)=>wrap(s.bind(...a))};raw.set(w,s);return w;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(MS,'(SELECT ms FROM fixture_clock)'))),batch:async statements=>{calls++;await before?.();const out=await d1.batch(statements.map(s=>raw.get(s)));bytes+=Buffer.byteLength(JSON.stringify(out));for(const r of out){reads+=r.meta.rows_read;writes+=r.meta.rows_written;}await after?.();return mutate?mutate(out):out;}};
  const sql=async(strings,...values)=>{sourceCalls++;return pg.transaction(async tx=>{await tx.exec('SET LOCAL ROLE grok_bot_corrections');return (await tx.query(strings.reduce((s,v,i)=>s+(i?'$'+i:'')+v,''),values)).rows;});};
  const original=(tool,units)=>sql`SELECT public.admit_grok_correction(${tool},${units}) AS admission`.then(rows=>rows[0].admission);
  const store=runtime.createD1CorrectionAdmissionStore(binding);
  const reset=async()=>{f.now=NOW;before=after=mutate=null;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();await pg.query('UPDATE fixture_clock SET at=$1',[stamp(NOW)]);await d1.prepare('DELETE FROM '+table).run();await pg.exec('DELETE FROM public.grok_correction_budget');for(const bucket of keys){await d1.prepare('INSERT INTO '+table+'(bucket,hour_start,day_start,hour_used,day_used)VALUES(?,?,?,?,?)').bind(bucket,'2026-09-28T15:00:00.000000Z','2026-09-28',0,0).run();await pg.query('INSERT INTO public.grok_correction_budget(bucket,hour_start,day_start,hour_used,day_used)VALUES($1,$2,$3,0,0)',[bucket,'2026-09-28T15:00:00.000000Z','2026-09-28']);}calls=bytes=reads=writes=sourceCalls=0;};
  const set=async(bucket,values)=>{const names=Object.keys(values);await d1.prepare('UPDATE '+table+' SET '+names.map(k=>k+'=?').join(',')+' WHERE bucket=?').bind(...Object.values(values),bucket).run();await pg.query('UPDATE public.grok_correction_budget SET '+names.map((k,i)=>k+'=$'+(i+1)).join(',')+' WHERE bucket=$'+(names.length+1),[...Object.values(values),bucket]);};
  const advance=async ms=>{f.now+=ms;await d1.prepare('UPDATE fixture_clock SET ms=?').bind(f.now).run();await pg.query('UPDATE fixture_clock SET at=$1',[stamp(f.now)]);};
  const state=async native=>native?(await d1.prepare('SELECT * FROM '+table+' ORDER BY bucket').all()).results:(await pg.query('SELECT bucket,to_char(hour_start AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') hour_start,day_start::text, hour_used,day_used FROM public.grok_correction_budget ORDER BY bucket')).rows;
  const both=async(tool,units)=>{const n=await store.admit(tool,units),p=await original(tool,units);assert.deepEqual(n,p);assert.deepEqual(await state(true),await state(false));return n;};
  const capture=async f=>{try{return await f();}catch(e){if(e.detail)return e.detail;throw e;}};
  await t.test('every source tool and independent read/write bucket has exact committed counter parity',async()=>{
   await reset();for(const [tool,units]of [['review_capabilities',0],['review_snapshot',0],['review_classification',1],['review_collaborator',1],['review_twitch_live',1],['review_event_membership',1],['review_create_event',17]])assert.equal((await both(tool,units)).admitted,true);
   assert.equal((await state(true)).find(r=>r.bucket==='rows').day_used,21);
  });
  await t.test('invalid tool and unit combinations fail before native I/O just like source',async()=>{
   await reset();for(const [tool,units]of [['unknown',1],['review_capabilities',1],['review_snapshot',-1],['review_collaborator',0],['review_twitch_live',2],['review_create_event',0],['review_create_event',18],['review_create_event',1.5],['review_snapshot',null]]){const n=calls;await assert.rejects(store.admit(tool,units));assert.equal(calls,n);await assert.rejects(original(tool,units));}assert.deepEqual(await state(true),await state(false));
  });
  await t.test('hourly and daily cap boundaries deny without partial charges',async()=>{
   for(const [bucket,tool,units,hour,day]of [['capabilities','review_capabilities',0,8,64],['snapshots','review_snapshot',0,64,256],['corrections','review_twitch_live',1,32,256],['rows','review_create_event',2,32,768]])for(const period of ['hour','day']){
    await reset();await set(bucket,{[period+'_used']:(period==='hour'?hour:day)-(bucket==='rows'?2:1)});assert.equal((await both(tool,units)).admitted,true);const before=await state(true);const denial=await both(tool,units);assert.equal(denial.admitted,false);assert.equal(denial.bucket,bucket);assert.equal(denial.period,period);assert.deepEqual(await state(true),before);
   }
  });
  await t.test('UTC resets, future clocks and latest-retry ties preserve source denial selection',async()=>{
   await reset();await set('rows',{hour_used:32,day_used:768});await advance(3600000);assert.equal((await both('review_collaborator',1)).period,'day');await advance(86400000);assert.equal((await both('review_collaborator',1)).admitted,true);
   for(const fields of [{hour_start:'2026-09-28T18:00:00.123456Z'},{day_start:'2026-09-30'}]){await reset();await set('rows',fields);assert.equal((await both('review_collaborator',1)).admitted,false);}
   await reset();await set('corrections',{hour_used:32});await set('rows',{day_used:768});assert.equal((await both('review_create_event',2)).bucket,'rows');
   await reset();await set('corrections',{day_used:256});await set('rows',{day_used:768});assert.equal((await both('review_create_event',2)).bucket,'corrections');
  });
  await t.test('latest retry selection retains subsecond ordering even when the returned timestamp omits fractions',async()=>{
   await reset();await set('corrections',{hour_start:'2026-09-28T18:00:00.000001Z'});await set('rows',{hour_start:'2026-09-28T18:00:00.999999Z'});assert.equal((await both('review_collaborator',1)).bucket,'rows');
  });
  await t.test('missing imported counters fail closed with no counter reconstruction or charge',async()=>{
   await reset();await d1.prepare("DELETE FROM "+table+" WHERE bucket='snapshots'").run();await pg.exec("DELETE FROM public.grok_correction_budget WHERE bucket='snapshots'");const before=await state(true);await assert.rejects(store.admit('review_collaborator',1));await assert.rejects(original('review_collaborator',1));assert.deepEqual(await state(true),before);
  });
  await t.test('concurrent native callers cannot overspend the last credits',async()=>{
   await reset();await set('capabilities',{hour_used:6});const outcomes=await Promise.all(Array.from({length:8},()=>store.admit('review_capabilities',0)));assert.equal(outcomes.filter(r=>r.admitted).length,2);assert.equal((await state(true)).find(r=>r.bucket==='capabilities').hour_used,8);assert.equal(calls,8);
  });
  await t.test('actual caller preserves denial-only caching, smaller writes, independent reads and restart accounting',async()=>{
   await reset();await set('rows',{hour_used:31});const admit=runtime.createCorrectionAdmission(store,()=>f.now),source=runtime.originalAdmission(sql,()=>f.now);
   for(const [tool,args]of [['review_create_event',{members:[{},{}]}],['review_create_event',{members:[{}]}],['review_collaborator',{}],['review_snapshot',{}],['review_find_collaborators',{}]])assert.deepEqual(await capture(()=>admit(tool,args)),await capture(()=>source(tool,args)));
   assert.equal(calls,4);assert.equal(sourceCalls,4);assert.deepEqual(await state(true),await state(false));
   await advance(3600000);assert.deepEqual(await admit('review_create_event',{members:[{}]}),await source('review_create_event',{members:[{}]}));
   const restarted=runtime.createCorrectionAdmission(runtime.createD1CorrectionAdmissionStore(binding),()=>f.now);assert.equal((await restarted('review_capabilities',{})).admitted,true);assert.equal((await state(true)).find(r=>r.bucket==='rows').day_used,3);
  });
  await t.test('unknown acknowledgements retain a committed debit and never automatically replay',async()=>{
   for(const broken of ['lost','missing','malformed']){await reset();if(broken==='lost')after=async()=>{throw Error('lost admission');};if(broken==='missing')mutate=()=>[];if(broken==='malformed')mutate=out=>out.map((r,i)=>i===1?{...r,results:[{admission:'{}'}]}:r);
    await assert.rejects(store.admit('review_collaborator',1));assert.equal(calls,1);assert.equal((await state(true)).find(r=>r.bucket==='corrections').day_used,1);assert.equal((await state(true)).find(r=>r.bucket==='rows').day_used,1);
   }
  });
  await t.test('final database deadline rolls back all credits and pre-abort sends no command',async()=>{
   await reset();const n=calls;await assert.rejects(store.admit('review_capabilities',0,AbortSignal.abort()));assert.equal(calls,n);await d1.prepare('CREATE TRIGGER fixture_admission_delay AFTER UPDATE ON '+table+' BEGIN UPDATE fixture_clock SET ms=ms+4000;END').run();await assert.rejects(store.admit('review_collaborator',1));await d1.prepare('DROP TRIGGER fixture_admission_delay').run();assert.equal((await state(true)).find(r=>r.bucket==='rows').day_used,0);
  });
  await t.test('actual native admission is inert at construction and uses one bounded four-counter call',async()=>{
   await reset();runtime.createD1CorrectionAdmissionStore(binding);assert.equal(calls,0);const admit=runtime.createCorrectionAdmission(store,()=>f.now);assert.equal((await admit('review_twitch_live',{})).admitted,true);assert.equal(calls,1);assert.ok(bytes<2048);assert.ok(reads<100);assert.ok(writes<20);t.diagnostic(JSON.stringify({workflow:'actual persisted correction admission',calls,bytes,reads,writes}));
   assert.equal((await d1.prepare('SELECT count(*) n FROM app_correction_admission').all()).results[0].n,0);
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
