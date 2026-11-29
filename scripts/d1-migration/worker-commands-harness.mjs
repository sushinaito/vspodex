// Shared local harness for the worker-command parity suites. Everything here
// is offline: PGlite is the PostgreSQL oracle, a local workerd D1 is the
// target, the worker's `db()`/`log` modules are replaced with fixtures, and
// any provider module a suite needs is supplied by that suite.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve as resolvePath} from 'node:path';
import {buildSchema} from './schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';

export const root=fileURLToPath(new URL('../../',import.meta.url));
export const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const dbReq=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=dbReq('@electric-sql/pglite'),{drizzle}=dbReq('drizzle-orm/pglite'),{sql:pgSql}=dbReq('drizzle-orm');

export const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
export const q=s=>'"'+s.replaceAll('"','""')+'"';
export const sourceFixture=name=>root+'scripts/d1-migration/fixtures/worker-command-'+name+'-source.ts';
/** A frozen oracle is only an oracle while its bytes are the reviewed ones. */
export function assertFrozen(hashes) {
 for(const [name,hash] of Object.entries(hashes))assert.equal(createHash('sha256').update(readFileSync(sourceFixture(name))).digest('hex'),hash,'frozen source changed: '+name);
}
const tableOf=name=>{const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name);if(!table)throw Error('Unknown fixture table '+name);return table;};
const micro=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)?value.replace(/\.(\d{3})Z$/,'.$1000Z'):value;
export const stampMs=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');

/**
 * options:
 *  name      temp-dir/database label
 *  entry     ESM source for the bundle (paths relative to the repo root;
 *            `source:<name>` imports a frozen fixture as the oracle)
 *  tables    public tables created in the oracle and cleared by reset(), in
 *            parent-before-child order
 *  nowMs     the one clock: `Date` inside the bundle, SQL defaults and the
 *            admission clock on both sides all read it
 *  modules   extra `{filter, when?, contents}` fixture modules
 *  d1Only    D1 tables cleared by reset() that the oracle does not have
 *  extraSchema  additional D1 statements not yet composed by schema.mjs
 *  prelude   async (pg) => {...}: install source SQL functions in the oracle
 *
 * Provider HTTP never leaves the process: the bundle's `fetch` is
 * `globalThis.__wc.fetch`, which rejects until a suite installs a double.
 */
export async function createHarness({name,entry,tables,nowMs=Date.parse('2026-09-29T06:00:00.000Z'),modules=[],d1Only=[],extraSchema=[],define={},prelude=null}) {
 const dir=mkdtempSync(tmpdir()+'/d1-'+name+'-');
 const now=stampMs(nowMs);
 const f=globalThis.__wc={now:nowMs,pg:null,allowPg:false,pgCalls:0,logs:[],console:[],revalidations:[],sleeps:[],requests:[],state:{},
  fetch:async url=>{throw Error('Unadmitted provider request: '+String(url).split('?')[0]);}};
 const meters={calls:0,reads:0,writes:0,bytes:0,queries:[]};
 const hooks={before:null,after:null,mutate:null};
 let pg,mf;
 const dispose=async()=>{await mf?.dispose();await pg?.close();delete globalThis.__wc;rmSync(dir,{recursive:true,force:true});};
 try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:entry},bundle:true,write:false,format:'esm',platform:'node',
   nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
   define:{'process.env.YOUTUBE_API_KEYS':'"fixture-key001"','process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"','process.env.TWITCH_CLIENT_ID':'"fixture-client"','process.env.TWITCH_CLIENT_SECRET':'"fixture-secret"','globalThis.fetch':'globalThis.__wc.fetch',...define},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const console={...globalThis.console,log:(...a)=>globalThis.__wc.console.push(a)};"
    +"const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__wc.now]));}static now(){return globalThis.__wc.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"
    +"const fetch=(...a)=>globalThis.__wc.fetch(...a);"},
   plugins:[{name:'offline-worker-commands',setup(b){
    b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));
    b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(sourceFixture(a.path),'utf8'),resolveDir:root+'apps/worker/src/cli',loader:'ts'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='source'?{path:'db',namespace:'offline'}:null);
    b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='source'?{path:'log',namespace:'offline'}:null);
    b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='source'?{path:'revalidate',namespace:'offline'}:null);
    for(const [index,module] of modules.entries())b.onResolve({filter:module.filter},a=>module.when&&!module.when(a)?null:{path:'module-'+index,namespace:'offline'});
    b.onLoad({filter:/.*/,namespace:'offline'},a=>{
     if(a.path==='db')return {contents:"export function db(){const f=globalThis.__wc;f.pgCalls++;if(!f.allowPg)throw Error('Forbidden PostgreSQL fallback');return f.pg;}export function workerDatabaseStatus(){throw Error('Forbidden PostgreSQL status');}export async function closeDb(){}"};
     if(a.path==='log')return {contents:"const clean=v=>v instanceof Error?{error:v.message}:v;export const log=Object.fromEntries(['debug','info','warn','error'].map(k=>[k,(...args)=>{globalThis.__wc.logs.push([k,...args.map(clean)]);}]));export async function sleep(ms){globalThis.__wc.sleeps.push(ms);}"};
     if(a.path==='revalidate')return {contents:"export async function pushRevalidate(tags){globalThis.__wc.revalidations.push(tags);}"};
     return {contents:modules[Number(a.path.slice(7))].contents,resolveDir:root,loader:'ts'};
    });
   }}]});
  writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);
  const r=await import(pathToFileURL(dir+'/runtime.mjs'));

  // drizzle's PostgreSQL drivers hand raw `execute` rows back with timestamp
  // text, so keep PGlite's own parsers out of the way for those types.
  pg=new PGlite();
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(x=>"'"+x+"'").join(',')+')');
  if(tables.includes('external_streamer')){
   // external_streamer's check constraint calls this reviewed source function.
   const guard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');
   await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  }
  for(const name of tables){
   const table=tableOf(name);
   const defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll(/\b(?:clock_timestamp|now)\(\)/g,"'"+now+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push('CONSTRAINT '+q(c.name)+' '+c.definition.replace(/ NOT VALID$/,''));
   await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');
   for(const ix of table.indexes.filter(i=>i.method==='btree'&&!i.primary&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(ix.definition);
  }
  // Source functions a suite's oracle needs (pinned migration text).
  await prelude?.(pg);
  // The oracle's clock: `now()` inside a statement reads the pinned time too.
  const rawQuery=pg.query.bind(pg);pg.query=(sql,params,...rest)=>rawQuery(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stampMs(f.now)+"'"),params,...rest);
  const wrapPg=db=>new Proxy(db,{get(o,k,receiver){
   if(k==='execute')return async query=>(await o.execute(query)).rows;
   if(k==='transaction')return fn=>o.transaction(tx=>fn(wrapPg(tx)));
   return Reflect.get(o,k,receiver);
  }});
  f.pg=wrapPg(drizzle(pg));

  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name+'-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  // Only real clock reads are pinned: `'now'` is also a JSON key in the admission state.
  if(!/^CAST\(unixepoch\('subsec'\) \* 1000 AS INTEGER\)$/.test(YOUTUBE_CLOCK_MS))throw Error('Unexpected SQL clock spelling');
  const pinned=sql=>sql.replace(/CAST\(unixepoch\('subsec'\)\s*\*\s*1000 AS INTEGER\)/g,String(f.now)).replace(/(strftime\('[^']*',)'now'/g,"$1'"+stampMs(f.now)+"'");
  const schema=buildSchema(catalog,{allowIncompleteForLocalTests:true});
  for(const s of [...schema.statements,...extraSchema.filter(s=>!schema.statements.some(b=>b.id===s.id))])await d1.prepare(pinned(s.sql)).run();

  const raw=new WeakMap();
  const track=result=>{meters.reads+=result?.meta?.rows_read??0;meters.writes+=result?.meta?.rows_written??0;meters.bytes+=Buffer.byteLength(JSON.stringify(result??null));};
  const run=async(sql,fn)=>{meters.calls++;meters.queries.push(sql);await hooks.before?.(sql);const value=await fn();track(value);await hooks.after?.(sql,value);return hooks.mutate?hooks.mutate(value,sql):value;};
  const wrap=(s,sql)=>{
   const out={bind:(...v)=>wrap(s.bind(...v),sql),all:()=>run(sql,()=>s.all()),run:()=>run(sql,()=>s.run()),first:c=>run(sql,()=>s.first(c)),raw:o=>run(sql,()=>s.raw(o))};
   raw.set(out,{s,sql});return out;
  };
  const binding={
   prepare:sql=>wrap(d1.prepare(pinned(sql)),sql),
   batch:async ss=>{
    meters.calls++;meters.queries.push(...ss.map(s=>raw.get(s).sql));await hooks.before?.('batch',ss.map(s=>raw.get(s).sql));
    const values=await d1.batch(ss.map(s=>raw.get(s).s));values.forEach(track);await hooks.after?.('batch',values);
    return hooks.mutate?hooks.mutate(values,'batch'):values;
   },
  };

  /** Insert identical rows on both sides. Timestamps are microsecond UTC text.
   * Rows may name different columns; each distinct column set is its own statement. */
  const put=async(name,rows)=>{
   if(!rows.length)return;
   const table=tableOf(name),shapes=new Map();
   for(const row of rows){const shape=Object.keys(row).join(',');if(!shapes.has(shape))shapes.set(shape,[]);shapes.get(shape).push(row);}
   for(const group of shapes.values())for(let start=0;start<group.length;start+=250){
    const chunk=group.slice(start,start+250),keys=Object.keys(chunk[0]);
    for(const k of keys)if(!table.columns.some(c=>c.name===k))throw Error('Unknown fixture column '+name+'.'+k);
    await pg.query('INSERT INTO '+q(name)+'('+keys.map(q).join(',')+')VALUES'+chunk.map((_,j)=>'('+keys.map((_,i)=>'$'+(j*keys.length+i+1)).join(',')+')').join(','),chunk.flatMap(row=>keys.map(k=>row[k])));
    await d1.batch(chunk.map(row=>d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{
     const c=table.columns.find(c=>c.name===k),v=row[k];
     return v===null||v===undefined?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):micro(v);
    }))));
   }
  };
  const normalize=(name,rows)=>rows.map(row=>Object.fromEntries(Object.entries(row).map(([key,value])=>{
   const c=tableOf(name).columns.find(c=>c.name===key);
   if(value===null||!c)return [key,value];
   if(c.type==='boolean')return [key,!!value&&value!=='f'&&value!=='false'];
   if(c.type==='bigint')return [key,String(value)];
   if(c.type.endsWith('[]')||c.type==='jsonb')return [key,typeof value==='string'?JSON.parse(value):value];
   return [key,value];
  })));
  /** Read one table from both stores in a directly comparable shape. */
  const readBoth=async(name,{order='id',omit=[]}={})=>{
   const columns=tableOf(name).columns.filter(c=>!omit.includes(c.name));
   const select=columns.map(c=>c.type.startsWith('timestamp')?`to_char(${q(c.name)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${q(c.name)}`:q(c.name)).join(',');
   const target=(await d1.prepare('SELECT '+columns.map(c=>q(c.name)).join(',')+' FROM public__'+name+' ORDER BY '+order).all()).results;
   const source=(await pg.query('SELECT '+select+' FROM '+q(name)+' ORDER BY '+order)).rows;
   return {target:normalize(name,target),source:normalize(name,source)};
  };
  const same=async(name,options)=>{const {target,source}=await readBoth(name,options);assert.deepEqual(target,source,name);return target;};
  const meter=()=>{meters.calls=meters.reads=meters.writes=meters.bytes=0;meters.queries=[];};
  const reset=async()=>{
   hooks.before=hooks.after=hooks.mutate=null;
   for(const name of [...d1Only,...[...tables].reverse()])await d1.prepare('DELETE FROM public__'+name).run();
   await pg.exec('TRUNCATE '+tables.map(q).join(','));
   f.now=nowMs;f.allowPg=false;f.pgCalls=0;f.logs=[];f.console=[];f.revalidations=[];f.sleeps=[];f.requests=[];f.state={};process.exitCode=0;meter();
  };
  /** Run the frozen PostgreSQL implementation; the gate is closed otherwise. */
  const source=async fn=>{f.allowPg=true;try{return await fn();}finally{f.allowPg=false;}};
  const drain=()=>{const out={logs:f.logs,console:f.console,revalidations:f.revalidations,sleeps:f.sleeps,requests:f.requests};f.logs=[];f.console=[];f.revalidations=[];f.sleeps=[];f.requests=[];return out;};
  /** Insert into D1 only (ledger/control tables the oracle run does not use). */
  const putNative=async(name,rows)=>{for(const row of rows){const keys=Object.keys(row);await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>typeof row[k]==='boolean'?Number(row[k]):micro(row[k]))).run();}};
  const plan=async(sql,...params)=>(await d1.prepare('EXPLAIN QUERY PLAN '+pinned(sql)).bind(...params).all()).results.map(row=>row.detail);
  return {r,f,pg,d1,binding,put,putNative,readBoth,same,meter,meters,hooks,reset,source,drain,plan,dispose,pgSql,now,nowMs};
 }catch(error){await dispose();throw error;}
}

// ---------------------------------------------------------------------------
// Provider and quota doubles shared by the suites whose commands call YouTube.
// ---------------------------------------------------------------------------

/** Bundle exports a provider suite needs for the two admission modes below. */
export const ADMISSION_EXPORTS=`
 export {createD1WorkerQuotaRuntime} from './apps/worker/src/lib/d1-youtube-quota-runtime.ts';
 export {installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';
 export {setYouTubeQuotaAdmission,setYouTubeQuotaListener,YouTubeDispatchAuthorization,admissionStartedAt,PlatformError} from '@tsukimi/platform';
 export {resetClipQuotaAllowance} from './apps/worker/src/lib/clip/quota.ts';`;
export const QUOTA_DAY='2026-09-28';
export const LEDGER_TABLES=['youtube_admission_day','youtube_quota_usage','youtube_status_frame','youtube_status_control'];

/** The PostgreSQL quota reader calls a server function the oracle does not
 * have. For the frozen command it is replaced by a fixed snapshot; on the
 * native path the same module refuses, so a PostgreSQL quota read can never
 * pass unnoticed. */
export const quotaModule={filter:/(?:^|\/)quota$/,when:a=>resolvePath(a.resolveDir,a.path)===root+'apps/worker/src/lib/quota',
 contents:"export * from './apps/worker/src/lib/quota.ts';export async function getQuotaSnapshot(){const f=globalThis.__wc;if(!f.allowPg)throw Error('Forbidden PostgreSQL quota fallback');f.pgCalls++;return {mode:'normal',unitsUsed:0,backgroundUnitsUsed:0,backgroundLimit:50680,limit:60000,pct:0,fetchedAt:Date.now(),usageDate:'"+QUOTA_DAY+"',...f.state.sourceQuota};}"};

/** Strict native ledger: every attempted request is debited before dispatch. */
export async function seedNativeLedger(h,counters={}) {
 await h.putNative('youtube_status_control',[{id:true,mode:'fallback',generation:1,strict_since:QUOTA_DAY,entered_at:h.now}]);
 await h.putNative('youtube_status_frame',[{id:true,last_frame:-1,cursor_video:''}]);
 await h.putNative('youtube_admission_day',[{usage_date:QUOTA_DAY,ordinary:0,status:0,search:0,...counters}]);
}
/** Native run: the worker's real D1 admission is the adapter's only gate. */
export function nativeAdmission(h) {h.r.resetClipQuotaAllowance?.();return h.r.installWorkerYouTubeQuotaRuntime(h.r.createD1WorkerQuotaRuntime(h.binding,60000));}
/** Oracle run: PostgreSQL admission is a server function the oracle lacks, so
 * the frozen command gets a permissive legacy authorization instead. */
export function sourceAdmission(h) {
 h.r.resetClipQuotaAllowance?.();h.r.setYouTubeQuotaListener(()=>{});
 h.r.setYouTubeQuotaAdmission(async request=>new h.r.YouTubeDispatchAuthorization({...request,legacy:true,serverNowMs:h.f.now,expiresAtMs:h.f.now+5000,day:QUOTA_DAY,chargedDays:[]},h.r.admissionStartedAt()));
}
export const ledger=async h=>(await h.d1.prepare('SELECT ordinary,search,status,comments FROM public__youtube_admission_day WHERE usage_date=?').bind(QUOTA_DAY).first())??{ordinary:0,search:0,status:0,comments:0};

/** Minimal YouTube Data API v3 (and Twitch Helix users) double over
 * suite-owned data. Every request is recorded (without credentials) in
 * `f.requests`. `intercept(url, path)` may return a Response to simulate
 * provider failures; `channelFor(query)` synthesizes channels not in the map. */
export function youtubeApi(f) {
 const y={search:new Map(),uploads:new Map(),channels:new Map(),videos:new Map(),twitchUsers:new Map(),intercept:null,channelFor:null};
 const page=(all,u,map)=>{const offset=Number(u.searchParams.get('pageToken')??0),cap=Number(u.searchParams.get('maxResults')??5);return {items:all.slice(offset,offset+cap).map(map),...(offset+cap<all.length?{nextPageToken:String(offset+cap)}:{})};};
 const channel=c=>({id:c.id,snippet:{title:c.title,description:c.description,customUrl:c.handle,country:c.country,thumbnails:c.avatar?{high:{url:c.avatar}}:undefined},contentDetails:{relatedPlaylists:{uploads:c.uploads}},brandingSettings:{image:{bannerExternalUrl:c.banner}}});
 f.fetch=async(url,options={})=>{
  options.signal?.throwIfAborted();
  const u=new URL(url);
  if(u.hostname==='id.twitch.tv'){f.requests.push('twitch:oauth');return Response.json({access_token:'fixture-token',expires_in:3600});}
  if(u.hostname==='api.twitch.tv'){
   f.requests.push('twitch:'+u.pathname+u.search);const custom=await y.intercept?.(u,'twitch:'+u.pathname);if(custom)return custom;
   if(u.pathname==='/helix/users'){const user=y.twitchUsers.get(u.searchParams.get('login'));return Response.json({data:user?[user]:[]});}
   throw Error('Unexpected synthetic Twitch path '+u.pathname);
  }
  if(u.hostname!=='www.googleapis.com')throw Error('Unexpected provider host '+u.hostname);
  const path=u.pathname.replace('/youtube/v3','');
  f.requests.push(path+'?'+[...u.searchParams].filter(([k])=>k!=='key').map(([k,v])=>k+'='+v).join('&'));
  const custom=await y.intercept?.(u,path);if(custom)return custom;
  if(path==='/search')return Response.json(page(y.search.get(u.searchParams.get('q'))??[],u,hit=>({id:{videoId:hit.videoId},snippet:{channelId:hit.channelId,channelTitle:hit.channelTitle,title:hit.title??'clip',description:hit.description??'',publishedAt:hit.publishedAt??'2026-09-01T00:00:00Z'}})));
  if(path==='/playlistItems')return Response.json(page(y.uploads.get(u.searchParams.get('playlistId'))??[],u,v=>({snippet:{title:v.title??'upload',description:v.description??null,publishedAt:v.publishedAt??'2026-09-01T00:00:00Z',resourceId:{videoId:v.videoId}},contentDetails:{videoId:v.videoId,videoPublishedAt:v.publishedAt??'2026-09-01T00:00:00Z'}})));
  if(path==='/channels'){
   const by=u.searchParams.get('forHandle')??u.searchParams.get('forUsername');
   const synthetic=query=>{const made=y.channelFor?.(query);return made?[made]:[];};
   const found=by?(list=>list.length?list:synthetic({handle:by}))([...y.channels.values()].filter(c=>c.handle===by||c.handle==='@'+by||c.handle===by.replace(/^@/,''))):(u.searchParams.get('id')??'').split(',').flatMap(id=>y.channels.has(id)?[y.channels.get(id)]:synthetic({id}));
   return Response.json({items:found.map(channel)});
  }
  if(path==='/videos')return Response.json({items:(u.searchParams.get('id')??'').split(',').flatMap(id=>y.videos.has(id)?[y.videos.get(id)]:[])});
  throw Error('Unexpected synthetic YouTube path '+path);
 };
 return y;
}
