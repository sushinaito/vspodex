// Failure modes documented before the native branch existed (expected outcomes):
// - Eligible roster stream or visible clip: exactly one unit is committed to the
//   private 300/day budget and the shared ledger BEFORE the provider request.
// - Ineligible/hidden/unknown video, paused dispatch, exhausted private budget,
//   legacy 75% gate, exhausted shared allowance: no provider request, and only
//   the source's own state changes (none, except the budget day rollover).
// - Provider failure (HTTP error, network error, disabled comments): the unit
//   stays charged, no second admission, no second provider request.
// - Unknown database outcome (lost/invalid/late acknowledgement, abort): no
//   provider request and no automatic retry; a committed debit stays spent.
// - Native scope never touches PostgreSQL; without it the PostgreSQL path runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {oracle} from './fixtures/web-known-youtube-oracle.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const fixture=root+'scripts/d1-migration/fixtures/web-youtube-comments-route-source.ts';
assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'),'40274faaeb3804a2144ac5b96034ce7cb25de5de6bacac41e6ed00c090991d23','frozen source changed');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const CLOCK="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const START=Date.parse('2026-09-29T15:00:00.000Z'); // 08:00 Pacific
const id=n=>'c0000000-0000-4000-8000-'+String(n).padStart(12,'0');
const pacificDay=ms=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles'}).format(new Date(ms));
const VIDEOS={roster:'rosterVid01',clip:'clipOnly001',hidden:'hiddenVid01',inactive:'inactiveV01',pending:'pendingVd01',clipHidden:'clipHide001',clipRejected:'clipRej0001',twitch:'twitchVid01',unknown:'unknownV001'};
for(const v of Object.values(VIDEOS))assert.match(v,/^[A-Za-z0-9_-]{11}$/);
const KEY='fixture-comments-key123',SUFFIX=KEY.slice(-6);
const ENV=['YOUTUBE_API_KEYS','YOUTUBE_API_KEY','YOUTUBE_COMMENTS_ENABLED','YOUTUBE_DAILY_QUOTA_LIMIT'];

test('actual YouTube comments route prepays through native admission and preserves the bounded pilot',{timeout:180000},async t=>{
  const dir=mkdtempSync(tmpdir()+'/d1-web-youtube-comments-');
  const savedEnv=Object.fromEntries(ENV.map(k=>[k,process.env[k]])),savedFetch=globalThis.fetch;
  let pg,mf;
  const f=globalThis.__comments={now:START,pg:null,pgCalls:0,fetch:null,rates:[],blocked:new Set()};
  try{
    for(const k of ENV)delete process.env[k];
    process.env.YOUTUBE_API_KEYS=KEY;
    globalThis.fetch=async()=>{throw Error('Real provider access is forbidden in this test');};
    const built=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:`
        export * as current from './apps/web/app/api/youtube/comments/[videoId]/route.ts';
        export * as original from 'source:route';
        export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';
        export {POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';
        export {withQueryAbort} from '@tsukimi/db';`},
      bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'apps/web/node_modules'],tsconfig:root+'apps/web/tsconfig.json',
      banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const RealDate=globalThis.Date;const Date=class extends RealDate{constructor(...a){super(...(a.length?a:[globalThis.__comments.now]));}static now(){return globalThis.__comments.now;}static [Symbol.hasInstance](x){return x instanceof RealDate;}};const fetch=(...a)=>globalThis.__comments.fetch(...a);`},
      plugins:[{name:'offline',setup(b){
        b.onResolve({filter:/^source:/},a=>({path:a.path,namespace:'source'}));
        b.onLoad({filter:/.*/,namespace:'source'},()=>({contents:readFileSync(fixture,'utf8'),resolveDir:root+'apps/web/app/api/youtube/comments/[videoId]',loader:'ts'}));
        b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'db',namespace:'offline'}));
        b.onResolve({filter:/^postgres$/},()=>({path:'pg',namespace:'offline'}));
        b.onResolve({filter:/^@\/lib\/security\/rate-limit$/},()=>({path:'rate',namespace:'offline'}));
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:{
          db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){assertPostgresStorageAllowed();globalThis.__comments.pgCalls++;if(!globalThis.__comments.pg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__comments.pg}`,
          pg:'export default function(){throw Error("Hosted PostgreSQL forbidden")}',
          rate:`export function consume(key,limit,windowMs){globalThis.__comments.rates.push([key,limit,windowMs]);return {allowed:!globalThis.__comments.blocked.has(key)}}export function clientIp(request){return request.headers.get('x-test-ip')??'unknown'}`,
        }[a.path]}));
      }}],
    });
    writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);
    const r=await import(pathToFileURL(dir+'/runtime.mjs'));
    // A second evaluation is an independent process: its own completed-page
    // cache and in-flight set, sharing only the database and the provider.
    const r2=await import(pathToFileURL(dir+'/runtime.mjs').href+'?isolate=2');
    assert.notEqual(r.current,r2.current);

    pg=await oracle();
    const {PgDialect}=req('drizzle-orm/pg-core'),dialect=new PgDialect();
    const executor=tx=>({execute:async query=>{const q=dialect.sqlToQuery(query);return (await tx.query(q.sql,q.params)).rows;}});
    const sourceDb={transaction:fn=>pg.transaction(tx=>fn(executor(tx)))};

    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-comments',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'web-youtube-comments'}}]}),telemetry:{enabled:false}});
    const db=await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE test_clock(t INTEGER)').run();
    await db.prepare('INSERT INTO test_clock VALUES(?)').bind(START).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)
      await db.prepare(s.sql.replaceAll('DEFAULT ('+CLOCK+')','DEFAULT ('+START+')').replaceAll(CLOCK,'(SELECT t FROM test_clock)')).run();

    let calls=0,reads=0,writes=0,bytes=0,statements=0,mode=null,http=0,dispatches=[],backend='d1',provider=null;
    const raw=new WeakMap();
    const wrap=s=>{const out={bind:(...v)=>wrap(s.bind(...v))};raw.set(out,s);return out;};
    const binding={
      prepare:sql=>wrap(db.prepare(sql.replaceAll(CLOCK,mode==='late'&&sql.includes('SET final_ms=')?String(f.now+5000):'(SELECT t FROM test_clock)'))),
      batch:async ss=>{
        calls++;statements+=ss.length;
        const rs=await db.batch(ss.map(s=>raw.get(s)));
        for(const v of rs){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}
        bytes+=Buffer.byteLength(JSON.stringify(rs));
        if(mode==='lost')throw Error('Lost acknowledgement');
        if(mode==='metrics')delete rs[0].meta.rows_read;
        if(mode==='unsuccessful')rs[2].success=false;
        if(mode==='missing')rs[1].results=[];
        if(mode==='short')rs.pop();
        if(mode==='garbage')rs[1].results=[{wire:JSON.stringify({state:'bogus'})}];
        if(mode==='forged'){const w=JSON.parse(rs[1].results[0].wire);w.permit.expiresAtMs=w.permit.serverNowMs+60000;rs[1].results=[{wire:JSON.stringify(w)}];}
        if(mode==='oversized')rs[0].junk='x'.repeat(70000);
        return rs;
      },
    };
    const scope=(runtime,fn)=>runtime.withNativeWebStorage({binding,namespace:'web-youtube-comments',textProfile:runtime.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},fn);
    const inside=fn=>scope(r,fn);
    const source=async fn=>{f.pg=sourceDb;try{return await fn();}finally{f.pg=null;}};

    const names=['stream','channel','clip_video','clip_channel','youtube_admission_day','youtube_quota_usage','youtube_comments_budget','youtube_status_control'];
    const toD1=sql=>sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0');
    const both=async(sql,params=[])=>{await pg.query(sql,params);await db.prepare(toD1(sql)).bind(...params.map(v=>typeof v==='boolean'?Number(v):v)).run();};
    const setClock=async ms=>{f.now=ms;await pg.query('UPDATE test_clock SET t=$1',[new Date(ms).toISOString()]);await db.prepare('UPDATE test_clock SET t=?').bind(ms).run();};
    const tick=ms=>setClock(f.now+ms);
    const ledgerTables={youtube_admission_day:['usage_date','ordinary','comments','status','search','last_key_suffix'],youtube_quota_usage:['usage_date','api_key_suffix','units_used','calls_count'],youtube_comments_budget:['id','usage_date','units_reserved']};
    const ledger=async where=>{
      const out={};
      for(const [table,cols] of Object.entries(ledgerTables)){
        const order=' ORDER BY '+cols.slice(0,2).join(',');
        if(where==='pg'){
          const meta=catalog.tables.find(x=>x.schema==='public'&&x.name===table);
          const projection=cols.map(n=>{const type=meta.columns.find(c=>c.name===n).type;return type==='boolean'?n+'::int AS '+n:type==='date'?n+'::text AS '+n:n;}).join(',');
          out[table]=(await pg.query('SELECT '+projection+' FROM '+table+order)).rows;
        }else out[table]=(await db.prepare('SELECT '+cols.join(',')+' FROM public__'+table+order).all()).results;
      }
      return out;
    };
    const compareLedger=async()=>{
      const native=await ledger('d1');assert.deepEqual(native,await ledger('pg'));
      for(const name of ['app_youtube_feature','app_youtube_admission'])assert.equal((await db.prepare('SELECT count(*) AS n FROM '+name).first()).n,0,name+' must not retain a command');
      return native;
    };

    // Deterministic provider content, with Japanese text, an astral emoji, a
    // long body that the parser truncates, and both accepted and rejected avatars.
    const long='長いコメント🎤'.repeat(200);
    const content=url=>{
      const p=url.searchParams;
      if(url.pathname.endsWith('/comments')){
        const parent=p.get('parentId');
        return {items:[0,1].map(n=>({id:parent+'.reply'+n,snippet:{parentId:parent,authorDisplayName:'返信者'+n,authorProfileImageUrl:'https://evil.invalid/avatar.png',textDisplay:'返信です 🎉 '+n,publishedAt:'2026-09-21T00:00:0'+n+'Z',likeCount:n}}))};
      }
      const video=p.get('videoId'),token=p.get('pageToken');
      return {...(token==='TOKEN3'?{}:{nextPageToken:token?'TOKEN3':'TOKEN2'}),items:[0,1,2].map(n=>({snippet:{videoId:video,totalReplyCount:n===0?2:0,topLevelComment:{id:'thread-'+(token??'first')+'-'+n,snippet:{
        authorDisplayName:n===1?'とても長い名前'.repeat(30):'視聴者'+n,authorProfileImageUrl:'https://yt3.ggpht.com/avatar'+n,
        textDisplay:n===2?long:p.get('order')+' のコメント 😀 '+n,publishedAt:'2026-09-20T00:00:0'+n+'Z',
        ...(n===1?{updatedAt:'2026-09-20T01:00:00Z'}:{}),likeCount:n*7}}}}))};
    };
    f.fetch=async(input,init)=>{
      const url=new URL(input);
      assert.equal(url.origin,'https://www.googleapis.com');
      assert.equal(init?.cache,'no-store');
      http++;
      dispatches.push({path:url.pathname,search:[...url.searchParams].sort(),ledger:await ledger(backend)});
      return provider?await provider(url):Response.json(content(url));
    };

    const reset=async({legacy=false}={})=>{
      await pg.exec('TRUNCATE '+names.join(','));
      for(const name of names)await db.prepare('DELETE FROM public__'+name).run();
      // Expire both routes' completed-page caches (15 minutes) between cases.
      await tick(900_001);
      if(legacy)await both("INSERT INTO youtube_status_control(id,mode,generation)VALUES(true,'legacy',3)");
      else await both("INSERT INTO youtube_status_control(id,mode,generation,strict_since)VALUES(true,'fallback',9,'2026-09-01')");
      for(const [n,active,review] of [[1,true,'approved'],[2,false,'approved'],[3,true,'pending']])
        await both("INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,$2,'メンバー','youtube',$3,$4)",[id(n),'member'+n,active,review]);
      for(const [n,channel,platform,video,hidden] of [[11,1,'youtube',VIDEOS.roster,false],[12,1,'youtube',VIDEOS.hidden,true],[13,2,'youtube',VIDEOS.inactive,false],[14,3,'youtube',VIDEOS.pending,false],[15,1,'twitch',VIDEOS.twitch,false]])
        await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,is_hidden)VALUES($1,$2,$3,$4,'配信','ended',$5)",[id(n),id(channel),platform,video,hidden]);
      for(const [n,review] of [[21,'approved'],[22,'rejected']])
        await both("INSERT INTO clip_channel(id,platform_channel_id,review_status)VALUES($1,$2,$3)",[id(n),'UCclip'+n,review]);
      for(const [n,channel,video,status] of [[31,21,VIDEOS.clip,'visible'],[32,21,VIDEOS.clipHidden,'hidden'],[33,22,VIDEOS.clipRejected,'visible']])
        await both("INSERT INTO clip_video(id,clip_channel_id,platform_video_id,title,status)VALUES($1,$2,$3,'切り抜き',$4)",[id(n),id(channel),video,status]);
      calls=reads=writes=bytes=statements=http=0;mode=null;provider=null;dispatches=[];
      f.pgCalls=0;f.rates=[];f.blocked=new Set();
      delete process.env.YOUTUBE_DAILY_QUOTA_LIMIT;delete process.env.YOUTUBE_COMMENTS_ENABLED;process.env.YOUTUBE_API_KEYS=KEY;
    };
    const invoke=async(route,video,search='',ip='203.0.113.7')=>{
      const response=await route.GET(new Request('https://test.invalid/api/youtube/comments/'+video+search,{headers:{'x-test-ip':ip}}),{params:Promise.resolve({videoId:video})});
      return {status:response.status,headers:[...response.headers].sort(),body:await response.json()};
    };
    // DELIBERATE (c24db75f, 2026-11-22): the route's success Cache-Control gained s-maxage=300 so the Workers
    // response cache can hold it; the frozen source predates that. Only that one header value is mapped.
    const CACHE_FROZEN='public, max-age=0, must-revalidate',CACHE_NOW='public, max-age=0, s-maxage=300, must-revalidate';
    const withCurrentCache=res=>({...res,headers:res.headers.map(([k,v])=>k==='cache-control'&&v===CACHE_FROZEN?[k,CACHE_NOW]:[k,v])});
    /** Source on PGlite, then the current route inside a native scope. */
    const same=async(video,search='')=>{
      f.rates=[];dispatches=[];backend='pg';
      const expected=withCurrentCache(await source(()=>invoke(r.original,video,search)));
      const sourceRates=f.rates,sourceDispatches=dispatches;
      f.rates=[];dispatches=[];backend='d1';f.pgCalls=0;
      const before={calls,http};
      const actual=await inside(()=>invoke(r.current,video,search));
      assert.deepEqual(actual,expected);
      assert.deepEqual(f.rates,sourceRates,'rate-limit admission sequence');
      assert.deepEqual(dispatches,sourceDispatches,'provider requests and the ledger visible when they were sent');
      assert.equal(f.pgCalls,0,'native scope must not touch PostgreSQL');
      await compareLedger();
      return {...actual,nativeCalls:calls-before.calls,dispatches};
    };
    const day=()=>pacificDay(f.now);

    await t.test('an eligible roster stream is prepaid once before the provider request and then served warm',async()=>{
      await reset();
      const first=await same(VIDEOS.roster);
      assert.equal(first.status,200);assert.equal(first.body.state,'ok');assert.equal(first.nativeCalls,1);
      assert.equal(first.body.comments.length,3);assert.equal(first.body.comments[2].truncated,true);assert.equal(first.body.comments[0].avatar,'https://yt3.ggpht.com/avatar0');
      assert.ok(first.body.nextCursor&&first.body.comments[0].repliesCursor);
      assert.deepEqual(first.headers,[['cache-control',CACHE_NOW],['content-type','application/json'],['vercel-cdn-cache-control','public, s-maxage=300']]);
      assert.equal(first.dispatches.length,1);
      assert.deepEqual(first.dispatches[0].ledger,{youtube_admission_day:[{usage_date:day(),ordinary:1,comments:1,status:0,search:0,last_key_suffix:SUFFIX}],youtube_quota_usage:[],youtube_comments_budget:[{id:1,usage_date:day(),units_reserved:1}]});
      assert.deepEqual(first.dispatches[0].search.find(([k])=>k==='key'),['key',KEY]);
      // Completed pages are served from the process cache: no rate-limit bucket
      // beyond the per-address one, no database call and no provider request.
      const warm=await same(VIDEOS.roster);
      assert.deepEqual(warm.body,first.body);assert.equal(warm.nativeCalls,0);assert.equal(warm.dispatches.length,0);assert.equal(http,2);
      assert.deepEqual(f.rates,[['youtube-comments:ip:203.0.113.7',12,60000]]);
    });

    await t.test('signed page and reply cursors each reserve one unit; a different order is a separate page',async()=>{
      await reset();
      const first=await same(VIDEOS.roster,'?order=time');
      const second=await same(VIDEOS.roster,'?order=time&cursor='+encodeURIComponent(first.body.nextCursor));
      assert.equal(second.status,200);assert.ok(second.body.nextCursor);assert.equal(second.dispatches[0].search.find(([k])=>k==='pageToken')[1],'TOKEN2');
      const third=await same(VIDEOS.roster,'?order=time&cursor='+encodeURIComponent(second.body.nextCursor));
      assert.equal(third.body.nextCursor,undefined,'three-page ceiling');
      const replies=await same(VIDEOS.roster,'?order=time&cursor='+encodeURIComponent(first.body.comments[0].repliesCursor));
      assert.equal(replies.status,200);assert.equal(replies.dispatches[0].path,'/youtube/v3/comments');assert.equal(replies.body.comments[0].avatar,null);assert.equal(replies.body.comments[0].text,'返信です 🎉 0');
      assert.equal((await ledger('d1')).youtube_comments_budget[0].units_reserved,4);
      for(const bad of ['?cursor=forged.signature','?parent=thread','?order=top','?order=time&cursor='+encodeURIComponent(first.body.nextCursor.replace(/.$/,c=>c==='A'?'B':'A'))]){
        const denied=await same(VIDEOS.roster,bad);assert.equal(denied.status,400);assert.equal(denied.nativeCalls,0);assert.equal(denied.dispatches.length,0);
      }
      // A cursor signed for one order cannot be replayed under the other.
      assert.equal((await same(VIDEOS.roster,'?cursor='+encodeURIComponent(first.body.nextCursor))).status,400);
      assert.equal((await ledger('d1')).youtube_comments_budget[0].units_reserved,4);
    });

    await t.test('a clip-only video is eligible; hidden, unapproved, inactive, other-platform and unknown videos are not charged',async()=>{
      await reset();
      const clip=await same(VIDEOS.clip);assert.equal(clip.status,200);assert.equal(clip.dispatches.length,1);
      for(const key of ['hidden','inactive','pending','clipHidden','clipRejected','twitch','unknown']){
        const denied=await same(VIDEOS[key]);
        assert.equal(denied.status,503,key);assert.deepEqual(denied.body,{state:'unavailable',comments:[]});assert.equal(denied.nativeCalls,1);assert.equal(denied.dispatches.length,0,key);
        assert.deepEqual(denied.headers,[['cache-control','no-store'],['content-type','application/json'],['retry-after','60']]);
      }
      assert.equal((await ledger('d1')).youtube_comments_budget[0].units_reserved,1);
      assert.equal(http,2);
    });

    await t.test('no database or provider work for a disabled feature, missing credentials, malformed input or a rate-limited caller',async()=>{
      await reset();
      process.env.YOUTUBE_COMMENTS_ENABLED='0';
      assert.equal((await same(VIDEOS.roster)).status,503);assert.deepEqual(f.rates,[]);
      delete process.env.YOUTUBE_COMMENTS_ENABLED;
      for(const keys of ['',' , ']){process.env.YOUTUBE_API_KEYS=keys;assert.equal((await same(VIDEOS.roster)).status,503);assert.deepEqual(f.rates,[]);}
      delete process.env.YOUTUBE_API_KEYS;process.env.YOUTUBE_API_KEY=KEY;
      // The single-key variable is an equivalent credential for both routes.
      assert.equal((await same(VIDEOS.roster,'?order=time')).status,200);
      delete process.env.YOUTUBE_API_KEY;process.env.YOUTUBE_API_KEYS=KEY;
      for(const bad of ['short','waytoolongvideoid','bad*video01'])assert.equal((await same(bad)).status,400);
      const before={calls,http};
      f.blocked.add('youtube-comments:ip:203.0.113.7');
      const limited=await same(VIDEOS.roster);
      assert.equal(limited.status,429);assert.deepEqual(limited.headers,[['cache-control','no-store'],['content-type','application/json'],['retry-after','60']]);
      f.blocked=new Set(['youtube-comments:origin']);
      const origin=await same(VIDEOS.clip);
      assert.equal(origin.status,429);assert.deepEqual(origin.body,{state:'limited',comments:[]});
      assert.deepEqual(f.rates,[['youtube-comments:ip:203.0.113.7',12,60000],['youtube-comments:origin',120,3600000]]);
      assert.deepEqual({calls,http},before,'rate-limited callers reach neither the database nor YouTube');
      assert.equal(f.pgCalls,0);
    });

    await t.test('300 requests per Pacific day: the last unit, the exhausted budget and the next-day reset match',async()=>{
      await reset();
      await both('INSERT INTO youtube_comments_budget(id,usage_date,units_reserved)VALUES(true,$1,299)',[day()]);
      await both('INSERT INTO youtube_admission_day(usage_date,ordinary,comments)VALUES($1,299,299)',[day()]);
      assert.equal((await same(VIDEOS.roster)).status,200);
      const denied=await same(VIDEOS.clip);
      assert.equal(denied.status,429);assert.deepEqual(denied.body,{state:'limited',comments:[]});assert.equal(denied.dispatches.length,0);assert.equal(denied.nativeCalls,1);
      assert.deepEqual((await ledger('d1')).youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:300}]);
      assert.equal((await ledger('d1')).youtube_admission_day[0].comments,300);
      // A future-dated budget row (clock moved back) never reopens the allowance.
      await both("UPDATE youtube_comments_budget SET usage_date='2099-01-01',units_reserved=0");
      assert.equal((await same(VIDEOS.roster,'?order=time')).status,429);
      // Yesterday's exhausted row is replaced by today's first unit.
      await both("UPDATE youtube_comments_budget SET usage_date='2026-09-01',units_reserved=300");
      await both('DELETE FROM youtube_admission_day');
      assert.equal((await same(VIDEOS.clip,'?order=time')).status,200);
      assert.deepEqual((await ledger('d1')).youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:1}]);
    });

    await t.test('legacy accounting keeps the under-75% ledger gate across all keys and records the prepayment once',async()=>{
      await reset({legacy:true});
      await both("INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)VALUES($1,'other1',7498,7400)",[day()]);
      const ok=await same(VIDEOS.roster);
      assert.equal(ok.status,200);
      assert.deepEqual(ok.dispatches[0].ledger.youtube_quota_usage,[{usage_date:day(),api_key_suffix:SUFFIX,units_used:1,calls_count:1},{usage_date:day(),api_key_suffix:'other1',units_used:7498,calls_count:7400}]);
      assert.deepEqual(ok.dispatches[0].ledger.youtube_admission_day,[]);
      const gated=await same(VIDEOS.clip);
      assert.equal(gated.status,429);assert.equal(gated.dispatches.length,0);
      assert.equal((await ledger('d1')).youtube_comments_budget[0].units_reserved,1,'a gated request does not spend the private budget');
      // The configured limit feeds the same gate; values above 60,000 are capped.
      await reset({legacy:true});process.env.YOUTUBE_DAILY_QUOTA_LIMIT='1000';
      await both("INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)VALUES($1,'other1',748,700)",[day()]);
      assert.equal((await same(VIDEOS.roster)).status,200);assert.equal((await same(VIDEOS.clip)).status,429);
      await reset({legacy:true});process.env.YOUTUBE_DAILY_QUOTA_LIMIT='100000';
      await both("INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)VALUES($1,'other1',44998,1)",[day()]);
      assert.equal((await same(VIDEOS.roster)).status,200);assert.equal((await same(VIDEOS.clip)).status,429);
    });

    await t.test('strict accounting reserves comments inside the shared allowance and denies without a request when it is spent or paused',async()=>{
      await reset();
      // At the default 10,000 grant the 95% ceiling is 9,500. Status reserves
      // 6,020 of those units, leaving 3,480 ordinary and 300 protected for comments.
      await both('INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES($1,3180)',[day()]);
      const reserved=await same(VIDEOS.roster);
      assert.equal(reserved.status,200);assert.deepEqual((await ledger('d1')).youtube_admission_day.map(x=>[x.ordinary,x.comments]),[[3181,1]]);
      await both('UPDATE youtube_admission_day SET ordinary=3480');
      const spent=await same(VIDEOS.clip);
      assert.equal(spent.status,503);assert.equal(spent.dispatches.length,0);
      assert.equal((await ledger('d1')).youtube_comments_budget[0].units_reserved,1,'a shared denial rolls the private reservation back');
      await reset();await both('UPDATE youtube_status_control SET dispatch_paused=true');
      const paused=await same(VIDEOS.roster);assert.equal(paused.status,503);assert.equal(paused.dispatches.length,0);assert.deepEqual((await ledger('d1')).youtube_comments_budget,[]);
      await reset();await both('DELETE FROM youtube_status_control');
      const uncontrolled=await same(VIDEOS.roster);assert.equal(uncontrolled.status,503);assert.equal(uncontrolled.dispatches.length,0);
      await reset();process.env.YOUTUBE_API_KEYS='k123';
      const shortKey=await same(VIDEOS.roster);assert.equal(shortKey.status,503);assert.equal(shortKey.dispatches.length,0);
    });

    await t.test('a Pacific-midnight request charges both adjacent days exactly as the source does',async()=>{
      await reset();
      await setClock(Date.parse('2026-09-30T07:00:01.000Z'));
      assert.equal(day(),'2026-09-30');
      const r1=await same(VIDEOS.roster);
      assert.equal(r1.status,200);
      assert.deepEqual((await ledger('d1')).youtube_admission_day.map(x=>[x.usage_date,x.ordinary,x.comments]),[['2026-09-29',1,1],['2026-09-30',1,1]]);
      await both("UPDATE youtube_admission_day SET ordinary=300,comments=300 WHERE usage_date='2026-09-29'");
      const r2=await same(VIDEOS.clip);assert.equal(r2.status,503);assert.equal(r2.dispatches.length,0);
      await setClock(START+86_400_000);
    });

    await t.test('a failed provider request keeps its charge and is neither retried nor re-admitted',async()=>{
      for(const [name,make,status,state] of [
        ['disabled',()=>Response.json({error:{errors:[{reason:'commentsDisabled'}]}},{status:403}),200,'disabled'],
        ['quota',()=>Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403}),429,'limited'],
        ['server',()=>new Response('upstream failure',{status:500}),503,'unavailable'],
        ['malformed',()=>Response.json({items:[{snippet:{videoId:'anotherVid01',totalReplyCount:0,topLevelComment:{id:'x',snippet:{authorDisplayName:'a',textDisplay:'b',publishedAt:'2026-09-20T00:00:00Z',likeCount:0}}}}]}),503,'unavailable'],
        ['network',()=>{throw new TypeError('fetch failed');},503,'unavailable'],
      ]){
        await reset();provider=make;
        const failed=await same(VIDEOS.roster);
        assert.equal(failed.status,status,name);assert.equal(failed.body.state,state,name);assert.equal(failed.nativeCalls,1,name);assert.equal(failed.dispatches.length,1,name);
        assert.deepEqual((await ledger('d1')).youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:1}],name+' keeps its charge');
        const again=await same(VIDEOS.roster);
        assert.equal(again.status,status,name);assert.equal(again.nativeCalls,0,name);assert.equal(again.dispatches.length,0,name);
        assert.equal((await ledger('d1')).youtube_admission_day[0].ordinary,1,name);
      }
    });

    await t.test('an unknown native outcome sends no provider request, keeps a committed debit and is never retried',async()=>{
      for(const bad of ['lost','metrics','unsuccessful','missing','short','garbage','forged','oversized']){
        await reset();mode=bad;
        const result=await inside(()=>invoke(r.current,VIDEOS.roster));
        assert.equal(result.status,503,bad);assert.deepEqual(result.body,{state:'unavailable',comments:[]},bad);
        assert.equal(calls,1,bad+' must not retry');assert.equal(http,0,bad+' must not dispatch');assert.equal(f.pgCalls,0,bad+' must not fall back');
        const spent=await ledger('d1');
        assert.deepEqual(spent.youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:1}],bad+' keeps the committed debit');
        assert.equal(spent.youtube_admission_day[0].ordinary,1,bad);
        mode=null;
        // The short negative cache answers the immediate repeat without work.
        assert.equal((await inside(()=>invoke(r.current,VIDEOS.roster))).status,503,bad);
        assert.equal(calls,1,bad);assert.equal(http,0,bad);
      }
      // Failures before COMMIT leave no debit behind.
      await reset();mode='late';
      assert.equal((await inside(()=>invoke(r.current,VIDEOS.roster))).status,503);
      assert.equal(calls,1);assert.equal(http,0);assert.deepEqual(await ledger('d1'),{youtube_admission_day:[],youtube_quota_usage:[],youtube_comments_budget:[]});
      await reset();
      await db.prepare("CREATE TRIGGER reject_comments BEFORE UPDATE ON public__youtube_admission_day BEGIN SELECT RAISE(ABORT,'fixture comments write failed');END").run();
      try{
        assert.equal((await inside(()=>invoke(r.current,VIDEOS.roster))).status,503);
        assert.equal(calls,1);assert.equal(http,0);assert.deepEqual(await ledger('d1'),{youtube_admission_day:[],youtube_quota_usage:[],youtube_comments_budget:[]});
      }finally{await db.prepare('DROP TRIGGER reject_comments').run();}
      await reset();
      const aborted=await inside(()=>r.withQueryAbort(AbortSignal.abort(),()=>invoke(r.current,VIDEOS.roster)));
      assert.equal(aborted.status,503);assert.equal(calls,0);assert.equal(http,0);assert.equal(f.pgCalls,0);
    });

    await t.test('independent processes and pages competing for the last unit admit exactly one request',async()=>{
      await reset();
      await both('INSERT INTO youtube_comments_budget(id,usage_date,units_reserved)VALUES(true,$1,299)',[day()]);
      await both('INSERT INTO youtube_admission_day(usage_date,ordinary,comments)VALUES($1,1299,299)',[day()]);
      const pages=[[VIDEOS.roster,''],[VIDEOS.roster,'?order=time'],[VIDEOS.clip,''],[VIDEOS.clip,'?order=time']];
      backend='pg';
      const expected=await source(()=>Promise.all([r,r2].flatMap(runtime=>pages.map(([v,s])=>invoke(runtime.original,v,s)))));
      const sourceHttp=http;
      backend='d1';f.pgCalls=0;
      const actual=await Promise.all([r,r2].flatMap(runtime=>pages.map(([v,s])=>scope(runtime,()=>invoke(runtime.current,v,s)))));
      const tally=list=>Object.fromEntries([200,429,503].map(s=>[s,list.filter(x=>x.status===s).length]));
      assert.deepEqual(tally(actual),{200:1,429:7,503:0});assert.deepEqual(tally(actual),tally(expected));
      assert.equal(sourceHttp,1);assert.equal(http,2);assert.equal(calls,8);assert.equal(f.pgCalls,0);
      const final=await compareLedger();
      assert.deepEqual(final.youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:300}]);
      assert.deepEqual(final.youtube_admission_day.map(x=>[x.ordinary,x.comments]),[[1300,300]]);
      // One process admits at most four loads at a time; the fifth is refused
      // before the database, exactly as in the source.
      await reset();
      const burst=[...pages,[VIDEOS.hidden,'']];
      const out=await Promise.all(burst.map(([v,s])=>inside(()=>invoke(r.current,v,s))));
      assert.deepEqual(out.map(x=>x.status),[200,200,200,200,429]);assert.equal(calls,4);assert.equal(http,4);
    });

    await t.test('without a native scope the original PostgreSQL admission still runs',async()=>{
      await reset();backend='pg';
      const result=await source(()=>invoke(r.current,VIDEOS.roster));
      assert.equal(result.status,200);assert.equal(f.pgCalls,1);assert.equal(calls,0);assert.equal(http,1);
      assert.deepEqual(dispatches[0].ledger.youtube_comments_budget,[{id:1,usage_date:day(),units_reserved:1}]);
      assert.deepEqual((await ledger('d1')).youtube_comments_budget,[]);
    });

    await t.test('one admission is one bounded, index-served batch with thousands of unrelated videos',async()=>{
      const measure=async(video,search,label)=>{
        calls=reads=writes=bytes=statements=0;
        const result=await inside(()=>invoke(r.current,video,search));
        const cost={case:label,status:result.status,calls,statements,rows_read:reads,rows_written:writes,resultBytes:bytes,syntheticProviderCalls:http};
        t.diagnostic(JSON.stringify(cost));
        assert.equal(calls,1);assert.equal(statements,3);
        assert.ok(reads<200,'admission must not scan the catalog: '+reads);assert.ok(writes<60,'bounded writes: '+writes);assert.ok(bytes<8192,'bounded receipt: '+bytes);
        return cost;
      };
      const unrelated=async()=>{
        await db.prepare("WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<4999) INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) SELECT printf('c1000000-0000-4000-8000-%012d',x),?,'youtube',printf('S%010d',x),'unrelated','ended' FROM n").bind(id(1)).run();
        await db.prepare("WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<4999) INSERT INTO public__clip_video(id,clip_channel_id,platform_video_id,title,status) SELECT printf('c2000000-0000-4000-8000-%012d',x),?,printf('C%010d',x),'unrelated','visible' FROM n").bind(id(21)).run();
        await db.prepare("WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<399) INSERT INTO public__youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count) SELECT date('2026-01-01','+'||(x/4)||' days'),printf('k%05d',x%4),1,1 FROM n").run();
        assert.equal((await db.prepare('SELECT (SELECT count(*) FROM public__stream)+(SELECT count(*) FROM public__clip_video) AS n').first()).n,10008);
      };
      for(const legacy of [false,true]){
        const label=legacy?'legacy':'strict';
        await reset({legacy});
        const small=await measure(VIDEOS.roster,'',label+'-small-fixture');
        await reset({legacy});await unrelated();
        const large=await measure(VIDEOS.roster,'',label+'-10000-unrelated-videos');
        assert.equal(large.status,200);
        assert.ok(large.rows_read<=small.rows_read+4,'rows read must not grow with the catalog: '+small.rows_read+' -> '+large.rows_read);
        assert.equal((await measure(VIDEOS.clip,'',label+'-clip-admitted')).status,200);
        assert.equal((await measure(VIDEOS.unknown,'',label+'-unknown-video-denied')).status,503);
      }
      assert.equal(f.pgCalls,0);
    });
  }finally{
    await mf?.dispose();await pg?.close();
    globalThis.fetch=savedFetch;delete globalThis.__comments;
    for(const k of ENV){if(savedEnv[k]===undefined)delete process.env[k];else process.env[k]=savedEnv[k];}
    rmSync(dir,{recursive:true,force:true});
  }
});
