// Failure modes documented before the native branch existed (expected outcomes):
// - Unsigned, badly signed or malformed requests and a missing API key are
//   rejected before any database or provider work.
// - The catalog read returns only approved, active YouTube performances, bounded
//   by the request limit (default 1000, maximum 5000).
// - YouTube usage is ceil(scanned / 50) admitted videos.list requests; a denied
//   or failed lookup returns 503 and writes nothing, and spent units stay spent.
// - Corrections for one request commit together in one D1 batch. A failure rolls
//   every correction back; a lost or invalid acknowledgement throws once and is
//   never retried, even though the batch may already have committed.
// - Native scope never touches PostgreSQL; without it the PostgreSQL path runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash,createHmac} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {oracle} from './fixtures/web-known-youtube-oracle.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const fixture=root+'scripts/d1-migration/fixtures/web-music-durations-route-source.ts';
assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'),'52329757bb97deee2669353bdfec03411fb6cb740acc06b7e4e1c6f04a6ee198','frozen source changed');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const CLOCK="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const NOW='2026-09-29T15:00:00.000Z',MS=Date.parse(NOW),DAY='2026-09-29',STAMP='2026-09-29T15:00:00.000000Z',SEEDED='2026-08-01T00:00:00.000000Z';
const id=n=>'d0000000-0000-4000-8000-'+String(n).padStart(12,'0');
const q=s=>'"'+s.replaceAll('"','""')+'"';
const iso=seconds=>'PT'+Math.floor(seconds/60)+'M'+(seconds%60)+'S';
const KEY='fixture-durations-key456',SUFFIX=KEY.slice(-6),SECRET='fixture-internal-secret';
const ENV=['YOUTUBE_API_KEYS','YOUTUBE_API_KEY','YOUTUBE_DAILY_QUOTA_LIMIT','INTERNAL_API_SECRET','NODE_ENV'];
const ENDPOINT='https://test.invalid/api/internal/refresh-music-durations';
const sign=(body,secret=SECRET)=>'sha256='+createHmac('sha256',secret).update(body).digest('hex');

test('actual music duration refresh reads and corrects the catalog through one native store',{timeout:300000},async t=>{
  const dir=mkdtempSync(tmpdir()+'/d1-web-music-durations-');
  const savedEnv=Object.fromEntries(ENV.map(k=>[k,process.env[k]])),savedFetch=globalThis.fetch;
  let pg,mf;
  const f=globalThis.__durations={now:MS,pg:null,pgCalls:0,fetch:null};
  const configureEnvironment = () => {
    for (const key of ENV) delete process.env[key];
    process.env.YOUTUBE_API_KEYS = KEY;
    process.env.INTERNAL_API_SECRET = SECRET;
    // The ledger race exercises the final unit of this explicit project grant.
    process.env.YOUTUBE_DAILY_QUOTA_LIMIT = '60000';
  };
  try{
    configureEnvironment();
    globalThis.fetch=async()=>{throw Error('Real provider access is forbidden in this test');};
    const built=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:`
        export * as current from './apps/web/app/api/internal/refresh-music-durations/route.ts';
        export * as original from 'source:route';
        export * as sourceSchema from './packages/db/src/schema.ts';
        export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';
        export {POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';
        export {withQueryAbort} from '@tsukimi/db';`},
      bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'apps/web/node_modules'],tsconfig:root+'apps/web/tsconfig.json',
      banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const RealDate=globalThis.Date;const Date=class extends RealDate{constructor(...a){super(...(a.length?a:[globalThis.__durations.now]));}static now(){return globalThis.__durations.now;}static [Symbol.hasInstance](x){return x instanceof RealDate;}};const fetch=(...a)=>globalThis.__durations.fetch(...a);`},
      plugins:[{name:'offline',setup(b){
        b.onResolve({filter:/^next\/server$/},()=>({path:web.resolve('next/server'),external:true}));
        b.onResolve({filter:/^source:/},a=>({path:a.path,namespace:'source'}));
        b.onLoad({filter:/.*/,namespace:'source'},()=>({contents:readFileSync(fixture,'utf8'),resolveDir:root+'apps/web/app/api/internal/refresh-music-durations',loader:'ts'}));
        b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'db',namespace:'offline'}));
        b.onResolve({filter:/^postgres$/},()=>({path:'pg',namespace:'offline'}));
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='db'
          ?`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){assertPostgresStorageAllowed();globalThis.__durations.pgCalls++;if(!globalThis.__durations.pg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__durations.pg}`
          :'export default function(){throw Error("Hosted PostgreSQL forbidden")}'}));
      }}],
    });
    writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);
    const r=await import(pathToFileURL(dir+'/runtime.mjs'));

    // PostgreSQL oracle: the shared YouTube admission functions plus the catalog table.
    pg=await oracle();
    const receipt=readFileSync(root+'packages/db/migrations/0097_youtube_status_admission.sql','utf8').match(/CREATE OR REPLACE FUNCTION public\.youtube_dispatch_receipt\([\s\S]*?AS (\$\w*\$)[\s\S]*?\1;/)?.[0];
    assert.ok(receipt);await pg.exec(receipt);
    const performance=catalog.tables.find(x=>x.schema==='public'&&x.name==='performance');
    {
      const defs=performance.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));
      for(const c of performance.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));
      await pg.exec('CREATE TABLE performance('+defs.join(',')+')');
      for(const ix of performance.indexes.filter(i=>i.unique&&!performance.constraints.some(c=>c.name===i.name)))await pg.exec(ix.definition);
    }
    const {drizzle}=req('drizzle-orm/pglite');
    const pgDb=drizzle(pg,{schema:r.sourceSchema});
    const rowsOnly=target=>new Proxy(target,{get(o,key){
      if(key==='execute')return async query=>(await o.execute(query)).rows;
      if(key==='transaction')return fn=>o.transaction(tx=>fn(rowsOnly(tx)));
      const value=Reflect.get(o,key,o);return typeof value==='function'?value.bind(o):value;
    }});
    const sourceDb=rowsOnly(pgDb);

    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-durations',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'web-music-durations'}}]}),telemetry:{enabled:false}});
    const db=await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE test_clock(t INTEGER)').run();
    await db.prepare('INSERT INTO test_clock VALUES(?)').bind(MS).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)
      await db.prepare(s.sql.replaceAll('DEFAULT ('+CLOCK+')','DEFAULT ('+MS+')').replaceAll(CLOCK,'(SELECT t FROM test_clock)')).run();

    let calls=0,reads=0,writes=0,bytes=0,log=[],after=null,http=0,dispatches=[],backend='d1',durations=new Map(),failOn=0;
    const raw=new WeakMap(),info=new WeakMap();
    const single=async(method,s,sql,params)=>{
      // The legacy success recorder issues one statement outside a batch.
      const entry={sql:[sql],params:[params],kind:'ledger'};calls++;log.push(entry);
      const value=await s[method]();entry.meta=[value.meta];reads+=value.meta.rows_read;writes+=value.meta.rows_written;
      entry.bytes=Buffer.byteLength(JSON.stringify(value));bytes+=entry.bytes;return value;
    };
    const wrap=(s,sql,params=[])=>{const out={bind:(...v)=>wrap(s.bind(...v),sql,v),all:()=>single('all',s,sql,params),run:()=>single('run',s,sql,params)};raw.set(out,s);info.set(out,{sql,params});return out;};
    const kind=entry=>/UPDATE public__performance/.test(entry.sql[0])?'write':/FROM public__performance/.test(entry.sql[0])?'read':'admission';
    const binding={
      prepare:sql=>wrap(db.prepare(sql.replaceAll(CLOCK,'(SELECT t FROM test_clock)')),sql),
      batch:async ss=>{
        const entry={sql:ss.map(s=>info.get(s).sql),params:ss.map(s=>info.get(s).params)};
        entry.kind=kind(entry);calls++;log.push(entry);
        const rs=await db.batch(ss.map(s=>raw.get(s)));
        entry.meta=rs.map(v=>v.meta);
        for(const v of rs){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}
        entry.bytes=Buffer.byteLength(JSON.stringify(rs));bytes+=entry.bytes;
        return after?await after(entry,rs)??rs:rs;
      },
    };
    const inside=fn=>r.withNativeWebStorage({binding,namespace:'web-music-durations',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},fn);
    const source=async fn=>{f.pg=sourceDb;try{return await fn();}finally{f.pg=null;}};

    const ledgerTables={youtube_admission_day:['usage_date','ordinary','comments','status','search','last_key_suffix'],youtube_quota_usage:['usage_date','api_key_suffix','units_used','calls_count']};
    const ledger=async where=>{
      const out={};
      for(const [table,cols] of Object.entries(ledgerTables)){
        const order=' ORDER BY '+cols.slice(0,2).join(',');
        if(where==='pg')out[table]=(await pg.query('SELECT '+cols.map(n=>n==='usage_date'?'usage_date::text AS usage_date':n).join(',')+' FROM '+table+order)).rows;
        else out[table]=(await db.prepare('SELECT '+cols.join(',')+' FROM public__'+table+order).all()).results;
      }
      return out;
    };
    const catalogRows=async where=>where==='pg'
      ?(await pg.query(`SELECT id::text AS id,duration_seconds,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM performance ORDER BY id`)).rows
      :(await db.prepare('SELECT id,duration_seconds,updated_at FROM public__performance ORDER BY id').all()).results;
    const compareState=async()=>{
      const native=await catalogRows('d1');
      assert.deepEqual(native,await catalogRows('pg'),'catalog rows');
      assert.deepEqual(await ledger('d1'),await ledger('pg'),'YouTube ledger');
      assert.equal((await db.prepare('SELECT count(*) AS n FROM app_youtube_admission').first()).n,0);
      return native;
    };

    f.fetch=async input=>{
      const url=new URL(input);
      assert.equal(url.origin+url.pathname,'https://www.googleapis.com/youtube/v3/videos');
      assert.equal(url.searchParams.get('part'),'contentDetails');assert.equal(url.searchParams.get('key'),KEY);
      const ids=url.searchParams.get('id').split(',');
      assert.ok(ids.length>=1&&ids.length<=50,'videos.list batch size');
      http++;
      const spent=await ledger(backend);
      dispatches.push({ids,ordinary:spent.youtube_admission_day[0]?.ordinary??null});
      if(failOn===dispatches.length)return Response.json({error:{errors:[{reason:'rateLimitExceeded'}]}},{status:429});
      return Response.json({items:ids.flatMap(v=>durations.has(v)?[{id:v,contentDetails:{duration:durations.get(v)}}]:[])});
    };

    const tables=['performance','channel','youtube_admission_day','youtube_quota_usage','youtube_status_control'];
    const reset=async({legacy=false}={})=>{
      await pg.exec('TRUNCATE '+tables.join(','));
      for(const name of tables)await db.prepare('DELETE FROM public__'+name).run();
      for(const [target,run] of [['pg',(sql,p)=>pg.query(sql,p)],['d1',(sql,p)=>db.prepare(sql.replaceAll(/\$\d+/g,'?').replaceAll(/\b(channel|youtube_status_control)\b/g,'public__$1').replaceAll('true','1')).bind(...p).run()]]){
        void target;
        await run("INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,'artist','歌い手','youtube',true,'approved')",[id(1)]);
        if(legacy)await run("INSERT INTO youtube_status_control(id,mode,generation)VALUES(true,'legacy',3)",[]);
        else await run("INSERT INTO youtube_status_control(id,mode,generation,strict_since)VALUES(true,'fast',6,'2026-09-01')",[]);
      }
      calls=reads=writes=bytes=http=0;log=[];after=null;dispatches=[];durations=new Map();failOn=0;backend='d1';
      f.pgCalls=0;
      configureEnvironment();
    };
    const put=async rows=>{
      for(const row of rows){
        const keys=Object.keys(row);
        await pg.query('INSERT INTO performance('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));
        await db.prepare('INSERT INTO public__performance('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>typeof row[k]==='boolean'?Number(row[k]):row[k])).run();
      }
    };
    const track=(n,over={})=>({id:id(100+n),primary_channel_id:id(1),platform:'youtube',platform_video_id:'music'+String(n).padStart(6,'0'),performance_type:'cover_video',title_raw:'歌ってみた 🎤 '+n,released_at:null,duration_seconds:null,is_active:true,review_status:'approved',created_at:SEEDED,updated_at:SEEDED,...over});
    // Every branch, inserted in an order unrelated to any index.
    const small=()=>[
      track(7,{review_status:'pending',duration_seconds:1}),
      track(4,{duration_seconds:300,released_at:'2026-01-15T00:00:00.000000Z'}),
      track(11,{title_raw:'【歌ってみた】夜に駆ける／カバー 𠮷'}),
      track(2,{duration_seconds:100}),
      track(9,{is_active:false,duration_seconds:1}),
      track(1,{released_at:'2026-03-01T00:00:00.000000Z'}),
      track(10,{platform:'twitch',platform_video_id:'2345678901',duration_seconds:1}),
      track(3,{duration_seconds:240,released_at:'2026-03-01T00:00:00.000000Z'}),
      track(6,{released_at:'2026-02-01T00:00:00.000000Z'}),
      track(8,{review_status:'rejected',duration_seconds:1}),
      track(5,{duration_seconds:60,released_at:'2026-05-01T00:00:00.000000Z'}),
    ];
    const video=n=>'music'+String(n).padStart(6,'0');
    const smallProvider=()=>new Map([[video(1),'PT3M'],[video(2),'PT3M20S'],[video(3),'PT4M'],[video(5),'PT0S'],[video(6),'P1D'],[video(7),'PT9M'],[video(8),'PT9M'],[video(9),'PT9M'],[video(11),'PT1H1M1S'],['2345678901','PT9M']]);
    // A larger catalog whose heap order, primary key order, video order and
    // release order all agree, so PostgreSQL's unordered LIMIT and the native
    // ordered LIMIT select the same rows whichever plan PostgreSQL chooses.
    const LARGE=9000;
    const eligible=x=>x%7!==3&&x%7!==5&&x%11!==4&&x%13!==6;
    const actual=x=>100+x%500;
    const initial=x=>x%3===0?null:x%3===1?actual(x):actual(x)+1;
    const largeVideo=x=>'V'+String(x).padStart(10,'0');
    const large=async()=>{
      await pg.query(`INSERT INTO performance(id,primary_channel_id,platform,platform_video_id,performance_type,title_raw,released_at,duration_seconds,is_active,review_status,created_at,updated_at)
        SELECT ('d1000000-0000-4000-8000-'||lpad(x::text,12,'0'))::uuid,$1,(CASE WHEN x%13=6 THEN 'twitch' ELSE 'youtube' END)::platform,'V'||lpad(x::text,10,'0'),'cover_video','catalog '||x,
          timestamptz '2026-01-01T00:00:00Z'+x*interval '1 minute',CASE x%3 WHEN 0 THEN NULL WHEN 1 THEN 100+x%500 ELSE 101+x%500 END,x%11<>4,
          (CASE WHEN x%7=3 THEN 'pending' WHEN x%7=5 THEN 'rejected' ELSE 'approved' END)::review_status,$2,$2 FROM generate_series(0,$3::int-1) x ORDER BY x`,[id(1),SEEDED,LARGE]);
      await db.prepare(`WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<?3-1)
        INSERT INTO public__performance(id,primary_channel_id,platform,platform_video_id,performance_type,title_raw,released_at,duration_seconds,is_active,review_status,created_at,updated_at)
        SELECT printf('d1000000-0000-4000-8000-%012d',x),?1,CASE WHEN x%13=6 THEN 'twitch' ELSE 'youtube' END,printf('V%010d',x),'cover_video','catalog '||x,
          strftime('%Y-%m-%dT%H:%M:%S','2026-01-01T00:00:00','+'||x||' minutes')||'.000000Z',CASE x%3 WHEN 0 THEN NULL WHEN 1 THEN 100+x%500 ELSE 101+x%500 END,x%11<>4,
          CASE WHEN x%7=3 THEN 'pending' WHEN x%7=5 THEN 'rejected' ELSE 'approved' END,?2,?2 FROM n ORDER BY x`).bind(id(1),SEEDED,LARGE).run();
      durations=new Map();
      for(let x=0;x<LARGE;x++)if(x%17!==0)durations.set(largeVideo(x),x%19===0?'PT0S':iso(actual(x)));
    };
    const largeEligible=Array.from({length:LARGE},(_,x)=>x).filter(eligible);
    const expectLarge=limit=>{
      const scanned=largeEligible.slice(0,limit);let updated=0,missing=0;
      for(const x of scanned){if(x%17===0||x%19===0)missing++;else if(initial(x)!==actual(x))updated++;}
      return {ok:true,scanned:scanned.length,updated,missing};
    };

    const post=async(route,body='',headers)=>{
      const response=await route.POST(new Request(ENDPOINT,{method:'POST',body,headers:headers??{'x-tsubaki-signature':sign(body)}}));
      return {status:response.status,headers:[...response.headers].sort(),body:await response.text()};
    };
    /** Source on PGlite, then the current route inside a native scope. */
    const same=async(body='',headers,{exactBatches=true}={})=>{
      dispatches=[];backend='pg';
      const expected=await source(()=>post(r.original,body,headers));
      const sourceDispatches=dispatches;
      dispatches=[];backend='d1';f.pgCalls=0;log=[];
      const actualResponse=await inside(()=>post(r.current,body,headers));
      assert.deepEqual(actualResponse,expected);
      assert.equal(f.pgCalls,0,'native scope must not touch PostgreSQL');
      assert.equal(dispatches.length,sourceDispatches.length,'YouTube requests per invocation');
      if(exactBatches)assert.deepEqual(dispatches,sourceDispatches,'videos.list batches and the prepaid ledger at dispatch');
      else assert.deepEqual(dispatches.flatMap(d=>d.ids).sort(),sourceDispatches.flatMap(d=>d.ids).sort(),'requested videos');
      const rows=await compareState();
      return {...actualResponse,json:actualResponse.headers.some(([k,v])=>k==='content-type'&&v.includes('json'))?JSON.parse(actualResponse.body):null,dispatches,log,rows};
    };
    const kinds=entries=>entries.map(e=>e.kind);

    await t.test('authentication, body and credential checks are unchanged and precede all database and provider work',async()=>{
      await reset();await put(small());durations=smallProvider();
      const body=JSON.stringify({limit:5});
      const cases=[
        ['',{}],
        [body,{'x-tsubaki-signature':'md5=abcdef'}],
        [body,{'x-tsubaki-signature':'sha256=zzzz'}],
        [body,{'x-tsubaki-signature':'sha256=abcd'}],
        [body,{'x-tsubaki-signature':sign(body,'another-secret')}],
        [body,{'x-tsubaki-signature':sign(body+' ')}],
        ['{not json',undefined],
        ['[',undefined],
      ];
      const statuses=[];
      for(const [payload,headers] of cases)statuses.push((await same(payload,headers)).status);
      assert.deepEqual(statuses,[400,400,400,403,403,403,400,400]);
      // An upper-case signature is accepted by both, exactly as before.
      const all=JSON.stringify({limit:500});
      assert.equal((await same(all,{'x-tsubaki-signature':sign(all).toUpperCase()},{exactBatches:false})).status,200);
      await reset();await put(small());durations=smallProvider();
      delete process.env.INTERNAL_API_SECRET;
      assert.equal((await same(body)).status,401);
      process.env.NODE_ENV='production';
      const misconfigured=await same(body);assert.equal(misconfigured.status,500);assert.equal(misconfigured.body,'Server misconfigured');
      delete process.env.NODE_ENV;process.env.INTERNAL_API_SECRET=SECRET;
      for(const keys of [undefined,'',' , ']){
        if(keys===undefined)delete process.env.YOUTUBE_API_KEYS;else process.env.YOUTUBE_API_KEYS=keys;
        const missing=await same(body);
        assert.equal(missing.status,500);assert.deepEqual(missing.json,{ok:false,error:'YouTube API not configured.'});
      }
      assert.equal(calls,0);assert.equal(http,0);assert.equal(f.pgCalls,0);
    });

    await t.test('every catalog branch: only approved active YouTube rows are scanned and corrections match the source exactly',async()=>{
      await reset();await put(small());durations=smallProvider();
      const result=await same('',undefined,{exactBatches:false});
      assert.equal(result.status,200);assert.deepEqual(result.json,{ok:true,scanned:7,updated:3,missing:3});
      assert.deepEqual(kinds(result.log),['read','admission','write']);
      assert.equal(result.log[2].sql.length,1,'all corrections travel in one statement of one batch');
      assert.equal(result.dispatches.length,1);assert.equal(result.dispatches[0].ordinary,1,'the unit is committed before the request');
      const byId=Object.fromEntries(result.rows.map(x=>[x.id,x]));
      assert.deepEqual([1,2,11].map(n=>[byId[id(100+n)].duration_seconds,byId[id(100+n)].updated_at]),[[180,STAMP],[200,STAMP],[3661,STAMP]]);
      for(const n of [3,4,5,6,7,8,9,10])assert.equal(byId[id(100+n)].updated_at,SEEDED,'row '+n+' is untouched');
      assert.deepEqual([3,4,5,6,7,10].map(n=>byId[id(100+n)].duration_seconds),[240,300,60,null,1,1]);
      // A second run finds nothing to correct: no write at all, as in the source.
      const again=await same('',undefined,{exactBatches:false});
      assert.deepEqual(again.json,{ok:true,scanned:7,updated:0,missing:3});assert.deepEqual(kinds(again.log),['read','admission']);
      // Native selection is deterministic: release time with NULLs first, and
      // rows sharing a release time in storage order (11 was inserted before 2).
      log=[];dispatches=[];
      const limited=await inside(()=>post(r.current,JSON.stringify({limit:3})));
      assert.deepEqual(JSON.parse(limited.body),{ok:true,scanned:3,updated:0,missing:1});
      assert.deepEqual(dispatches[0].ids,[video(11),video(2),video(4)]);
      log=[];dispatches=[];
      await inside(()=>post(r.current,JSON.stringify({limit:6})));
      assert.deepEqual(dispatches[0].ids,[11,2,4,6,1,3].map(video));
    });

    await t.test('a cursor visits each eligible performance exactly once on both backends', async () => {
      await reset();
      await put(small());
      durations = smallProvider();
      for (const target of ['pg', 'd1']) {
        backend = target;
        const run = target === 'pg' ? source : inside;
        let cursor = null;
        const visited = [];
        do {
          dispatches = [];
          const response = await run(() => post(r.current, JSON.stringify({ limit: 2, cursor })));
          assert.equal(response.status, 200);
          const page = JSON.parse(response.body);
          visited.push(...dispatches.flatMap(row => row.ids));
          if (page.nextCursor !== null) assert.ok(page.nextCursor > (cursor ?? ''));
          cursor = page.nextCursor;
        } while (cursor !== null);
        assert.deepEqual(visited, [1, 2, 3, 4, 5, 6, 11].map(video));
        const invalid = await run(() => post(r.current, JSON.stringify({ cursor: 'invalid' })));
        assert.equal(invalid.status, 400);
      }
    });

    await t.test('an empty catalog performs one read and no provider request',async()=>{
      await reset();durations=smallProvider();
      const empty=await same();
      assert.deepEqual(empty.json,{ok:true,scanned:0,updated:0,missing:0});assert.deepEqual(kinds(empty.log),['read']);assert.equal(http,0);
      await put(small().filter(x=>x.review_status!=='approved'||!x.is_active||x.platform!=='youtube'));
      assert.deepEqual((await same()).json,{ok:true,scanned:0,updated:0,missing:0});assert.equal(http,0);
    });

    await t.test('the batch bound, its default and cap, and 50-video provider batches match at every boundary',async()=>{
      await reset();await large();
      assert.ok(largeEligible.length>5000,'fixture must exceed the cap: '+largeEligible.length);
      for(const [limit,expected,requests] of [[1,1,1],[1.9,1,1],[50,50,1],[51,51,2],[120,120,3]]){
        await reset();await large();
        const result=await same(JSON.stringify({limit}));
        assert.deepEqual(result.json,expectLarge(expected),'limit '+limit);assert.equal(result.dispatches.length,requests,'limit '+limit);
        assert.deepEqual(result.dispatches.map(d=>d.ordinary),Array.from({length:requests},(_,i)=>i+1),'each request is prepaid');
        assert.deepEqual(result.dispatches.flatMap(d=>d.ids),largeEligible.slice(0,expected).map(largeVideo));
      }
      for(const body of ['',JSON.stringify({}),JSON.stringify({limit:0}),JSON.stringify({limit:-5}),JSON.stringify({limit:'7'}),JSON.stringify({limit:null}),'{"limit":1e999}']){
        await reset();await large();
        const result=await same(body);
        assert.deepEqual(result.json,expectLarge(1000),'default for '+body);assert.equal(result.dispatches.length,20);
      }
    });

    await t.test('the 5000-row cap: one read, 100 admitted requests and one atomic multi-statement write, with measured cost',async()=>{
      await reset();await large();
      calls=reads=writes=bytes=0;
      const result=await same(JSON.stringify({limit:1_000_000}));
      const expected=expectLarge(5000);
      assert.deepEqual(result.json,expected);assert.equal(result.dispatches.length,100);
      assert.deepEqual(kinds(result.log),['read',...Array(100).fill('admission'),'write']);
      const read=result.log[0],write=result.log.at(-1);
      assert.equal(write.sql.length,Math.ceil(expected.updated/500),'500 corrections per statement');
      assert.equal(write.meta.reduce((n,m)=>n+m.changes,0),expected.updated);
      const cost={case:'limit-5000-of-'+LARGE+'-rows',eligible:largeEligible.length,d1Calls:calls,read:{rows_read:read.meta[0].rows_read,rows_written:read.meta[0].rows_written,resultBytes:read.bytes},
        write:{statements:write.sql.length,rows_read:write.meta.reduce((n,m)=>n+m.rows_read,0),rows_written:write.meta.reduce((n,m)=>n+m.rows_written,0),resultBytes:write.bytes,commandBytes:write.params.reduce((n,p)=>n+Buffer.byteLength(JSON.stringify(p)),0)},
        admissions:100,totalRowsRead:reads,totalRowsWritten:writes,syntheticProviderCalls:result.dispatches.length};
      t.diagnostic(JSON.stringify(cost));
      assert.equal(read.meta[0].rows_written,0);
      // One row for each approved, active entry of the partial index up to the
      // 5000th eligible one (the index also holds the few approved Twitch rows).
      const indexed=Array.from({length:largeEligible[4999]+1},(_,x)=>x).filter(x=>x%7!==3&&x%7!==5&&x%11!==4).length;
      assert.ok(read.meta[0].rows_read<=indexed+50,'the read stops at the limit: '+read.meta[0].rows_read+' > '+(indexed+50));
      assert.ok(read.meta[0].rows_read<LARGE,'neither the table nor the rows beyond the limit are scanned');
      assert.ok(cost.write.rows_written<=2*expected.updated,'one row written per correction: '+cost.write.rows_written);
      assert.ok(cost.write.rows_read<=4*expected.updated,'corrections are primary-key lookups: '+cost.write.rows_read);
    });

    await t.test('a small limit reads a bounded, index-served slice of a large catalog',async()=>{
      await reset();await large();
      const result=await same(JSON.stringify({limit:100}));
      const read=result.log[0],write=result.log.at(-1);
      t.diagnostic(JSON.stringify({case:'limit-100-of-'+LARGE+'-rows',read:{rows_read:read.meta[0].rows_read,resultBytes:read.bytes},write:{rows_read:write.meta[0].rows_read,rows_written:write.meta[0].rows_written,resultBytes:write.bytes}}));
      assert.ok(read.meta[0].rows_read<=150,'a full scan would read '+LARGE+' rows: '+read.meta[0].rows_read);
      assert.ok(write.meta[0].rows_read<=400&&write.meta[0].rows_written<=200);
      const plan=async entry=>(await db.prepare('EXPLAIN QUERY PLAN '+entry.sql[0]).bind(...entry.params[0]).all()).results.map(x=>x.detail);
      const readPlan=await plan(read),writePlan=await plan(write);
      t.diagnostic(JSON.stringify({readPlan,writePlan}));
      assert.ok(readPlan.some(d=>/public__performance USING INDEX public__performance_released_idx/.test(d)),readPlan.join(' | '));
      assert.ok(!readPlan.some(d=>/TEMP B-TREE/.test(d)),'the index order needs no sort: '+readPlan.join(' | '));
      assert.ok(writePlan.some(d=>/SEARCH public__performance USING (COVERING )?INDEX sqlite_autoindex_public__performance_1 \(id=\?\)/.test(d)),writePlan.join(' | '));
      for(const detail of [...readPlan,...writePlan])assert.doesNotMatch(detail,/SCAN public__performance(?! USING INDEX)/);
      // Thousands of rows sharing one release time (here: none at all) must not
      // be read and sorted to satisfy a small limit.
      await reset();await large();
      await db.prepare("UPDATE public__performance SET released_at=NULL WHERE platform_video_id<'V0000003000'").run();
      const group=Array.from({length:3000},(_,x)=>x).filter(x=>x%7!==3&&x%7!==5&&x%11!==4).length;
      log=[];dispatches=[];
      const tied=await inside(()=>post(r.current,JSON.stringify({limit:100})));
      assert.deepEqual(JSON.parse(tied.body),expectLarge(100));
      assert.deepEqual(dispatches.flatMap(d=>d.ids),largeEligible.slice(0,100).map(largeVideo),'ties follow storage order');
      t.diagnostic(JSON.stringify({case:'limit-100-inside-a-'+group+'-row-tie-group',read:{rows_read:log[0].meta[0].rows_read,resultBytes:log[0].bytes}}));
      assert.ok(log[0].meta[0].rows_read<=150,'the limit bounds the read inside a tie group: '+log[0].meta[0].rows_read);
    });

    await t.test('a failed or denied lookup returns 503, writes nothing and keeps the units already spent',async()=>{
      await reset();await large();failOn=2;
      const failed=await same(JSON.stringify({limit:120}));
      assert.equal(failed.status,503);assert.deepEqual(failed.json,{ok:false,error:'YouTube lookup unavailable or quota limited.'});
      assert.equal(failed.dispatches.length,2,'no retry and no third request');assert.deepEqual(kinds(failed.log),['read','admission','admission']);
      assert.ok(failed.rows.every(x=>x.updated_at===SEEDED));
      assert.equal((await ledger('d1')).youtube_admission_day[0].ordinary,2);
      // The shared allowance is exhausted: the admission denies before any request.
      await reset();await large();
      for(const run of [sql=>pg.query(sql),sql=>db.prepare(sql.replace('youtube_admission_day','public__youtube_admission_day')).run()])await run(`INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('${DAY}',50680)`);
      const denied=await same(JSON.stringify({limit:120}));
      assert.equal(denied.status,503);assert.equal(denied.dispatches.length,0);assert.deepEqual(kinds(denied.log),['read','admission']);
      await reset();await large();
      for(const run of [sql=>pg.query(sql),sql=>db.prepare(sql.replace('youtube_status_control','public__youtube_status_control').replace('true','1')).run()])await run('UPDATE youtube_status_control SET dispatch_paused=true');
      const paused=await same(JSON.stringify({limit:120}));
      assert.equal(paused.status,503);assert.equal(paused.dispatches.length,0);
    });

    await t.test('legacy accounting records each successful request once through the selected ledger',async()=>{
      await reset({legacy:true});await large();
      dispatches=[];backend='pg';
      const expected=await source(()=>post(r.original,JSON.stringify({limit:120})));
      dispatches=[];backend='d1';f.pgCalls=0;
      const native=await inside(()=>post(r.current,JSON.stringify({limit:120})));
      assert.deepEqual(native,expected);assert.equal(f.pgCalls,0);assert.equal(dispatches.length,3);
      const want=[{usage_date:DAY,api_key_suffix:SUFFIX,units_used:3,calls_count:3}];
      for(const where of ['pg','d1']){
        const until=Date.now()+2000;let seen;
        do{seen=(await ledger(where)).youtube_quota_usage;if(seen[0]?.units_used===3)break;await new Promise(done=>setTimeout(done,10));}while(Date.now()<until);
        assert.deepEqual(seen,want,where);
      }
      assert.deepEqual(await catalogRows('d1'),await catalogRows('pg'));
    });

    await t.test('a failing correction rolls the whole request back; nothing is partially applied',async()=>{
      await reset();await large();
      const before=await catalogRows('d1');
      const expected=expectLarge(5000);assert.ok(expected.updated>1500,'several 500-row statements: '+expected.updated);
      const late=largeEligible.slice(0,5000).filter(x=>x%17!==0&&x%19!==0&&initial(x)!==actual(x)).at(-1);
      await db.prepare(`CREATE TRIGGER reject_duration BEFORE UPDATE OF duration_seconds ON public__performance WHEN NEW.platform_video_id='${largeVideo(late)}' BEGIN SELECT RAISE(ABORT,'fixture duration write failed');END`).run();
      try{
        log=[];dispatches=[];
        await assert.rejects(inside(()=>post(r.current,JSON.stringify({limit:5000}))),/fixture duration write failed/);
        assert.deepEqual(kinds(log).filter(k=>k!=='admission'),['read','write'],'one attempt, no retry');
        assert.ok(log.at(-1).sql.length>=4);
        assert.deepEqual(await catalogRows('d1'),before,'earlier statements of the batch were rolled back');
        assert.equal(dispatches.length,100);assert.equal((await ledger('d1')).youtube_admission_day[0].ordinary,100,'spent units are not refunded');
        assert.equal(f.pgCalls,0);
      }finally{await db.prepare('DROP TRIGGER reject_duration').run();}
    });

    await t.test('unknown or invalid native outcomes throw once: no retry, no fallback and no provider request after a bad read',async()=>{
      const body=JSON.stringify({limit:120}),expected=expectLarge(120);
      const changed=async()=>(await catalogRows('d1')).filter(x=>x.updated_at!==SEEDED).length;
      // Reads: nothing is dispatched to YouTube and nothing is written.
      for(const [name,mutate] of [
        ['lost',()=>{throw Error('Lost read acknowledgement');}],
        ['metrics',(_e,rs)=>{delete rs[0].meta.rows_read;}],
        ['unsuccessful',(_e,rs)=>{rs[0].success=false;}],
        ['wrote',(_e,rs)=>{rs[0].meta.rows_written=1;}],
        ['too-many-rows',(_e,rs)=>{rs[0].results=[...rs[0].results,rs[0].results[0]];}],
        ['malformed-row',(_e,rs)=>{rs[0].results[0]={...rs[0].results[0],id:'not-a-uuid'};}],
        ['wrong-type',(_e,rs)=>{rs[0].results[0]={...rs[0].results[0],durationSeconds:'180'};}],
        ['extra-receipt',(_e,rs)=>[...rs,rs[0]]],
      ]){
        await reset();await large();
        after=(entry,rs)=>entry.kind==='read'?mutate(entry,rs):undefined;
        await assert.rejects(inside(()=>post(r.current,body)),name);
        assert.deepEqual(kinds(log),['read'],name+' must not retry or continue');assert.equal(http,0,name);assert.equal(f.pgCalls,0,name);assert.equal(await changed(),0,name);
      }
      // Writes: the batch may have committed; it is reported once and never replayed.
      for(const [name,mutate,committed] of [
        ['lost',()=>{throw Error('Lost write acknowledgement');},true],
        ['metrics',(_e,rs)=>{delete rs[0].meta.rows_written;},true],
        ['unsuccessful',(_e,rs)=>{rs[0].success=false;},true],
        ['changes',(_e,rs)=>{rs[0].meta.changes=501;},true],
        ['no-changes',(_e,rs)=>{delete rs[0].meta.changes;},true],
        ['returned-rows',(_e,rs)=>{rs[0].results=[{id:id(1)}];},true],
        ['missing-receipt',()=>[],true],
      ]){
        await reset();await large();
        after=(entry,rs)=>entry.kind==='write'?mutate(entry,rs):undefined;
        await assert.rejects(inside(()=>post(r.current,body)),name);
        assert.deepEqual(kinds(log),['read','admission','admission','admission','write'],name+' must not retry');
        assert.equal(http,3,name);assert.equal(f.pgCalls,0,name);
        assert.equal(await changed(),committed?expected.updated:0,name+' keeps whatever committed');
      }
      await reset();await large();
      await assert.rejects(inside(()=>r.withQueryAbort(AbortSignal.abort(),()=>post(r.current,body))));
      assert.equal(calls,0);assert.equal(http,0);assert.equal(f.pgCalls,0);
    });

    await t.test('concurrent requests: each applies one atomic batch, and the last shared unit admits exactly one',async()=>{
      await reset();await large();
      const body=JSON.stringify({limit:50}),expected=expectLarge(50);
      const both=await Promise.all([inside(()=>post(r.current,body)),inside(()=>post(r.current,body))]);
      assert.deepEqual(both.map(x=>JSON.parse(x.body)),[expected,expected],'both read before either wrote, as the source would');
      assert.deepEqual(kinds(log).filter(k=>k==='write').length,2);assert.equal(http,2);
      const rows=await catalogRows('d1');
      assert.equal(rows.filter(x=>x.updated_at!==SEEDED).length,expected.updated);
      assert.deepEqual((await inside(()=>post(r.current,body))).body,JSON.stringify({ok:true,scanned:50,updated:0,missing:expected.missing}));
      await reset();await large();
      await db.prepare('INSERT INTO public__youtube_admission_day(usage_date,ordinary)VALUES(?,50679)').bind(DAY).run();
      const raced=await Promise.all([inside(()=>post(r.current,body)),inside(()=>post(r.current,body))]);
      assert.deepEqual(raced.map(x=>x.status).sort(),[200,503]);assert.equal(http,1);
      assert.equal((await ledger('d1')).youtube_admission_day[0].ordinary,50680);
      assert.equal((await catalogRows('d1')).filter(x=>x.updated_at!==SEEDED).length,expected.updated);
      assert.equal(kinds(log).filter(k=>k==='write').length,1);assert.equal(f.pgCalls,0);
    });

    await t.test('without a native scope the original PostgreSQL read and row updates still run',async()=>{
      await reset();await put(small());durations=smallProvider();backend='pg';
      const result=await source(()=>post(r.current,''));
      assert.deepEqual(JSON.parse(result.body),{ok:true,scanned:7,updated:3,missing:3});
      assert.ok(f.pgCalls>=1);assert.equal(calls,0);assert.equal(http,1);
      const rows=Object.fromEntries((await catalogRows('pg')).map(x=>[x.id,x]));
      assert.deepEqual([1,2,11].map(n=>rows[id(100+n)].duration_seconds),[180,200,3661]);
      assert.ok((await catalogRows('d1')).every(x=>x.updated_at===SEEDED));
    });
  }finally{
    await mf?.dispose();await pg?.close();
    globalThis.fetch=savedFetch;delete globalThis.__durations;
    for(const k of ENV){if(savedEnv[k]===undefined)delete process.env[k];else process.env[k]=savedEnv[k];}
    rmSync(dir,{recursive:true,force:true});
  }
});
