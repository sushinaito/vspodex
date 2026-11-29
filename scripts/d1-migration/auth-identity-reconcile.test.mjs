/**
 * Daily Auth identity reconciliation on the worker daemon: native D1 only,
 * read-only on both sides, against a stub Supabase Auth Admin API. The global
 * fetch fails for anything else, and PostgreSQL access is forbidden.
 *
 * Failure modes recorded before the implementation:
 * - an active D1 identity whose Supabase Auth user is gone (or soft-deleted)
 *   must be reported for operator action, never deleted automatically;
 * - a signed-in Auth user without an active D1 identity is informational; one
 *   with a D1 barrier is a Supabase deletion still pending;
 * - more than 10 pages of 1,000 users -> no comparison is attempted (a partial
 *   listing would report live accounts as gone), and no 11th request is sent;
 * - a request that does not answer within five seconds, an error status or a
 *   malformed body fails the run once, with no retry within the run;
 * - the job writes nothing to D1 or Supabase (GET only, read-only batches);
 * - the daemon restarts ~4x/day: the durable slot runs it at most once per UTC
 *   day, including after a restart, and a seeded slot row suppresses the run;
 * - under PostgreSQL the job is not scheduled and does nothing;
 * - an unconfigured or malformed Auth Admin configuration fails without any
 *   request and without printing the credential;
 * - (review round 1, #7) a large deletion sealed but not yet drained must be
 *   reported for the operator to rerun the exact command, and its internal
 *   parking identity must never be reported as an account whose Auth user is gone.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract} from './transfer.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const hash=createContract(catalog).hash,id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),bulk=n=>'00000000-0000-4000-9000-'+String(n).padStart(12,'0');
const ORIGIN='https://abcdefghijklmnopqrst.supabase.co',KEY='sb_secret_FIXTUREfixtureFIXTUREfixture01',NOW=Date.parse('2026-10-01T12:00:00Z'),DAY=86400000;

test('auth-identity-reconcile: daily native report against a stub Auth Admin API',async t=>{
 const f=globalThis.__reconcile={now:NOW,logs:[],pg:0,requests:[],handler:null};
 const realFetch=globalThis.fetch;globalThis.fetch=async()=>{throw Error('FORBIDDEN NETWORK')};
 const dir=mkdtempSync(tmpdir()+'/d1-auth-reconcile-');let mf;
 try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {createD1WorkerRuntime} from './apps/worker/src/lib/d1-worker-runtime.ts';",
   "export {runAuthIdentityReconcile,parseAuthAdminConfig,AUTH_RECONCILE_LIMITS} from './apps/worker/src/lib/auth-identity/reconcile.ts';",
   "export {selectWorkerBackend} from './apps/worker/src/lib/worker-backend.ts';",
   "export {tickDailyJob} from './apps/worker/src/lib/durable-schedule.ts';",
   "export {dailyJobsFor} from './apps/worker/src/cli/serve.ts';",
   "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
   define:{'process.env.SENTRY_CRON_MONITOR_JOB':'""','process.env.SENTRY_DSN':'""'},
   banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__reconcile.now]));}static now(){return globalThis.__reconcile.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},
   plugins:[{name:'offline-reconcile',setup(b){
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
    b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
    b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')?{path:'revalidate',namespace:'fixture'}:undefined);
    b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='db'?"export function db(){globalThis.__reconcile.pg++;throw Error('Forbidden PostgreSQL');}export function workerDatabaseStatus(){globalThis.__reconcile.pg++;throw Error('Forbidden PG status');}export async function closeDb(){}"
     :a.path==='revalidate'?"export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(){}"
     :"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__reconcile.logs.push({k,a:a.map(x=>x instanceof Error?x.message:x)})]));export const sleep=async()=>{};"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'auth-reconcile',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'auth-reconcile-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
  let calls=0,reads=0,writes=0,bytes=0;const raw=new WeakMap(),wrap=s=>{const o={bind:(...v)=>wrap(s.bind(...v)),all:()=>measure(()=>s.all()),run:()=>measure(()=>s.run()),first:c=>measure(()=>s.first(c)),raw:x=>measure(()=>s.raw(x))};raw.set(o,s);return o;};
  const measure=async send=>{calls++;const out=await send();for(const x of Array.isArray(out)?out:[out]){reads+=x?.meta?.rows_read??0;writes+=x?.meta?.rows_written??0;}bytes+=Buffer.byteLength(JSON.stringify(out));return out;};
  const binding={prepare:s=>wrap(d1.prepare(s)),batch:ss=>measure(()=>d1.batch(ss.map(s=>raw.get(s))))};
  const snapshot=()=>({calls,reads,writes,bytes});const delta=b=>({calls:calls-b.calls,reads:reads-b.reads,writes:writes-b.writes,bytes:bytes-b.bytes});

  // D1: four active identities and one barrier. Auth: five users (one soft-deleted).
  for(const n of [1,2,3,6])await d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(n)).run();
  await d1.prepare('INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) VALUES(?,NULL,?)').bind(id(4),id(904)).run();
  const user=(n,{signedIn=true,deleted=false,uuid=id}={})=>({id:uuid(n),aud:'authenticated',role:'authenticated',email:'user'+n+'@example.test',email_confirmed_at:'2026-09-01T00:00:00Z',last_sign_in_at:signedIn?'2026-09-30T00:00:00.000000Z':null,...(deleted?{deleted_at:'2026-09-30T01:00:00Z'}:{}),user_metadata:{full_name:'利用者 '+n},identities:[]});
  const users=[user(1),user(3,{deleted:true}),user(4),user(5),user(6,{signedIn:false}),user(7,{signedIn:false})];
  // Default stub: GET /auth/v1/admin/users?page=N&per_page=1000 from a fixed list.
  const listing=list=>async(url,init)=>{
   const u=new URL(url);assert.equal(u.origin+u.pathname,ORIGIN+'/auth/v1/admin/users');assert.equal(u.searchParams.get('per_page'),'1000');
   assert.equal(init.method??'GET','GET');assert.equal(init.redirect,'error');assert.equal(init.headers.apikey,KEY);assert.ok(init.signal instanceof AbortSignal);
   const page=Number(u.searchParams.get('page'));return Response.json({users:list.slice((page-1)*1000,page*1000),aud:'authenticated'},{headers:{'x-total-count':String(list.length)}});
  };
  const admin={origin:ORIGIN,key:KEY,fetch:(url,init)=>{f.requests.push({url:String(url),at:performance.now()});return f.handler(url,init);}};
  const options={textProfile:r.POSTGRES_TEXT_PROFILE.id,catalogHash:hash,snapshotId:'fixture'};
  const runtime=(extra={authAdmin:admin})=>r.createD1WorkerRuntime(binding,{...options,...extra});
  const reset=handler=>{f.requests=[];f.logs=[];f.handler=handler;};
  const signal=()=>new AbortController().signal;

  await t.test('reports gone identities for operator action and signed-in users without one, writing nothing',async()=>{
   reset(listing(users));const before=snapshot();
   const report=await r.runAuthIdentityReconcile({signal:signal(),reconciliation:runtime().authReconcile});
   assert.deepEqual(report.needsAction,{count:2,authIds:[id(2),id(3)]});
   assert.deepEqual(report.signedInWithoutIdentity,{count:2,authIds:[id(4),id(5)],pendingSupabaseDeletion:1});
   assert.deepEqual([report.authUsers,report.activeIdentities,report.tombstones,report.pages,report.requests],[6,4,1,1,1]);
   assert.equal(f.requests.length,1);assert.equal(f.pg,0);
   const used=delta(before);assert.equal(used.writes,0,'D1 is never written');assert.ok(used.calls<=2,'one snapshot batch and one recheck: '+used.calls);
   assert.ok(used.reads<=20,'index-only reads, no scan beyond identities and barriers: '+used.reads);
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_auth_identity').first('n'),4,'nothing is deleted automatically');
   const error=f.logs.find(x=>x.k==='error');assert.ok(error,'operator action is an error-level line');assert.match(error.a[0],/operator action|D1-first/);assert.deepEqual(error.a[2].authIds,[id(2),id(3)]);
   assert.ok(f.logs.some(x=>x.k==='info'&&/informational/.test(x.a[0])));
   const printed=JSON.stringify(f.logs);assert.equal(printed.includes(KEY),false,'credential never logged');assert.equal(printed.includes('@example.test'),false,'no email is retained or logged');
   t.diagnostic(JSON.stringify({measured:'one reconciliation run, 4 identities + 1 barrier, 6 Auth users',d1:used,adminRequests:f.requests.length}));
  });

  await t.test('a clean run reports nothing for action and needs no recheck',async()=>{
   reset(listing([user(1),user(2),user(3),user(6),user(4,{signedIn:false})]));const before=snapshot();
   const report=await runtime().authReconcile.run(signal());
   assert.deepEqual(report.needsAction,{count:0,authIds:[]});assert.deepEqual(report.signedInWithoutIdentity,{count:0,authIds:[],pendingSupabaseDeletion:0});
   assert.equal(f.logs.filter(x=>x.k==='error').length,0);assert.deepEqual(delta(before).calls,1);assert.equal(delta(before).writes,0);
  });

  await t.test('pages are bounded: 1,500 users take two requests; more than 10 pages refuse without an 11th',async()=>{
   const many=n=>Array.from({length:n},(_,i)=>user(i,{uuid:bulk,signedIn:false}));
   reset(listing([...many(1497),user(1),user(2),user(3)]));const two=await runtime().authReconcile.run(signal());
   assert.equal(f.requests.length,2);assert.equal(two.pages,2);assert.equal(two.authUsers,1500);assert.deepEqual(two.needsAction.authIds,[id(6)]);
   reset(listing(many(10500)));const before=snapshot();
   await assert.rejects(runtime().authReconcile.run(signal()),/10 pages|10,000|bound/);
   assert.equal(f.requests.length,10,'the page cap is a hard request bound');assert.equal(delta(before).writes,0);
   assert.equal(f.logs.some(x=>/no Supabase Auth user/.test(String(x.a[0]))),false,'a partial listing never reports accounts as gone');
  });

  await t.test('a request is abandoned after five seconds and never retried within the run',async()=>{
   reset((url,init)=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true})));
   const started=performance.now();await assert.rejects(runtime().authReconcile.run(signal()),/timed out|timeout|abort/i);const elapsed=performance.now()-started;
   assert.equal(f.requests.length,1);assert.ok(elapsed>=4900&&elapsed<7000,'five-second request deadline: '+Math.round(elapsed));
   assert.equal(r.AUTH_RECONCILE_LIMITS.timeoutMs,5000);assert.equal(r.AUTH_RECONCILE_LIMITS.pages,10);assert.equal(r.AUTH_RECONCILE_LIMITS.perPage,1000);
  });

  await t.test('an error status or malformed body fails once with no retry',async()=>{
   for(const answer of [()=>new Response('upstream',{status:500}),()=>new Response('rate limited',{status:429}),()=>Response.json({users:[{id:'not-a-uuid'}]}),()=>Response.json({nope:[]}),()=>new Response('<html>',{headers:{'content-type':'text/html'}})]){
    reset(async()=>answer());await assert.rejects(runtime().authReconcile.run(signal()));assert.equal(f.requests.length,1);
   }
  });

  await t.test('configuration: absent fails without any request; malformed refuses without echoing the credential',async()=>{
   reset(listing(users));const before=snapshot();
   await assert.rejects(runtime({}).authReconcile.run(signal()),/not configured/);assert.equal(f.requests.length,0);assert.equal(delta(before).calls,0);
   assert.equal(r.parseAuthAdminConfig({}),undefined);
   assert.deepEqual({...r.parseAuthAdminConfig({SUPABASE_URL:ORIGIN,SUPABASE_AUTH_ADMIN_KEY:KEY}),fetch:undefined},{origin:ORIGIN,key:KEY,fetch:undefined});
   for(const env of [{SUPABASE_URL:ORIGIN},{SUPABASE_AUTH_ADMIN_KEY:KEY},{SUPABASE_URL:'http://abcdefghijklmnopqrst.supabase.co',SUPABASE_AUTH_ADMIN_KEY:KEY},{SUPABASE_URL:'https://evil.example',SUPABASE_AUTH_ADMIN_KEY:KEY},{SUPABASE_URL:ORIGIN+'/rest/v1',SUPABASE_AUTH_ADMIN_KEY:KEY},{SUPABASE_URL:ORIGIN,SUPABASE_AUTH_ADMIN_KEY:'short'}]){
    assert.throws(()=>r.parseAuthAdminConfig(env),e=>/Auth Admin configuration/.test(e.message)&&!e.message.includes(KEY));
   }
   // The process selector validates it once, with the rest of the native configuration.
   const env={WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:'https://local.example/api/internal/d1',D1_WORKER_SECRET:'a'.repeat(64),D1_WORKER_NAMESPACE:'fixture',D1_IMPORT_SNAPSHOT_ID:'fixture'};
   assert.ok(r.selectWorkerBackend({...env,SUPABASE_URL:ORIGIN,SUPABASE_AUTH_ADMIN_KEY:KEY}).authReconcile);
   assert.throws(()=>r.selectWorkerBackend({...env,SUPABASE_URL:'https://evil.example',SUPABASE_AUTH_ADMIN_KEY:KEY}),/Auth Admin configuration/);
   assert.equal(f.requests.length,0);
  });

  await t.test('PostgreSQL: the job is not scheduled and the entry point does nothing',async()=>{
   reset(listing(users));
   const postgresJobs=r.dailyJobsFor(undefined),nativeJobs=r.dailyJobsFor(runtime());
   assert.equal(postgresJobs.some(j=>j.name==='auth-identity-reconcile'),false);
   const job=nativeJobs.find(j=>j.name==='auth-identity-reconcile');assert.ok(job);assert.deepEqual(job.atUtc,{hour:11,minute:0});
   // youtube-availability-daily (members-only tags) and youtube-archive-availability-daily ("Unavailable" tags) are
   // the other native-only jobs.
   const nativeOnly=new Set(['auth-identity-reconcile','youtube-availability-daily','youtube-archive-availability-daily']);
   assert.equal(postgresJobs.some(j=>nativeOnly.has(j.name)),false);
   assert.deepEqual(nativeJobs.filter(j=>!nativeOnly.has(j.name)).map(j=>j.name),postgresJobs.map(j=>j.name),'existing jobs are unchanged');
   assert.deepEqual(await r.runAuthIdentityReconcile({signal:signal()}),{skipped:'postgres-backend'});assert.equal(f.requests.length,0);assert.equal(f.pg,0);
  });

  await t.test('the durable slot runs it at most once per UTC day across restarts; a seeded slot suppresses the run',async()=>{
   reset(listing(users));const slotToday='2026-10-01T11:00:00.000000Z';
   const tick=async()=>{const rt=runtime(),job=r.dailyJobsFor(rt).find(j=>j.name==='auth-identity-reconcile');await r.tickDailyJob(job,new AbortController().signal,rt.daily);};
   // Seed: today's slot already recorded as finished (the documented way to defer the first native run).
   await d1.prepare("INSERT INTO public__worker_job_run(job_name,slot_at,last_started_at,last_finished_at,last_status,updated_at) VALUES('auth-identity-reconcile',?,?,?,'ok',?)").bind(slotToday,'2026-10-01T11:05:00.000000Z','2026-10-01T11:05:01.000000Z','2026-10-01T11:05:01.000000Z').run();
   await tick();await tick();assert.equal(f.requests.length,0,'seeded slot: no run on boot or after a restart');
   f.now=NOW+DAY;await tick();assert.equal(f.requests.length,1,'next UTC day: exactly one run');
   f.now=NOW+DAY+3*3600000;await tick();await tick();assert.equal(f.requests.length,1,'restarts later that day do not run it again');
   const row=await d1.prepare("SELECT slot_at,last_status FROM public__worker_job_run WHERE job_name='auth-identity-reconcile'").first();assert.deepEqual(row,{slot_at:'2026-10-02T11:00:00.000000Z',last_status:'ok'});
   // A failed run (provider down) is not retried until the next slot.
   reset(async()=>new Response('down',{status:503}));f.now=NOW+2*DAY;await tick();await tick();assert.equal(f.requests.length,1);
   assert.equal((await d1.prepare("SELECT last_status FROM public__worker_job_run WHERE job_name='auth-identity-reconcile'").first()).last_status,'failed');
   assert.ok(f.logs.some(x=>x.k==='error'&&/job failed/.test(x.a[0])));
   f.now=NOW;
  });

  await t.test('a sealed deletion still draining is reported; its parking identity is never reported as gone',async()=>{
   // An account above the 25,000-row single-batch bound, sealed by its barrier but not drained.
   await d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(30)).run();
   await d1.prepare("INSERT INTO public__user_profile(id,supabase_user_id,username,display_name) VALUES(?,?,'drain30','Drain')").bind(id(130),id(30)).run();
   await d1.prepare('INSERT INTO public__listening_event(user_id) SELECT ? FROM json_each(?)').bind(id(130),JSON.stringify(Array(25001).fill(0))).run();
   await d1.prepare('INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) VALUES(?,?,?)').bind(id(30),id(130),id(930)).run();
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_auth_identity_drain WHERE auth_id=?').bind(id(30)).first('n'),1,'sealed, not drained');
   reset(listing([user(1),user(2),user(3),user(6),user(30)]));const before=snapshot();
   const report=await runtime().authReconcile.run(signal());
   assert.deepEqual(report.needsAction,{count:0,authIds:[]},'the parking identity is not an account whose Auth user is gone');
   assert.deepEqual(report.draining,{count:1,authIds:[id(30)]});assert.equal(report.activeIdentities,4);
   assert.deepEqual(report.signedInWithoutIdentity,{count:1,authIds:[id(30)],pendingSupabaseDeletion:1});
   const error=f.logs.find(x=>x.k==='error');assert.ok(error,'an unfinished drain is operator action');assert.match(error.a[0],/draining/);assert.match(error.a[0],/rerun the exact/);assert.deepEqual(error.a[2].authIds,[id(30)]);
   assert.equal(delta(before).writes,0,'still read-only');assert.ok(delta(before).calls<=2);
  });
 }finally{globalThis.fetch=realFetch;await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__reconcile;}
});
