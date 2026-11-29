import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const req=createRequire(new URL('../../apps/worker/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const sourceId=id(1),generation=id(2),namespace='local-auth',snapshotId='offline-snapshot',catalogHash='a'.repeat(64);
const event=n=>({eventId:id(100+n),authId:id(n),createdAt:'2026-09-29T00:00:00.000000Z'});
// Plan and expected failures were recorded before this suite: auth-sync-plan.md.
test('private source capture and bounded durable claims',async t=>{
 const {PGlite}=req('@electric-sql/pglite');const pg=new PGlite();try{
 await pg.exec("CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);CREATE ROLE supabase_auth_admin;GRANT USAGE ON SCHEMA auth TO supabase_auth_admin;GRANT DELETE,SELECT ON auth.users TO supabase_auth_admin;CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;");
 const sql=readFileSync(root+'scripts/d1-migration/source-auth-outbox.sql','utf8');
 await assert.rejects(pg.exec(sql),/attestation/);
 await pg.exec("SET d1_auth_bridge.install_attestation='auth-users-delete-trigger-role-verified';");await assert.rejects(pg.exec(sql),/source configuration/);
 await pg.exec("SET d1_auth_bridge.source_id='"+sourceId+"';SET d1_auth_bridge.namespace='"+namespace+"';");await pg.exec(sql);
 await pg.exec('UPDATE d1_auth_bridge.control SET enabled=true');
 const call=async(fn,args)=>{const x=await pg.query('SELECT d1_auth_bridge.'+fn+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') AS value',args);return x.rows[0].value};
 await t.test('capture is transactional, Auth-only, private and invoker restricted',async()=>{
  await pg.query('INSERT INTO auth.users VALUES($1),($2)',[id(10),id(11)]);
  await pg.exec('BEGIN;SET LOCAL ROLE supabase_auth_admin;');await pg.query('DELETE FROM auth.users WHERE id=$1',[id(10)]);await pg.exec('ROLLBACK');assert.equal((await pg.query('SELECT count(*)::int n FROM d1_auth_bridge.event')).rows[0].n,0);
  await pg.exec('SET ROLE supabase_auth_admin');await pg.query('DELETE FROM auth.users WHERE id=$1',[id(10)]);await assert.rejects(pg.query('SELECT * FROM d1_auth_bridge.event'),/permission|policy/);await pg.exec('RESET ROLE');
  const row=(await pg.query('SELECT * FROM d1_auth_bridge.event')).rows[0];assert.equal(row.auth_id,id(10));assert.equal(Object.hasOwn(row,'profile_id'),false);
  await pg.exec('SET ROLE authenticated');await assert.rejects(call('claim',[sourceId,namespace,id(600)]),/permission/);await pg.exec('RESET ROLE');
 });
 await t.test('claim replay is retained, unresolved claim blocks, ack requires exact binding',async()=>{
  assert.equal((await call('inspect_claim',[sourceId,namespace,id(599)])).status,'absent');
  const claim=await call('claim',[sourceId,namespace,id(601)]);assert.equal(claim.status,'claimed');assert.equal(claim.events.length,1);
  assert.equal((await call('claim',[sourceId,namespace,id(602)])).status,'blocked');assert.deepEqual(await call('inspect_claim',[sourceId,namespace,id(601)]),claim);
  await assert.rejects(call('ack',[id(999),namespace,id(601),JSON.stringify([])]),/binding/);
  const e=claim.events[0],proof={...e,sourceId,namespace,generation,barrierOperationId:e.eventId};
  await call('ack',[sourceId,namespace,id(601),JSON.stringify([proof])]);await call('ack',[sourceId,namespace,id(601),JSON.stringify([proof])]);
  await assert.rejects(call('ack',[sourceId,namespace,id(601),JSON.stringify([{...proof,barrierOperationId:id(999)}])]),/proof/);
  assert.equal((await call('claim',[sourceId,namespace,id(603)])).status,'deferred');assert.equal((await pg.query('SELECT count(*)::int n FROM d1_auth_bridge.event')).rows[0].n,1);
 });
 await t.test('retention full aborts original Auth deletion',async()=>{await pg.exec('UPDATE d1_auth_bridge.control SET retained=100000');await assert.rejects(pg.query('DELETE FROM auth.users WHERE id=$1',[id(11)]),/retention/);assert.equal((await pg.query('SELECT count(*)::int n FROM auth.users WHERE id=$1',[id(11)])).rows[0].n,1)});
 }finally{await pg.close()}
});
test('real workerd delivery, seed/restore and uncertain recovery',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-auth-sync-');let mf;try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * from './packages/db/src/d1/auth-identity-sync.ts';export * from './apps/worker/src/lib/auth-identity/delivery.ts';export * from './apps/worker/src/lib/auth-identity/config.ts';`},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'auth-sync',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'local-auth-sync'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();await d1.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT)').run();await d1.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(snapshotId,catalogHash).run();
  let mutate,after,calls=0,read=0,written=0,bytes=0;const raw=new WeakMap(),wrap=s=>{const o={bind:(...v)=>wrap(s.bind(...v))};raw.set(o,s);return o};const binding={prepare:s=>wrap(d1.prepare(s)),batch:async ss=>{calls++;const a=await d1.batch(ss.map(s=>raw.get(s)));for(const x of a){read+=x.meta.rows_read;written+=x.meta.rows_written}bytes+=Buffer.byteLength(JSON.stringify(a));await after?.();return mutate?mutate(a):a}};
  const options={sourceId,namespace,generation,snapshotId,catalogHash},store=r.createAuthIdentitySync(binding,{...options,sourceUrl:'secret-source-url-sentinel'}),manifest={...options,identities:[id(10),id(11),id(12)],events:[event(10)]};
  await t.test('closed until exact seed/import/deletion reconciliation; wrong generation refuses',async()=>{
   await assert.rejects(store.assertReady());await store.seed(manifest);assert.ok(!(await d1.prepare('SELECT manifest FROM app_auth_sync_control WHERE id=1').first()).manifest.includes('secret-source-url-sentinel'));await assert.rejects(store.assertReady());await assert.rejects(store.finishSeed(manifest));
   await d1.prepare('INSERT INTO public__user_profile(id,supabase_user_id,username,display_name) VALUES(?,?,?,?)').bind(id(210),id(10),'user10','User').run();
   const proof=await store.deliver(event(10));assert.equal(proof.barrierOperationId,event(10).eventId);assert.equal(await d1.prepare('SELECT id FROM public__user_profile WHERE supabase_user_id=?').bind(id(10)).first(),null);
   await store.finishSeed(manifest);await store.assertReady();await assert.rejects(r.createAuthIdentitySync(binding,{...options,generation:id(3)}).assertReady());
   await assert.rejects(d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(10)).run());assert.deepEqual(await store.deliver(event(10)),proof);
   await assert.rejects(store.deliver({...event(10),authId:id(11)}));assert.ok(await d1.prepare('SELECT id FROM app_auth_identity WHERE id=?').bind(id(11)).first());
  });
  await t.test('D1-first prior tombstone retains provenance; transaction rollback and unknown reply reconcile',async()=>{
   await d1.prepare('INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) VALUES(?,NULL,?)').bind(id(11),id(711)).run();assert.equal((await store.deliver(event(11))).barrierOperationId,id(711));
   await d1.prepare(`CREATE TRIGGER fail_auth_receipt BEFORE INSERT ON app_auth_delivery_receipt WHEN NEW.auth_id='${id(12)}' BEGIN SELECT RAISE(ABORT,'fixture late failure'); END`).run();await assert.rejects(store.deliver(event(12)));assert.ok(await d1.prepare('SELECT id FROM app_auth_identity WHERE id=?').bind(id(12)).first());await d1.prepare('DROP TRIGGER fail_auth_receipt').run();
   after=()=>{throw Error('lost response')};await assert.rejects(store.deliver(event(12)),/lost response/);after=null;assert.equal((await store.inspect(event(12))).authId,id(12));
   mutate=a=>a.map(x=>({...x,meta:{...x.meta,size_after:undefined}}));await assert.rejects(store.inspect(event(12)),/receipt/);mutate=null;
  });
  await t.test('restore with new generation replays retained acknowledgements before reopening',async()=>{
   const next={...options,generation:id(3)},s=r.createAuthIdentitySync(binding,next),m={...manifest,...next,previousGeneration:generation,events:[event(10),event(11),event(12)]};await s.seed(m);await assert.rejects(store.assertReady());await assert.rejects(s.finishSeed(m));for(const e of m.events)await s.deliver(e);await s.finishSeed(m);await s.assertReady();await assert.rejects(s.seed({...m,identities:[id(99)]}));
  });
  await t.test('ordinary tick stops on uncertainty; recovery reads only unless explicit resume',async()=>{
   const s=r.createAuthIdentitySync(binding,{...options,generation:id(3)}),e=event(20);let claimed=0,acked=0;const response={sourceId,namespace,claimId:id(800),status:'claimed',events:[e]};
   const source={claim:async claimId=>{claimed++;response.claimId=claimId;return response},inspect:async()=>response,ack:async()=>{acked++},close:async()=>{}};let lose=true;const target={...s,deliver:async x=>{const p=await s.deliver(x);if(lose){lose=false;throw Error('lost delivery response')}return p}};
   const drain=r.createAuthIdentityDelivery(source,target,{...options,generation:id(3)});await assert.rejects(drain.tick(),/uncertain/);await assert.rejects(drain.tick(),/stopped/);assert.equal(claimed,1);assert.equal(acked,0);
   const recovered=await drain.recover(response.claimId);assert.equal(recovered.confirmed,1);assert.equal(acked,0);await drain.recover(response.claimId,{ackConfirmed:true});assert.equal(acked,1);
   response.events=[event(21)];const callsBefore=calls;assert.equal((await drain.recover(response.claimId)).missing,1);assert.equal(calls,callsBefore+1);await drain.recover(response.claimId,{resumeMissing:true,ackConfirmed:true});assert.equal(acked,2);assert.ok(await s.inspect(event(21)));
  });
  await t.test('invalid config is inert; disabled defaults preserve PG and no secret is returned',()=>{
   assert.equal(r.parseAuthIdentityDeliveryConfig({}),undefined);assert.equal(r.parseAuthIdentityDeliveryConfig({D1_AUTH_SYNC_ENABLED:'0',D1_AUTH_SYNC_SOURCE_URL:'wrong'}),undefined);
   assert.throws(()=>r.parseAuthIdentityDeliveryConfig({D1_AUTH_SYNC_ENABLED:'1'}),/configuration/);
   assert.throws(()=>r.parseAuthIdentityDeliveryConfig({D1_AUTH_SYNC_ENABLED:'yes'}),/configuration/);
  });
  await t.test('unconfirmed restored identity/profile cannot pass an empty confirmed manifest',async()=>{
   await d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(99)).run();await d1.prepare('INSERT INTO public__user_profile(id,supabase_user_id,username,display_name) VALUES(?,?,?,?)').bind(id(299),id(99),'unconfirmed','Unconfirmed').run();
   const o={...options,generation:id(4)},s=r.createAuthIdentitySync(binding,o),m={...o,previousGeneration:id(3),identities:[],events:[]};await s.seed(m);await assert.rejects(s.finishSeed(m),/incomplete/);await assert.rejects(s.assertReady());
  });
  await t.test('restart blocked receipt names the durable pending claim, not attempted claim',async()=>{
   const source={claim:async()=>({sourceId,namespace,claimId:id(877),status:'blocked',events:[]}),inspect:async()=>{},ack:async()=>{},close:async()=>{}};
   const d=r.createAuthIdentityDelivery(source,store,options);await assert.rejects(d.tick(),e=>e.message.includes(id(877)));
  });
  await t.test('unrecorded uncertain claim is inspectable without retry, deletion or acknowledgement',async()=>{
   let writes=0;const source={claim:async()=>{writes++;throw Error('must not retry')},inspect:async claimId=>({sourceId,namespace,claimId,status:'absent',events:[]}),ack:async()=>{writes++},close:async()=>{}};
   const d=r.createAuthIdentityDelivery(source,store,options),before=calls;const result=await d.recover(id(878),{resumeMissing:true,ackConfirmed:true});assert.equal(result.claimRecorded,false);assert.equal(writes,0);assert.equal(calls,before);
  });
  await t.test('maximum manifest readiness uses bounded membership work; stale seed cannot reopen restore',async()=>{
   const o={...options,generation:id(5)},s=r.createAuthIdentitySync(binding,o),m={...o,previousGeneration:id(4),identities:[id(99),...Array.from({length:999},(_,i)=>id(10000+i))],events:[]};await s.seed(m);const beforeRead=read;await s.finishSeed(m);assert.ok(read-beforeRead<15000,'bounded maximum seed membership');await s.assertReady();await assert.rejects(store.seed(manifest));await s.assertReady();
  });
  await t.test('lost seed/finish replies reconcile the pinned manifest without replaying writes',async()=>{
   const o={...options,generation:id(6)},s=r.createAuthIdentitySync(binding,o),m={...o,previousGeneration:id(5),identities:[id(99),...Array.from({length:999},(_,i)=>id(10000+i))],events:[]};after=()=>{throw Error('lost seed reply')};await assert.rejects(s.seed(m),/lost seed/);after=null;const beforeWrite=written;assert.equal((await s.inspectSeed(m)).phase,'closed');assert.equal(written,beforeWrite);await assert.rejects(s.inspectSeed({...m,events:[event(888)]}),/manifest/);
   after=()=>{throw Error('lost finish reply')};await assert.rejects(s.finishSeed(m),/lost finish/);after=null;const afterWrite=written;assert.equal((await s.inspectSeed(m)).phase,'identity-ready');assert.equal(written,afterWrite);
  });
  t.diagnostic(JSON.stringify({fixture:'whole Auth sync suite',calls,read,written,bytes}));
 }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true})}
});
test('actual opt-in worker roots validate before pool construction and recovery is explicit',async()=>{
 const dir=mkdtempSync(tmpdir()+'/d1-auth-roots-');try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {selectWorkerBackend} from './apps/worker/src/lib/worker-backend.ts';export {runAuthIdentityRecover} from './apps/worker/src/cli/auth-identity-recover.ts';`},bundle:true,write:false,format:'esm',platform:'node',banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);"},plugins:[{name:'offline-worker-roots',setup(b){b.onResolve({filter:/d1-worker-runtime$/},()=>({path:'runtime',namespace:'offline'}));b.onResolve({filter:/auth-identity\/source$/},()=>({path:'source',namespace:'offline'}));b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='source'?`export function createAuthDeletionSource(config){globalThis.__authPool++;return {config}}`:`export function createD1WorkerRuntime(binding,options){return {options}}`}))}}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  globalThis.__authPool=0;assert.equal(r.selectWorkerBackend({}),undefined);assert.throws(()=>r.selectWorkerBackend({WORKER_DATABASE_BACKEND:'postgres',D1_AUTH_SYNC_ENABLED:'1'}));assert.equal(globalThis.__authPool,0);
  const env={WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:'https://local.example/api/internal/d1',D1_WORKER_SECRET:'a'.repeat(64),D1_WORKER_NAMESPACE:namespace,D1_IMPORT_SNAPSHOT_ID:snapshotId,D1_AUTH_SYNC_ENABLED:'1',D1_AUTH_SOURCE_ID:sourceId,D1_AUTH_GENERATION:generation,D1_AUTH_SYNC_SOURCE_URL:'postgres://dedicated:placeholder@localhost/postgres?sslmode=verify-full'};
  assert.throws(()=>r.selectWorkerBackend({...env,D1_AUTH_GENERATION:'bad'}));assert.equal(globalThis.__authPool,0);assert.ok(r.selectWorkerBackend(env).options.authSync);assert.equal(globalThis.__authPool,1);
  await assert.rejects(r.runAuthIdentityRecover({args:['--claim',id(900)]}),/native|enabled/);
  const calls=[],runtime={authSync:{recover:async(...a)=>{calls.push(a);return {confirmed:0,missing:1}}}};
  await r.runAuthIdentityRecover({runtime,args:['--claim',id(900)]});assert.deepEqual(calls[0].slice(0,2),[id(900),{resumeMissing:false,ackConfirmed:false}]);
  await r.runAuthIdentityRecover({runtime,args:['--claim',id(900),'--resume-missing','--ack-confirmed']});assert.deepEqual(calls[1][1],{resumeMissing:true,ackConfirmed:true});
  await assert.rejects(r.runAuthIdentityRecover({runtime,args:['--claim',id(900),'--unknown']}));
  const entry=readFileSync(root+'apps/worker/src/index.ts','utf8'),serve=readFileSync(root+'apps/worker/src/cli/serve.ts','utf8');assert.match(entry,/'auth-identity-recover':/);assert.match(serve,/authSync\?\.tick/);assert.match(serve,/runtime\.close\(/);
 }finally{rmSync(dir,{recursive:true,force:true});delete globalThis.__authPool}
});
test('actual source adapter keeps a private bounded pool and validates exact acknowledgements',async()=>{
 const dir=mkdtempSync(tmpdir()+'/auth-source-adapter-');try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {createAuthDeletionSource} from './apps/worker/src/lib/auth-identity/source.ts';export {D1_CATALOG_HASH} from './packages/db/src/d1/schema.ts';`},bundle:true,write:false,format:'esm',platform:'node',plugins:[{name:'no-source-network',setup(b){b.onResolve({filter:/^postgres$/},()=>({path:'driver',namespace:'offline'}));b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:`export default function(url,options){const f=globalThis.__authSource;f.pools++;f.options=options;return {unsafe(sql,args){f.calls.push({sql,args});const p=Promise.resolve().then(()=>f.answer(sql,args));p.cancel=()=>{f.canceled++};return p},end:async()=>{f.closed++}}}` }));}}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const f=globalThis.__authSource={pools:0,calls:[],closed:0,canceled:0,answer:()=>[]},o={sourceId,namespace,generation,snapshotId,catalogHash:r.D1_CATALOG_HASH,sourceUrl:'postgres://fixture:placeholder@localhost/postgres?sslmode=verify-full'};
  assert.throws(()=>r.createAuthDeletionSource({...o,sourceUrl:'not-a-url'}));assert.equal(f.pools,0);const source=r.createAuthDeletionSource(o);assert.equal(f.pools,1);assert.equal(f.calls.length,0);assert.equal(f.options.max,1);assert.equal(f.options.ssl,'verify-full');assert.equal(f.options.connection.statement_timeout,5000);
  f.answer=()=>[{value:{sourceId,namespace,claimId:id(930),status:'empty',events:[]}}];await source.claim(id(930));assert.equal(f.calls.length,1);f.answer=()=>[{value:{sourceId,namespace,claimId:id(930),acknowledged:1}}];await source.ack(id(930),[{...event(10),sourceId,namespace,generation,barrierOperationId:event(10).eventId}]);assert.match(f.calls[1].sql,/\$4::text::jsonb/);assert.ok(Array.isArray(JSON.parse(f.calls[1].args[3])));
  f.answer=()=>[{value:{sourceId:id(999),namespace,claimId:id(930),acknowledged:1}}];await assert.rejects(source.ack(id(930),[{...event(10),sourceId,namespace,generation,barrierOperationId:event(10).eventId}]),/receipt/);
  const ac=new AbortController();ac.abort();const before=f.calls.length;await assert.rejects(source.claim(id(931),ac.signal));assert.equal(f.calls.length,before);
  await source.close();await source.close();assert.equal(f.closed,1);await assert.rejects(source.claim(id(932)),/closed/);assert.equal(f.calls.length,before);
 }finally{rmSync(dir,{recursive:true,force:true});delete globalThis.__authSource}
});

test('actual recovery dispatcher refuses missing opt-in before any storage startup',async()=>{
 const dir=mkdtempSync(tmpdir()+'/auth-dispatch-');try{
  const built=await tools('esbuild').build({entryPoints:[root+'apps/worker/src/index.ts'],bundle:true,write:false,format:'esm',platform:'node',banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}});writeFileSync(dir+'/worker.mjs',built.outputFiles[0].text);
  for(const extra of [{},{WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:'https://offline.example/api/internal/d1',D1_WORKER_NAMESPACE:namespace,D1_WORKER_SECRET:'a'.repeat(64),D1_IMPORT_SNAPSHOT_ID:snapshotId}]){
   const code=`globalThis.fetch=async()=>{throw Error('FORBIDDEN NETWORK')};process.argv=['node','worker','auth-identity-recover'];await import(${JSON.stringify(pathToFileURL(dir+'/worker.mjs').href)});`;
   const result=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,SENTRY_DSN:'',...extra}});assert.equal(result.status,1);assert.match(result.stderr,/Auth recovery requires enabled native delivery/);assert.doesNotMatch(result.stderr,/FORBIDDEN NETWORK/);
  }
 }finally{rmSync(dir,{recursive:true,force:true})}
});
