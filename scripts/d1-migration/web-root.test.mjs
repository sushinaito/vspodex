// Request-root backend selection for the Workers entry. The root and the server
// code are bundled separately here, as they are in the deployed Worker, so the
// test also proves the storage scope is shared across bundle copies.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const SNAPSHOT='root-fixture-snapshot';

async function bundle(dir,name,contents) {
  const built=await tools('esbuild').build({
    stdin:{resolveDir:root,contents},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',
    banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},
    plugins:[{name:'offline',setup(b) {
      b.onResolve({filter:/^postgres$/},()=>({path:'postgres',namespace:'offline'}));
      b.onResolve({filter:/^server-only$/},()=>({path:'empty',namespace:'offline'}));
      b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='postgres'?"export default function(){globalThis.__rootPgCalls=(globalThis.__rootPgCalls??0)+1;throw Error('PostgreSQL constructor trap')}":''}));
    }}],
  });
  writeFileSync(`${dir}/${name}.mjs`,built.outputFiles[0].text);
  return import(pathToFileURL(`${dir}/${name}.mjs`));
}
/** Counts every statement the root or the request sends to a binding. */
function counted(db) {
  const calls=[];
  return {calls,binding:{prepare(sql){calls.push(sql);return db.prepare(sql);},batch(statements){calls.push('batch:'+statements.length);return db.batch(statements);}}};
}
const drain=async response=>{const chunks=[];for await(const chunk of response.body)chunks.push(Buffer.from(chunk).toString());return chunks;};

test('Workers request root selects the web database backend',{timeout:180000},async t=>{
  const dir=mkdtempSync(tmpdir()+'/d1-web-root-');let mf;const env={DATABASE_URL:process.env.DATABASE_URL},error=console.error,reported=[];
  try {
    process.env.DATABASE_URL='postgresql://offline.invalid/fixture';globalThis.__rootPgCalls=0;console.error=(...args)=>{reported.push(args.map(String).join(' '));};
    const entry=await bundle(dir,'entry',"export {withWebBackend} from './apps/web/cloudflare/native-backend.ts';");
    const server=await bundle(dir,'server',"export {currentNativeWebContext,getNativeWebStore} from './apps/web/lib/db/native-web-context.ts';export {getDb,withNativeStorageWork} from './packages/db/src/index.ts';export {D1_CATALOG_HASH} from './packages/db/src/d1/schema.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';export {validateSongSearchOptions} from './packages/db/src/d1/song-search.ts';export * as identity from './packages/db/src/d1/native-identity.ts';");
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-root',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{A:'web-root-a',B:'web-root-b',C:'web-root-c'}}]}),telemetry:{enabled:false}});
    const [a,b,c]=await Promise.all(['A','B','C'].map(name=>mf.getD1Database(name)));
    const schema=buildSchema(catalog,{allowIncompleteForLocalTests:true});
    assert.equal(schema.catalogHash,server.D1_CATALOG_HASH);
    // The dependency-free identity the entry pins must equal the generated values.
    assert.equal(server.identity.NATIVE_CATALOG_HASH,server.D1_CATALOG_HASH);assert.equal(server.identity.NATIVE_TEXT_PROFILE_ID,server.POSTGRES_TEXT_PROFILE.id);
    for(const options of [{textProfile:server.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},{textProfile:server.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:20000},{textProfile:'other',similarityThreshold:0.3},{textProfile:server.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.31},{textProfile:server.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:20001},{textProfile:server.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:0}]) {
      const outcome=f=>{try {f(options);return 'ok';} catch(e) {return e.message;}};
      assert.equal(outcome(server.identity.validateNativeSearchOptions),outcome(server.validateSongSearchOptions));
    }
    for(const [db,marker,snapshot] of [[a,'alpha',SNAPSHOT],[b,'beta',SNAPSHOT],[c,'gamma','another-snapshot']]) {
      for(const s of schema.statements)await db.prepare(s.sql).run();
      await db.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY CHECK(id=1),snapshot_id TEXT NOT NULL,catalog_hash TEXT NOT NULL)').run();
      await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(snapshot,schema.catalogHash).run();
      await db.prepare('CREATE TABLE root_marker(name TEXT NOT NULL)').run();await db.prepare('INSERT INTO root_marker VALUES(?)').bind(marker).run();
    }
    const markerStore=binding=>({read:async()=>(await binding.prepare('SELECT name FROM root_marker').all()).results[0].name});
    const native=(db,namespace='web-root-a-v1')=>{const spy=counted(db);return {spy,env:{APP_DATABASE_BACKEND:'d1',APP_DB:spy.binding,APP_DB_NAMESPACE:namespace,D1_IMPORT_SNAPSHOT_ID:SNAPSHOT}};};

    await t.test('PostgreSQL is the default: no scope and no D1 I/O',async()=>{
      for(const backend of [undefined,'','postgres']) {
        const spy=counted(a);let seen='unset';
        const response=await entry.withWebBackend({APP_DATABASE_BACKEND:backend,APP_DB:spy.binding,APP_DB_NAMESPACE:'web-root-a-v1',D1_IMPORT_SNAPSHOT_ID:SNAPSHOT},async()=>{seen=server.currentNativeWebContext();return new Response('source');});
        assert.equal(await response.text(),'source');assert.equal(seen,undefined);assert.deepEqual(spy.calls,[]);
      }
    });

    await t.test('invalid native configuration fails closed before any I/O',async()=>{
      const spy=counted(a),good={APP_DATABASE_BACKEND:'d1',APP_DB:spy.binding,APP_DB_NAMESPACE:'web-root-a-v1',D1_IMPORT_SNAPSHOT_ID:SNAPSHOT};
      const bad=[{...good,APP_DATABASE_BACKEND:'sqlite'},{...good,APP_DATABASE_BACKEND:'D1'},{...good,APP_DB:undefined},{...good,APP_DB:{prepare(){}}},{...good,APP_DB_NAMESPACE:undefined},{...good,APP_DB_NAMESPACE:'bad namespace'},{...good,D1_IMPORT_SNAPSHOT_ID:undefined},{...good,D1_IMPORT_SNAPSHOT_ID:'bad snapshot!'}];
      for(const config of bad) {
        let served=0;const response=await entry.withWebBackend(config,async()=>{served++;return new Response('never');});
        assert.equal(response.status,503);assert.equal(response.headers.get('cache-control'),'private, no-store');assert.equal(served,0);
        assert.deepEqual(await response.json(),{error:'storage-unavailable'});
      }
      assert.deepEqual(spy.calls,[]);assert.equal(globalThis.__rootPgCalls,0);
    });

    await t.test('import identity is verified once per binding; a mismatch refuses without serving',async()=>{
      const wrong=native(c,'web-root-c-v1');let served=0;
      for(let i=0;i<2;i++) {const response=await entry.withWebBackend(wrong.env,async()=>{served++;return new Response('never');});assert.equal(response.status,503);}
      assert.equal(served,0);assert.equal(wrong.spy.calls.length,2,'a failed identity check is not cached as success');
      const right=native(a);
      for(let i=0;i<3;i++) {const response=await entry.withWebBackend(right.env,async()=>new Response('ok'));assert.equal(await response.text(),'ok');}
      assert.equal(right.spy.calls.length,1,'one identity read for three requests');
    });

    await t.test('scope reaches a separately bundled server copy and blocks PostgreSQL',async()=>{
      const {env:config}=native(a);
      const response=await entry.withWebBackend(config,async()=>{
        const context=server.currentNativeWebContext();assert.equal(context.options.namespace,'web-root-a-v1');
        return new Response(await server.getNativeWebStore(markerStore).read());
      });
      assert.equal(await response.text(),'alpha');
      reported.length=0;
      const violated=await entry.withWebBackend(config,async()=>{try {server.getDb();} catch {/* a swallowed fallback must still fail the request */}return new Response('leaked');});
      assert.equal(violated.status,500);assert.deepEqual(await violated.json(),{error:'storage-violation'});assert.equal(violated.headers.get('cache-control'),'private, no-store');
      assert.equal(globalThis.__rootPgCalls,0);assert.equal(reported.length,1);assert.match(reported[0],/native-storage/);
    });

    // Work that belongs to a request keeps that request's async context, so these
    // probes are created inside `serve` and released by the test afterwards.
    const gated=()=>{let open;const gate=new Promise(resolve=>{open=resolve;});return {gate,open};};

    await t.test('a streamed body keeps the scope until its last chunk, then the lifetime ends',async()=>{
      const {env:config}=native(a),after=gated();let store,late,afterEnd;
      const response=await entry.withWebBackend(config,async()=>{
        store=server.getNativeWebStore(markerStore);const stream=new TransformStream(),writer=stream.writable.getWriter(),text=new TextEncoder();
        // Rendering continues after the Response is returned, as a streamed page does.
        late=(async()=>{await writer.write(text.encode('shell;'));await new Promise(resolve=>setTimeout(resolve,20));await writer.write(text.encode('tail:'+await store.read()));await writer.close();})();
        afterEnd=(async()=>{await after.gate;return store.read();})();afterEnd.catch(()=>{});
        return new Response(stream.readable,{status:203,headers:{'x-fixture':'kept'}});
      });
      assert.equal(response.status,203);assert.equal(response.headers.get('x-fixture'),'kept');
      assert.deepEqual((await drain(response)).join(''),'shell;tail:alpha');await late;
      after.open();await assert.rejects(afterEnd,/lifetime has ended/);
      await assert.rejects(store.read(),/different or completed request/,'a leaked store is unusable outside its request');
    });

    await t.test('a cancelled body ends the scope and later work cannot use it',async()=>{
      const {env:config}=native(a),before=gated(),after=gated();let early,lateRead;
      const response=await entry.withWebBackend(config,async()=>{
        const store=server.getNativeWebStore(markerStore);
        early=(async()=>{await before.gate;return store.read();})();lateRead=(async()=>{await after.gate;return store.read();})();lateRead.catch(()=>{});
        return new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('first'));}}));
      });
      const reader=response.body.getReader();await reader.read();before.open();assert.equal(await early,'alpha');
      await reader.cancel('client went away');after.open();await assert.rejects(lateRead,/lifetime has ended/);
    });

    await t.test('detached fills keep their own bounded lifetime after the response ends',async()=>{
      const {env:config}=native(a);let fill,release;
      const response=await entry.withWebBackend(config,async()=>{
        const store=server.getNativeWebStore(markerStore);
        fill=server.withNativeStorageWork(async()=>{await new Promise(resolve=>{release=resolve;});return store.read();});
        return new Response('done');
      });
      assert.equal(await response.text(),'done');release();assert.equal(await fill,'alpha');
    });

    await t.test('concurrent requests on different bindings stay isolated',async()=>{
      const first=native(a,'web-root-a-v1'),second=native(b,'web-root-b-v1');
      const serve=gate=>async()=>{const store=server.getNativeWebStore(markerStore);await gate;return new Response(server.currentNativeWebContext().options.namespace+'='+await store.read());};
      let open;const gate=new Promise(resolve=>{open=resolve;});
      const pending=[entry.withWebBackend(first.env,serve(gate)),entry.withWebBackend(second.env,serve(gate))];open();
      const [one,two]=await Promise.all(pending);
      assert.equal(await one.text(),'web-root-a-v1=alpha');assert.equal(await two.text(),'web-root-b-v1=beta');
    });

    // The deployed composition: worker.mjs with a stub OpenNext in front of the
    // separately bundled server copy. Every D1 request must carry an admission.
    await t.test('the composed Worker admits every D1 request and refuses search without the ledger (F14)',async()=>{
      const built=await tools('esbuild').build({
        stdin:{resolveDir:root,contents:"export {default} from './apps/web/cloudflare/worker.mjs';"},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',
        banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},
        plugins:[{name:'offline-worker',setup(b) {
          b.onResolve({filter:/\.open-next\/worker\.js$/},()=>({path:'open-next',namespace:'offline'}));
          b.onResolve({filter:/^postgres$/},()=>({path:'postgres',namespace:'offline'}));
          b.onResolve({filter:/^server-only$/},()=>({path:'empty',namespace:'offline'}));
          b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='open-next'?'export default {fetch:(request,env,ctx)=>globalThis.__rootOpenNext(request,env,ctx)};export class DOQueueHandler {}'
            :a.path==='postgres'?"export default function(){globalThis.__rootPgCalls=(globalThis.__rootPgCalls??0)+1;throw Error('PostgreSQL constructor trap')}":''}));
        }}],
      });
      writeFileSync(`${dir}/worker.mjs`,built.outputFiles[0].text);const worker=(await import(pathToFileURL(`${dir}/worker.mjs`))).default;
      const ledgerMf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-root-ledger',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{L:'web-root-ledger'}}]}),telemetry:{enabled:false}});
      try {
        const ledger=await ledgerMf.getD1Database('L');
        for(const statement of readFileSync(new URL('../../apps/web/cloudflare/migrations/search-budget/0001.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean))await ledger.exec(statement.replace(/\s+/g,' '));
        const seen=[];let served=0;
        globalThis.__rootOpenNext=async request=>{served++;seen.push([new URL(request.url).pathname,server.currentNativeWebContext()?.search]);return new Response('served');};
        const limiter={limit:async()=>({success:true})};
        const {env:base}=native(a);
        const env={...base,SEARCH_BUDGET_DB:ledger,SEARCH_PAGE_LIMITER:limiter,SEARCH_TYPEAHEAD_LIMITER:limiter,SEARCH_BUDGET_KEY:'fixture-secret',
          SEARCH_BUDGET_DAY_ROWS:'200000000',SEARCH_BUDGET_HOUR_ROWS:'60000000',SEARCH_BUDGET_CLIENT_DAY_ROWS:'40000000',SEARCH_BUDGET_INFLIGHT_ROWS:'20000000'};
        const call=async(path,config=env)=>{const pending=[];const response=await worker.fetch(new Request('https://staging.vspodex.app'+path,{headers:{'cf-connecting-ip':'192.0.2.7'}}),config,{waitUntil:p=>pending.push(p),passThroughOnException(){}});const text=await response.text();await Promise.all(pending);return {status:response.status,text};};
        for(const [path,expected] of [['/search?q=Apex',{state:'admitted',ceilingRows:12000000}],['/ja/search?q=Apex&tab=archive',{state:'admitted',ceilingRows:6000000}],['/api/search?q=Apex',{state:'admitted',ceilingRows:5000000}],
          ['/api/command-palette/search?q=Apex',{state:'admitted',ceilingRows:3000000}],['/api/categories/index',{state:'admitted',ceilingRows:300000}],
          ['/category?utm_source=feed',{state:'admitted',ceilingRows:600000}],['/category?game=apex',{state:'exempt'}],
          ['/channels',{state:'exempt'}],['/search',{state:'exempt'}],['/api/command-palette/search?q=',{state:'exempt'}],['/watch/youtube/x',{state:'exempt'}]]) {
          seen.length=0;const result=await call(path);
          assert.equal(result.status,200,path);assert.equal(result.text,'served',path);assert.equal(seen.length,1,path);assert.equal(seen[0][1]?.state,expected.state,path);
          if(expected.ceilingRows)assert.equal(seen[0][1].ceilingRows,expected.ceilingRows,path);
        }
        assert.equal((await ledger.prepare('SELECT count(*) n FROM search_budget_ticket').first()).n,0);
        assert.equal((await ledger.prepare("SELECT sum(admitted) n FROM search_budget_window WHERE client='' AND win LIKE 'd%'").first()).n,6);

        const {SEARCH_BUDGET_DB,...withoutLedger}=env;served=0;seen.length=0;reported.length=0;
        for(const path of ['/search?q=Apex','/api/search?q=Apex','/api/categories/index','/category']) {const result=await call(path,withoutLedger);assert.equal(result.status,503,path);}
        assert.equal(served,0);assert.ok(reported.some(line=>/search-budget/.test(line)));
        const page=await call('/channels',withoutLedger);assert.equal(page.text,'served');assert.equal(seen[0][1]?.state,'exempt');
        // Without the client secret search refuses too, before the ledger.
        const {SEARCH_BUDGET_KEY:_key,...withoutKey}=env;served=0;const windows=(await ledger.prepare('SELECT count(*) n FROM search_budget_window').first()).n;
        for(const config of [withoutKey,{...withoutKey,SEARCH_BUDGET_KEY:''}])for(const path of ['/search?q=Apex','/api/search?q=Apex','/api/categories/index']) {const result=await call(path,config);assert.equal(result.status,503,path);}
        assert.equal(served,0);assert.equal((await ledger.prepare('SELECT count(*) n FROM search_budget_window').first()).n,windows);

        const {APP_DATABASE_BACKEND,...postgres}=env;seen.length=0;const before=(await ledger.prepare('SELECT count(*) n FROM search_budget_window').first()).n;
        assert.equal((await call('/search?q=Apex',postgres)).text,'served');assert.equal(seen[0][1],undefined);
        assert.equal((await ledger.prepare('SELECT count(*) n FROM search_budget_window').first()).n,before);
      } finally {delete globalThis.__rootOpenNext;await ledgerMf.dispose();}
    });
  } finally {
    console.error=error;if(env.DATABASE_URL===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=env.DATABASE_URL;
    await mf?.dispose();rmSync(dir,{recursive:true,force:true});
  }
});
