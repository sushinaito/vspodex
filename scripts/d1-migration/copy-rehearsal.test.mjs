import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract,createExportQuery,receiptSchema,beginImport,applyChunk,completeImport} from './transfer.mjs';
import {dependencyOrder,createCopyManifest,createTableStream} from './copy-manifest.mjs';
import {readTargetSchema,verifyCopy} from './copy-verifier.mjs';
import {freezeCopy,inspectCopyFreeze,releaseCopyFreeze} from './copy-freeze.mjs';
import {importTriggerPlan} from './copy-import-triggers.mjs';
const req=createRequire(new URL('../../apps/worker/package.json',import.meta.url)),postgres=req('postgres'),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const pgBin=['/opt/homebrew/opt/postgresql@17/bin','/usr/lib/postgresql/17/bin'].find(p=>existsSync(p+'/initdb')),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),contract=createContract(catalog),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';

test('whole-source-shaped local PostgreSQL snapshot -> every application table -> frozen D1 proof -> fresh-generation restore',{skip:!pgBin?'Local PostgreSQL17 required; no hosted fallback':false},async t=>{
 const dir=mkdtempSync((existsSync('/private/tmp')?'/private/tmp':tmpdir())+'/copy-rehearsal-');let started=false,pg,other,mf;
 const run=(name,args)=>{const r=spawnSync(pgBin+'/'+name,args,{encoding:'utf8',env:{PATH:process.env.PATH,TMPDIR:tmpdir(),LC_ALL:'C',LANG:'C'},timeout:30000});assert.equal(r.status,0,r.stderr||r.stdout);};
 try{
  const socket=createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));run('initdb',['-D',dir+'/pg','-A','trust','-U','postgres','--no-locale','-E','UTF8']);run('pg_ctl',['-D',dir+'/pg','-l',dir+'/postgres.log','-o',`-h 127.0.0.1 -p ${port} -k ${dir}`,'-w','start']);started=true;
  const options={host:'127.0.0.1',port,database:'postgres',username:'postgres',max:1,prepare:false,connection:{statement_timeout:10000,lock_timeout:1000}};pg=postgres(options);other=postgres(options);
  await pg.unsafe('CREATE SCHEMA cursor_review;CREATE SCHEMA subtitle_runner_api;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY,email_confirmed_at timestamptz,phone_confirmed_at timestamptz,deleted_at timestamptz,last_sign_in_at timestamptz)');
  const blockedSource=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8').match(/CREATE OR REPLACE FUNCTION public\.is_blocked_kamito_account_url[\s\S]*?\$function\$;/)[0];await pg.unsafe(blockedSource);assert.equal((await pg.unsafe("SELECT md5(pg_get_functiondef('public.is_blocked_kamito_account_url(text)'::regprocedure)) hash"))[0].hash,catalog.functions.find(f=>f.name==='is_blocked_kamito_account_url').definitionMd5);
  for(const e of catalog.enums)await pg.unsafe('CREATE TYPE '+q(e.schema)+'.'+q(e.name)+' AS ENUM('+e.labels.map(x=>"'"+x.replaceAll("'","''")+"'").join(',')+')');
  for(const key of dependencyOrder(catalog).tables){const table=catalog.tables.find(x=>x.schema+'.'+x.name===key),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c','f'].includes(c.kind)))defs.push('CONSTRAINT '+q(c.name)+' '+c.definition);await pg.unsafe('CREATE TABLE '+q(table.schema)+'.'+q(table.name)+'('+defs.join(',')+')');}
  await pg.unsafe("INSERT INTO auth.users(id,email_confirmed_at) VALUES($1,'2026-09-01T00:00:00Z')",[id(1)]);
  await pg.unsafe("INSERT INTO public.channel(id,slug,display_name,primary_platform,review_status,aliases) VALUES($1,'copy-alpha','雪 Café','youtube','approved',ARRAY['ＡＢＣ',NULL,'雪'])",[id(2)]);
  await pg.unsafe("INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,description) VALUES($1,$2,'youtube','copy-video','雪遊び café','ended','2026-09-29T00:00:00.000001Z','日本語 🎵')",[id(3),id(2)]);
  await pg.unsafe("INSERT INTO public.user_profile(id,supabase_user_id,username,display_name) VALUES($1,$2,'copy-user','Copy user')",[id(4),id(1)]);
  await pg.unsafe("INSERT INTO public.stream_note(id,user_id,stream_id,body,position_seconds) VALUES($1,$2,$3,'private copy note',2)",[id(5),id(4),id(3)]);
  await pg.unsafe("INSERT INTO public.song(id,canonical_title,song_type,external_ids) VALUES($1,'雪 Café','original','{\"large\":9007199254740993}')",[id(6)]);
  await pg.unsafe("INSERT INTO public.release_note(id,release_date,items) VALUES($1,'2026-09-29','[]')",[id(7)]);
  await pg.unsafe("INSERT INTO cursor_review.config(id,mode,url,api_key) VALUES(true,'active','https://api.cursor.com/synthetic-local-only','synthetic-local-only')");
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'copy-rehearsal',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{FIRST:'copy-first',RESTORED:'copy-restored'}}]}),telemetry:{enabled:false}});
  const code=await tools('esbuild').build({stdin:{resolveDir:new URL('../../',import.meta.url).pathname,contents:"export {createAuthIdentitySync} from './packages/db/src/d1/auth-identity-sync.ts';"},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/auth.mjs',code.outputFiles[0].text);const{createAuthIdentitySync}=await import(pathToFileURL(dir+'/auth.mjs'));
  const snapshot=await pg.begin('isolation level repeatable read read only',async tx=>{
   const sourceSnapshot=(await tx.unsafe('SELECT pg_current_snapshot()::text value'))[0].value;
   const authIds=(await tx.unsafe('SELECT id::text id FROM auth.users ORDER BY id')).map(x=>x.id);
   await other.unsafe("UPDATE public.channel SET display_name='newer live source' WHERE id=$1",[id(2)]);
   const tables=[];let sourceCalls=2,sourceBytes=0;
   for(const key of dependencyOrder(catalog).tables){const table=contract.tables.find(x=>x.key===key),pages=[];let after=null;for(let n=0;n<3;n++){const query=createExportQuery(contract,key,{after,limit:1,maxBytes:262144}),out=await tx.unsafe(query.sql,query.params);sourceCalls++;assert.equal(out.length,1);const result={rows:out[0].rows,bytes:out[0].bytes,payload:out[0].payload};sourceBytes+=result.bytes;pages.push({after,limit:1,maxBytes:262144,result});if(!result.rows)break;after=table.primaryKey.map(k=>result.payload.at(-1)[k]);}assert.equal(pages.at(-1).result.rows,0,'finite fixture export must terminate: '+key+' '+JSON.stringify(pages.map(p=>({after:p.after,rows:p.result.rows,pk:p.result.payload?.map(r=>table.primaryKey.map(k=>r[k]))}))));tables.push({key,pages});}
   return{sourceSnapshot,authIds,tables,sourceCalls,sourceBytes};
  });
  let oldProof;
  for(const [binding,generation,op]of[['FIRST',id(20),id(30)],['RESTORED',id(21),id(31)]]){
   // As the operator tool does: the import-time schema first; the triggers an imported row would fire into a copied table after the import.
   const plan=importTriggerPlan([...buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements.map(s=>s.sql),...receiptSchema],contract.tables.map(x=>x.target));
   const db=await mf.getD1Database(binding);for(const sql of plan.importStatements)await db.prepare(sql).run();
   const importSchema=await readTargetSchema(db);
   const pins={sourceId:id(10),namespace:'whole-copy-local',generation,snapshotId:'whole-copy-snapshot',catalogHash:contract.hash,sourceSnapshot:snapshot.sourceSnapshot};const{sourceSnapshot,...authOptions}=pins,authManifest={...authOptions,identities:snapshot.authIds,events:[]},auth=createAuthIdentitySync(db,authOptions);
   const guard={importSchemaHash:importSchema.hash,absentTriggers:plan.deferred};
   await auth.seed(authManifest);await beginImport(db,{...pins,...guard});const references=new Map();
   // Import one page at a time in dependency order, as the operator tool does from its page files.
   let importCalls=0;for(const key of dependencyOrder(catalog).tables){const stream=createTableStream(catalog,{pins,key}),table=snapshot.tables.find(x=>x.key===key);for(const page of table.pages){const{chunk}=stream.accept(page);if(chunk){await applyChunk(db,contract,chunk,guard);importCalls+=2;}}}
   // Completion is recorded once every bound receipt is present (the tool does this before the Auth finalisation).
   const expected=new Map();for(const key of dependencyOrder(catalog).tables){const stream=createTableStream(catalog,{pins,key});for(const page of snapshot.tables.find(x=>x.key===key).pages)stream.accept(page);const summary=stream.finish();if(summary.chunkCount)expected.set(key,[key,summary.chunkCount-1,summary.headChunkHash]);}
   await completeImport(db,{snapshotId:pins.snapshotId,catalogHash:pins.catalogHash,importSchemaHash:guard.importSchemaHash,chunkCount:[...expected.values()].reduce((n,head)=>n+head[1]+1,0),heads:[...expected.values()]});importCalls++;
   await auth.finishSeed(authManifest);
   for(const sql of plan.postImportStatements)await db.prepare(sql).run();
   const manifest=await createCopyManifest(catalog,{pins,authManifest,targetSchema:(await readTargetSchema(db)).schema,deferredTriggers:plan.deferred,tables:snapshot.tables,onReference:r=>references.set(r.table,[...(references.get(r.table)??[]),r])});
   assert.equal(manifest.importSchemaHash,importSchema.hash,'rows were imported on the schema the manifest pins for the import');assert.equal(manifest.deferredTriggers.length,plan.postImportStatements.length);
   assert.equal(JSON.stringify(manifest).includes('雪 Café'),false,'the manifest references pages; it holds no rows');
   const pages=async function*(key){const list=snapshot.tables.find(x=>x.key===key).pages,refs=references.get(key);for(const[i,page]of list.entries())yield{page,reference:refs[i]};};
   assert.equal(await db.prepare('SELECT display_name FROM public__channel WHERE id=?').bind(id(2)).first('display_name'),'雪 Café');assert.equal(await db.prepare('SELECT capture_enabled FROM app_cursor_control').first('capture_enabled'),0);
   const frozen=await freezeCopy(db,catalog,manifest,{operationId:op}),proof=await inspectCopyFreeze(db,catalog,manifest,{operationId:op});const result=await verifyCopy(db,catalog,manifest,{pages,freeze:proof,maxStatements:12});
   assert.equal(result.status,'application-copy-verified');assert.equal(result.applicationTables,contract.tables.length);assert.equal(result.applicationRows,7);assert.deepEqual(result.pending,[]);assert.equal(result.rowsWritten,0);assert.equal(result.activationAuthorized,false);
   if(oldProof)await assert.rejects(verifyCopy(db,catalog,manifest,{pages,freeze:oldProof}),/freeze/i);oldProof=proof;
   await assert.rejects(db.prepare("UPDATE public__stream SET title='changed while frozen'").run(),/copy frozen/);const released=await releaseCopyFreeze(db,catalog,manifest,{operationId:op});
   t.diagnostic(JSON.stringify({binding,sourceCalls:snapshot.sourceCalls,sourceBytes:snapshot.sourceBytes,importCalls,frozen,result,released}));
  }
 }finally{await pg?.end({timeout:2});await other?.end({timeout:2});await mf?.dispose();if(started)run('pg_ctl',['-D',dir+'/pg','-m','immediate','-w','stop']);rmSync(dir,{recursive:true,force:true});}
});
