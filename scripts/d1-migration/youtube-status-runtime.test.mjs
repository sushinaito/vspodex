import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSchema } from './schema.mjs';
import { YOUTUBE_CLOCK_MS } from './youtube-admission-schema.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const wr = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const tools = createRequire(wr.resolve('wrangler/package.json'));
const { build } = tools('esbuild');
const NOW = Date.parse('2026-09-28T14:30:00.000Z'), DAY = '2026-09-28';
const owner = 'UC' + 'a'.repeat(22), id = n => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const video = n => String(n).padStart(11,'0');
const timestamp = n => new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');

// Actual scheduler, frame, client/parser, native claim and lifecycle writes.
// Only the provider HTTP, local clock/wait and external revalidation are fixtures.
test('actual known-video status runtime on native D1', async t => {
  const f = { elapsed: 0, offset: 0, pgCalls: 0, request: null, http: [], logs: [], pushes: [] };
  globalThis.__d1StatusRuntime = f;
  const dir = mkdtempSync(tmpdir() + '/d1-status-runtime-'); let mf;
  try {
    const code = await build({ stdin: { resolveDir: root, contents: `
      export {createD1YouTubeStatusRuntime} from './apps/worker/src/lib/d1-youtube-status-runtime.ts';
      export {runYouTubeStatusFrame,runYouTubeStatusLoop,runYouTubeStatusReconciliation,youtubeStatusHealth} from './apps/worker/src/lib/youtube-status.ts';
      export {youtubeTransportHealth} from '@tsukimi/platform';
    ` }, bundle: true, write: false, format: 'esm', platform: 'node', nodePaths: [root + 'packages/db/node_modules'],
      define: { 'process.env.YOUTUBE_API_KEYS': '"fixture-key001,fixture-key002"', 'process.env.YOUTUBE_DAILY_QUOTA_LIMIT': '"60000"' },
      banner: { js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;
        const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[${NOW}+globalThis.__d1StatusRuntime.elapsed+globalThis.__d1StatusRuntime.offset]));}static now(){return ${NOW}+globalThis.__d1StatusRuntime.elapsed+globalThis.__d1StatusRuntime.offset;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};
        const performance={now:()=>globalThis.__d1StatusRuntime.elapsed};const fetch=(...args)=>globalThis.__d1StatusRuntime.request(...args);` },
      plugins: [{ name: 'offline-status', setup(b) {
        b.onResolve({ filter: /^\.\/db$/ }, a => a.importer.includes('/apps/worker/src/lib/') ? { path:'db', namespace:'fixture' } : undefined);
        b.onResolve({ filter: /^\.\/log$/ }, a => a.importer.includes('/apps/worker/src/lib/') ? { path:'log', namespace:'fixture' } : undefined);
        b.onResolve({ filter: /^\.\/revalidate$/ }, a => a.importer.includes('/apps/worker/src/lib/') ? { path:'revalidate', namespace:'fixture' } : undefined);
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, a => ({ contents: a.path === 'db'
          ? 'export function db(){globalThis.__d1StatusRuntime.pgCalls++;throw Error("PostgreSQL fallback forbidden");}'
          : a.path === 'log' ? 'export const log={info:(...a)=>globalThis.__d1StatusRuntime.logs.push(a),error:(...a)=>globalThis.__d1StatusRuntime.logs.push(a),warn:()=>{}};'
          : 'export async function pushRevalidate(tags){globalThis.__d1StatusRuntime.pushes.push(tags);}' }));
      } }] });
    writeFileSync(dir + '/runtime.mjs', code.outputFiles[0].text);
    const { Miniflare, convertV4MiniflareOptions } = tools('miniflare');
    mf = new Miniflare({ ...convertV4MiniflareOptions({ cf:false, workers:[{ name:'status-runtime', modules:true,
      script:'export default{fetch(){return new Response("offline")}}', compatibilityDate:'2026-09-01', d1Databases:{ DB:'status-runtime-local' } }] }), telemetry:{enabled:false} });
    const d1 = await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER NOT NULL)').run(); await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
    for (const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements) {
      await d1.prepare(s.sql.replaceAll(YOUTUBE_CLOCK_MS, /^CREATE TRIGGER/i.test(s.sql) ? '(SELECT ms FROM fixture_clock)' : String(NOW))).run();
    }
    const originals = new WeakMap(); let serial=0,runtime,deps,calls,metrics,responseBytes,lost,late,expire,requestHook,active,maxActive;
    const wrap=(s,sql,params=[])=>{const w={bind:(...v)=>wrap(s.bind(...v),sql,v)};originals.set(w,{s,sql,params});return w;};
    const binding={prepare:sql=>{
      let q=sql.replaceAll(YOUTUBE_CLOCK_MS,'(SELECT ms FROM fixture_clock)');
      // The real table default is database time. SQLite defaults cannot query
      // this synthetic clock, so supply it explicitly only in the test binding.
      q=q.replace('INSERT INTO app_youtube_status_write(id,request) VALUES(1,?)','INSERT INTO app_youtube_status_write(id,request,now_ms) VALUES(1,?,(SELECT ms FROM fixture_clock))');
      return wrap(d1.prepare(q),sql);
    },batch:async statements=>{
      const items=statements.map(s=>originals.get(s));const command=JSON.parse(items[0].params[0]);
      const stage=items[0].sql.includes('app_youtube_admission')?'claim':command.kind;
      calls.push({stage,command});const batch=items.map(s=>s.s);
      if(expire===stage)batch.splice(batch.length-1,0,d1.prepare('UPDATE fixture_clock SET ms=?').bind(Math.floor((NOW+f.elapsed)/30000)*30000+10000));
      const result=await d1.batch(batch);metrics.push(...result.map(r=>r.meta));responseBytes+=Buffer.byteLength(JSON.stringify(result));
      if(late===stage)await advance(stage==='apply'?3100:1100);
      if(lost===stage)throw Error('fixture lost '+stage+' acknowledgement');
      return result;
    }};
    const advance=async ms=>{f.elapsed+=Math.max(0,ms);await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW+f.elapsed).run();};
    const ledger=()=>d1.prepare('SELECT ordinary,status,search,last_key_suffix FROM public__youtube_admission_day WHERE usage_date=?').bind(DAY).first();
    const count=table=>d1.prepare('SELECT count(*) n FROM '+table).first('n');
    const live=()=>d1.prepare("SELECT count(*) n FROM public__stream WHERE status='live'").first('n');
    const setup=async(n=1,mode='fast')=>{
      f.elapsed=100;f.offset=0;f.pgCalls=0;f.http=[];f.logs=[];f.pushes=[];active=0;maxActive=0;
      calls=[];metrics=[];responseBytes=0;lost=null;late=null;expire=null;requestHook=null;
      await advance(0);
      for(const table of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control','youtube_status_frame','youtube_admission_day','youtube_quota_usage'])await d1.prepare('DELETE FROM public__'+table).run();
      await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES(?,'fixture','fixture','youtube',1,'approved')").bind(id(1)).run();
      await d1.prepare("INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES(?,?,'youtube',?)").bind(id(2),id(1),owner).run();
      await d1.prepare('INSERT INTO public__youtube_status_control(id,mode,generation,strict_since,entered_at)VALUES(1,?,6,?,?)').bind(mode,mode==='legacy'?null:'2026-09-01',timestamp(NOW)).run();
      await d1.prepare("INSERT INTO public__youtube_status_frame(id,last_frame,cursor_video)VALUES(1,-1,'')").run();
      for(let start=0;start<n;start+=100)await d1.batch(Array.from({length:Math.min(100,n-start)},(_,i)=>d1.prepare("INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,has_archive)VALUES(?,?,'youtube',?,'fixture','scheduled',0)").bind(id(1000+start+i),id(1),video(start+i))));
      runtime=await import(pathToFileURL(dir+'/runtime.mjs').href+'?case='+(serial++));
      deps=runtime.createD1YouTubeStatusRuntime(binding,60000);
      f.request=async(target,init)=>{
        active++;maxActive=Math.max(maxActive,active);
        try {
          const u=new URL(target);const ids=u.searchParams.get('id').split(',');f.http.push({ids,key:u.searchParams.get('key'),at:NOW+f.elapsed});
          assert.equal(u.hostname,'www.googleapis.com');assert.equal(ids.length<=50,true);assert.equal(init.method??'GET','GET');
          assert.ok((await ledger()).status>=Math.ceil(Math.min(n,100)/50));
          if(requestHook){const result=await requestHook(ids);if(result)return result;}
          return Response.json({items:ids.map(v=>({id:v,snippet:{channelId:owner},status:{privacyStatus:'public',uploadStatus:'processed',embeddable:true},liveStreamingDetails:{actualStartTime:'2026-09-28T14:29:00.123456Z'}}))});
        }finally{active--;}
      };
      deps.wait=async(ms,signal)=>{signal.throwIfAborted();await advance(ms);};
    };
    const frame=()=>{const value=Math.floor((NOW+f.elapsed)/30000);return {frame:value,dispatchAt:f.elapsed,expiresAt:value*30000+10000-NOW};};
    const run=(signal=new AbortController().signal)=>runtime.runYouTubeStatusFrame(frame(),'fixture-key001',signal,deps);

    await t.test('factory and clock bootstrap are inert or uncharged; legacy, paused, maintenance and missing control send no HTTP',async()=>{
      for(const mode of ['legacy','paused','maintenance','missing']){
        await setup(1,mode==='paused'||mode==='missing'?'fast':mode);assert.equal(calls.length,0);assert.deepEqual(deps.keys(),['fixture-key001','fixture-key002']);
        if(mode==='paused')await d1.prepare('UPDATE public__youtube_status_control SET dispatch_paused=1').run();
        if(mode==='missing')await d1.prepare('DELETE FROM public__youtube_status_control').run();
        const bootstrap=await deps.claim(null,'key001',new AbortController().signal);assert.equal(bootstrap.serverNowMs,NOW+f.elapsed);assert.equal(await ledger(),null);
        const result=await run();assert.ok(['control','idle'].includes(result.kind));assert.equal(f.http.length,0);assert.equal(await ledger(),null);assert.equal(f.pgCalls,0);
      }
    });
    await t.test('actual client/parser reserves before 0/1/50/51/100-ID work and keeps overflow incomplete',async()=>{
      for(const n of [0,1,50,51,100,101]){
        await setup(n);const result=await run();assert.equal(result.kind,'work');assert.equal(result.complete,n<=100);assert.equal(f.http.length,Math.ceil(Math.min(n,100)/50));
        assert.equal(await live(),Math.min(n,100));assert.equal((await ledger())?.status??0,Math.ceil(Math.min(n,100)/50));assert.equal(maxActive,n?1:0);assert.equal(f.pushes.length,n?1:0);
        assert.equal(await count('public__youtube_quota_usage'),0);assert.equal(await count('public__stream_viewer_snapshot'),0);assert.equal(f.pgCalls,0);
        assert.equal((await d1.prepare('SELECT last_successful_poll_at FROM public__channel_platform_link').first()).last_successful_poll_at,null);
        if(n===100)t.diagnostic(JSON.stringify({case:'100-id-actual-status-frame',calls:calls.length,rowsRead:metrics.reduce((a,m)=>a+m.rows_read,0),rowsWritten:metrics.reduce((a,m)=>a+m.rows_written,0),responseBytes,providerRequests:f.http.length}));
      }
    });
    await t.test('two actual frame callers cannot duplicate the claim or charge',async()=>{
      await setup();const result=await Promise.all([run(),run()]);assert.equal(result.filter(r=>r.kind==='work').length,1);assert.equal(f.http.length,1);assert.equal((await ledger()).status,1);assert.equal(await count('public__notification_outbox'),1);
    });
    await t.test('lost or late native claim retains its debit and returns no dispatch authority',async()=>{
      for(const kind of ['lost','late']){
        await setup();if(kind==='lost')lost='claim';else late='claim';await assert.rejects(run(),/acknowledgement|exceeded/);
        assert.equal(f.http.length,0);assert.equal((await ledger()).status,1);assert.equal(calls.length,1);assert.equal(await live(),0);
      }
    });
    await t.test('lost apply keeps committed state and pending health until a later committed roster resolves it',async()=>{
      await setup();lost='apply';await assert.rejects(run(),/acknowledgement/);assert.equal(await live(),1);assert.equal(runtime.youtubeStatusHealth().pendingApplications,1);assert.equal(runtime.youtubeStatusHealth().degraded,true);assert.equal(calls.length,2);
      lost=null;await advance(30000);const result=await run();assert.equal(result.complete,true);assert.equal(runtime.youtubeStatusHealth().pendingApplications,0);assert.equal(calls.filter(c=>c.stage==='apply').length,1);assert.equal(await count('public__notification_outbox'),1);assert.equal((await ledger()).status,2);
    });
    await t.test('failed second chunk and malformed identity never fabricate complete coverage or refund prepaid attempts',async()=>{
      await setup(51);requestHook=async()=>f.http.length===2?new Response('fixture upstream failure',{status:503}):undefined;
      const result=await run();assert.equal(result.complete,false);assert.equal(f.http.length,2);assert.equal((await ledger()).status,2);assert.equal(await live(),50);assert.equal(runtime.youtubeStatusHealth().unobserved,1);
      await setup();requestHook=async ids=>Response.json({items:ids.map(v=>({id:v,snippet:{channelId:'wrong-owner'},status:{privacyStatus:'public',embeddable:true},liveStreamingDetails:{actualStartTime:'2026-09-28T14:29:00Z'}}))});
      assert.equal((await run()).complete,false);assert.equal(await live(),0);assert.equal(calls.filter(c=>c.stage==='apply').length,0);
    });
    await t.test('current omission health distinguishes definitive absence from malformed evidence on actual native frames',async()=>{
      for(const malformed of [false,true]){
        await setup(1,'fallback');requestHook=async ids=>Response.json({items:malformed?ids.map(v=>({id:v,snippet:{channelId:'unjudgeable-owner'},status:{privacyStatus:'public',embeddable:true}})):[]});
        for(let i=0;i<4;i++){if(i)await advance(300000);assert.equal((await run()).complete,false);}
        const health=runtime.youtubeStatusHealth();assert.equal(health.settledOmissions,malformed?0:1);assert.equal(health.degraded,malformed);assert.equal(health.failures,1);
        assert.equal(await live(),0);assert.equal(calls.filter(c=>c.stage==='apply').length,0);assert.equal((await ledger()).status,4);assert.equal(f.http.length,4);assert.equal(f.pgCalls,0);
        if(!malformed){f.offset=-3600000;await advance(310001);assert.equal(runtime.youtubeStatusHealth().degraded,true);}
      }
    });
    await t.test('generation drift and final commit expiry cannot acknowledge a transition',async()=>{
      await setup();requestHook=async()=>{await d1.prepare('UPDATE public__youtube_status_control SET generation=7').run();};
      assert.equal((await run()).complete,false);assert.equal(await live(),0);assert.equal(runtime.youtubeStatusHealth().pendingApplications,1);
      await setup();expire='apply';await assert.rejects(run(),/expired/);assert.equal(await live(),0);assert.equal(await count('public__stream_status_history'),0);assert.equal(await count('public__notification_outbox'),0);assert.equal(calls.length,2);
    });
    await t.test('a contained provider overrun retires the remaining prepaid request without a burst',async()=>{
      await setup(51);requestHook=async()=>{await advance(8100);return Response.json({items:[]});};const result=await run();
      assert.equal(result.complete,false);assert.equal(f.http.length,1);assert.equal((await ledger()).status,2);assert.equal(await live(),0);assert.equal(runtime.youtubeTransportHealth(),null);
    });
    await t.test('pre-aborted frames do not query either database or dispatch HTTP',async()=>{
      await setup();const ac=new AbortController();ac.abort(Error('fixture shutdown'));await assert.rejects(run(ac.signal),/shutdown/);assert.equal(calls.length,0);assert.equal(f.http.length,0);assert.equal(f.pgCalls,0);
    });
    await t.test('actual native loop maps database time across wall offsets and rotates keys without catch-up',async()=>{
      for(const offset of [-120000,120000]){
        await setup();f.offset=offset;const ac=new AbortController();deps.wait=async(ms,signal)=>{if(f.http.length>=3){ac.abort();throw Error('fixture done');}signal.throwIfAborted();assert.ok(ms>=0);await advance(ms);};
        await runtime.runYouTubeStatusLoop(ac.signal,deps);assert.equal(f.http.length,3);assert.deepEqual(f.http.map(r=>r.key),['fixture-key001','fixture-key002','fixture-key001']);
        assert.equal(calls.filter(c=>c.stage==='claim'&&c.command.expectedFrame===null).length,1);assert.equal((await ledger()).status,3);assert.equal(f.pgCalls,0);assert.equal(runtime.youtubeStatusHealth().failures,0);
        assert.ok(f.http.slice(1).every((r,i)=>r.at-f.http[i].at>=30000));
      }
    });
    await t.test('fallback native loop keeps the five-minute cadence',async()=>{
      await setup(1,'fallback');const ac=new AbortController();let waits=0;deps.wait=async(ms,signal)=>{if(f.http.length>=2||waits++>25){ac.abort();throw Error('fixture done');}signal.throwIfAborted();await advance(ms);};
      await runtime.runYouTubeStatusLoop(ac.signal,deps);assert.equal(f.http.length,2);assert.equal(f.http[1].at-f.http[0].at,300000);assert.equal((await ledger()).status,2);assert.equal(f.pgCalls,0);
    });
    await t.test('actual maintenance command propagates reconciliation authority and acknowledges the same bounded frame',async()=>{
      await setup(100,'maintenance');await runtime.runYouTubeStatusReconciliation({signal:new AbortController().signal},deps);
      assert.deepEqual(calls.map(c=>c.stage),['claim','claim','apply','complete']);assert.ok(calls.filter(c=>c.stage==='claim').every(c=>c.command.reconcile===true));
      assert.equal(f.http.length,2);assert.equal((await ledger()).status,2);assert.equal(await live(),100);
      const control=await d1.prepare('SELECT mode,generation,reconciled_generation FROM public__youtube_status_control').first();assert.deepEqual(control,{mode:'maintenance',generation:6,reconciled_generation:6});assert.equal(f.pgCalls,0);
    });
    await t.test('overflow, missing provider evidence and expired completion leave maintenance unreconciled',async()=>{
      for(const kind of ['overflow','missing','expired']){
        await setup(kind==='overflow'?101:1,'maintenance');if(kind==='missing')requestHook=async()=>Response.json({items:[]});if(kind==='expired')expire='complete';
        await assert.rejects(runtime.runYouTubeStatusReconciliation({signal:new AbortController().signal},deps),/incomplete|expired/);
        assert.equal((await d1.prepare('SELECT reconciled_generation FROM public__youtube_status_control').first()).reconciled_generation,null);
        assert.equal(calls.filter(c=>c.stage==='complete').length,kind==='expired'?1:0);assert.equal(f.pgCalls,0);
      }
    });
  }finally{await mf?.dispose();delete globalThis.__d1StatusRuntime;rmSync(dir,{recursive:true,force:true});}
});
