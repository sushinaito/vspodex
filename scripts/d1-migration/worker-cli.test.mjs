import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract} from './transfer.mjs';
import {d1BridgeSocket} from './worker-cli-d1-bridge.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const secret='a'.repeat(64),origin='https://d1.fixture',hash=createContract(catalog).hash;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn)=>{const until=Date.now()+8000;while(!await fn()){if(Date.now()>until)throw Error('CLI wait timed out');await sleep(10);}};
test('real worker CLI selects one native backend and uses the signed remote protocol',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-worker-cli-'),children=[];let mf,bridge,calls=0,reads=0,writes=0,bytes=0;
 try{
  const script=(await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';import {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export default {fetch:handleRemoteD1Request};"},bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].text;
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'worker-cli',modules:true,script,compatibilityDate:'2026-09-01',d1Databases:{APP_DB:'worker-cli-local'},bindings:{D1_WORKER_ENABLED:'1',D1_WORKER_ORIGIN:origin,D1_WORKER_NAMESPACE:'fixture',D1_WORKER_SECRET:secret}}]}),telemetry:{enabled:false}});
  const db=await mf.getD1Database('APP_DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
  await db.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT)').run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind('fixture',hash).run();
  for(const table of ['public__youtube_status_control','public__external_live_control','cursor_review__config'])await db.prepare('INSERT INTO '+table+'(id)VALUES(1)').run();
  for(const bucket of ['capabilities','snapshots','corrections','rows'])await db.prepare("INSERT INTO public__grok_correction_budget(bucket,hour_start,day_start)VALUES(?,strftime('%Y-%m-%dT%H:00:00.000000Z','now'),date('now'))").bind(bucket).run();
  bridge=http.createServer(async(req,res)=>{try{calls++;const parts=[];for await(const b of req)parts.push(b);const response=await mf.dispatchFetch(origin+'/api/internal/d1',{method:'POST',headers:req.headers,body:Buffer.concat(parts)});const text=await response.text();bytes+=Buffer.byteLength(text);const value=JSON.parse(text);for(const r of value.result??[]){reads+=r?.meta?.rows_read??0;writes+=r?.meta?.rows_written??0;}res.writeHead(response.status,{'content-type':'application/json'});res.end(text);}catch(e){res.writeHead(500);res.end('fixture error');}});await new Promise(r=>bridge.listen(0,'127.0.0.1',r));
  // D1 reaches the bridge only through the worker's dedicated agent (worker-cli-d1-bridge.mjs).
  writeFileSync(dir+'/preload.mjs',`globalThis.fetch=url=>{throw Error(String(url)===${JSON.stringify(origin+'/api/internal/d1')}?'D1 request outside the dedicated keep-alive agent':'Fixture rejected outbound provider');};`);
  const built=await tools('esbuild').build({entryPoints:[root+'apps/worker/src/index.ts'],bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);"},plugins:[{name:'no-postgres',setup(b){b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:"export function db(){throw Error('FORBIDDEN_POSTGRES');}export function workerDatabaseStatus(){throw Error('FORBIDDEN_POSTGRES_STATUS');}export async function closeDb(){}"}));}},d1BridgeSocket(bridge.address().port)]});writeFileSync(dir+'/cli.mjs',built.outputFiles[0].text);
  const environment={PATH:process.env.PATH,WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:origin+'/api/internal/d1',D1_WORKER_NAMESPACE:'fixture',D1_WORKER_SECRET:secret,D1_IMPORT_SNAPSHOT_ID:'fixture',ENABLE_CHAT_INGEST:'false',STREAM_CLASSIFY_ENABLED:'false',EXTERNAL_LIVE_PAGES_ENABLED:'0',CURSOR_REVIEW_BATCH_ENABLED:'false'};
  const launch=(command,extra={},args=[])=>{const child=spawn(process.execPath,['--import',dir+'/preload.mjs',dir+'/cli.mjs',command,...args],{env:{...environment,...extra},stdio:['ignore','pipe','pipe']});children.push(child);const out={child,stdout:'',stderr:'',done:null};child.stdout.on('data',b=>out.stdout+=b);child.stderr.on('data',b=>out.stderr+=b);out.done=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('CLI timeout'));},12000);child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal});});child.once('error',reject);});return out;};
  await t.test('native one-shot commands complete with no PostgreSQL fallback',async()=>{for(const cmd of ['drain-notifications','backfill-chat','classify-streams','reconcile-scheduled','prune-viewer-snapshots','backfill-clip-spans']){const proc=launch(cmd),result=await proc.done;assert.equal(result.code,0,cmd+' '+proc.stderr);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);assert.match(proc.stdout,/completed/);}});
  await t.test('unsupported operator commands and bad backend configuration refuse without queries',async()=>{for(const [cmd,extra]of [['drain-notifications',{WORKER_DATABASE_BACKEND:'other'}],['drain-notifications',{D1_WORKER_SECRET:'bad'}],['drain-notifications',{D1_WORKER_URL:'http://wrong/api/internal/d1'}]]){const before=calls,proc=launch(cmd,extra);assert.equal((await proc.done).code,1);assert.equal(calls,before);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);}});
  await t.test('wrong namespace, signature or imported snapshot refuses before command work',async()=>{for(const extra of [{D1_WORKER_NAMESPACE:'wrong'},{D1_WORKER_SECRET:'b'.repeat(64)},{D1_IMPORT_SNAPSHOT_ID:'wrong'}]){const before=calls,proc=launch('drain-notifications',extra);assert.equal((await proc.done).code,1);assert.equal(calls,before+1);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);}});
  await t.test('import catalog identity is compiled, not accepted from environment',async()=>{await db.prepare('UPDATE _d1_import_state SET catalog_hash=?').bind('b'.repeat(64)).run();try{const before=calls,proc=launch('drain-notifications',{D1_CATALOG_HASH:'b'.repeat(64)});assert.equal((await proc.done).code,1);assert.equal(calls,before+1);assert.match(proc.stderr,/import contract mismatch/);}finally{await db.prepare('UPDATE _d1_import_state SET catalog_hash=?').bind(hash).run();}});
  await t.test('native-only chat quarantine command reaches D1 through the real CLI and refuses PostgreSQL or bad arguments before I/O',async()=>{
   const stream='00000000-0000-4000-8000-000000000001';
   let before=calls,proc;
   for(const args of [['--stream-id',stream],['--stream-id',stream,'--release','--quarantine-id',stream]]){before=calls;proc=launch('chat-quarantine',{},args);assert.equal((await proc.done).code,1);assert.equal(calls,before+2,'one startup check and one read');assert.match(proc.stderr,/No stream/);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);}
   // A release must name the quarantine it reviewed.
   for(const [extra,args,pattern] of [[{WORKER_DATABASE_BACKEND:undefined},['--stream-id',stream],/native D1/],[{},['--stream-id','bad'],/Invalid chat-quarantine argument/],[{},['--stream-id',stream,'--release'],/Invalid chat-quarantine argument/],[{},['--stream-id',stream,'--quarantine-id',stream],/Invalid chat-quarantine argument/]]){before=calls;proc=launch('chat-quarantine',extra,args);assert.equal((await proc.done).code,1);assert.equal(calls,before);assert.match(proc.stderr,pattern);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);}
  });
  await t.test('unset or explicit PostgreSQL retains the deployed backend',async()=>{for(const backend of [undefined,'postgres']){const before=calls,proc=launch('seed-vspo',{WORKER_DATABASE_BACKEND:backend});assert.equal((await proc.done).code,1);assert.equal(calls,before);assert.match(proc.stderr,/FORBIDDEN_POSTGRES/);}});
  await t.test('actual serve starts from native config, answers health then exits on SIGTERM',async()=>{
   const reservation=http.createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
   const before=calls,proc=launch('serve',{PORT:String(port)});await wait(()=>proc.stdout.includes('http listening'));
   const health=await(await fetch('http://127.0.0.1:'+port+'/health',{signal:AbortSignal.timeout(5000)})).json();assert.equal(health.database.storage,'d1');assert.equal(health.database.schemaCompatible,true);assert.equal(calls,before+1,'one cached startup check, health performs no queries');
   proc.child.kill('SIGTERM');assert.equal((await proc.done).code,0,proc.stderr);assert.doesNotMatch(proc.stderr,/FORBIDDEN_POSTGRES/);
  });
  t.diagnostic(JSON.stringify({calls,reads,writes,receiptBytes:bytes,hostedCalls:0,providerCalls:0}));
 }finally{for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');bridge?.closeAllConnections();if(bridge)await new Promise(r=>bridge.close(r));await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
