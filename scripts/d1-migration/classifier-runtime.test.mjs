import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const NOW=Date.parse('2026-09-28T14:30:00Z'),M=60000,H=60*M;
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const base={streamType:'gameplay',game:{canonicalName:null,confidence:0.5},eventName:null,collaborators:[],overallConfidence:0.9,reasoning:'offline integration'};
const success=value=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify(value??base)}]},finishReason:'STOP'}]});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

test('complete classifier and independent maintenance run on native D1 without PostgreSQL fallback',async t=>{
  const f=globalThis.__classifierRuntime={now:NOW,enabled:'true',live:'1',key:'fixture-key',pg:0,logs:[],fetch:null,requests:[],delay:0};
  const dir=mkdtempSync(tmpdir()+'/d1-classifier-runtime-');
  let mf,quota,store,r,serial=0;
  try{
    const exports=[
      "export {createD1ClassifierRuntime} from './apps/worker/src/lib/classify/d1-runtime.ts';",
      "export {classifyStreamsTick,refreshCollaboratorMaintenance} from './apps/worker/src/lib/classify/tick.ts';",
      "export {createClassifierDispatch} from './apps/worker/src/lib/classify/dispatch.ts';",
      "export {linkReverseMentions} from './apps/worker/src/lib/link-reverse-mentions.ts';",
      "export {drainExternalLive} from './apps/worker/src/lib/external-live-drain.ts';",
      "export {createD1WorkerQuotaRuntime} from './apps/worker/src/lib/d1-youtube-quota-runtime.ts';",
      "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';",
      "import {twitchAdapter,TwitchAdapter} from '@tsukimi/platform';",
      "export function adapters(){const tw=new TwitchAdapter({clientId:'fixture-id',clientSecret:'fixture-secret',fetch:(...a)=>globalThis.__classifierRuntime.fetch(...a)});for(const method of ['fetchLiveByAccounts','fetchArchivesByAccount'])twitchAdapter[method]=tw[method].bind(tw);}"
    ].join('\n');
    const code=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:exports},bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
      define:{
        'process.env.STREAM_CLASSIFY_ENABLED':'globalThis.__classifierRuntime.enabled',
        'process.env.EXTERNAL_LIVE_PAGES_ENABLED':'globalThis.__classifierRuntime.live',
        'process.env.GEMINI_API_KEY':'globalThis.__classifierRuntime.key',
        'process.env.STREAM_CLASSIFY_MODEL':'"primary"',
        'process.env.STREAM_CLASSIFY_FALLBACK_MODEL':'"fallback"',
        'process.env.STREAM_SWEEP_INTERVAL_MS':'"180000"',
        'process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"'
      },
      banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__classifierRuntime.now]));}static now(){return globalThis.__classifierRuntime.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const fetch=(...a)=>globalThis.__classifierRuntime.fetch(...a);"},
      plugins:[{name:'offline-runtime',setup(b){
        b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>a.importer.includes('/apps/worker/')?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'
          ?"export function db(){globalThis.__classifierRuntime.pg++;throw Error('PostgreSQL fallback forbidden');}"
          :"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__classifierRuntime.logs.push({k,a})]));export async function sleep(ms,signal){signal?.throwIfAborted();globalThis.__classifierRuntime.delay+=ms;}"}));
      }}]
    });
    writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'classifier-runtime',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'classifier-runtime-local'}}]}),telemetry:{enabled:false}});
    const d1=await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(stamp TEXT,ms INTEGER)').run();
    await d1.prepare('INSERT INTO fixture_clock VALUES(?,?)').bind(stamp(NOW),NOW).run();
    const clock=sql=>sql.replaceAll(INGEST_CLOCK_SQL,'(SELECT stamp FROM fixture_clock)').replaceAll(YOUTUBE_CLOCK_MS,'(SELECT ms FROM fixture_clock)');
    for(const item of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){
      const sql=item.sql.startsWith('CREATE TABLE')?item.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(NOW)):clock(item.sql);
      await d1.prepare(sql).run();
    }
    let calls=0,bytes=0,reads=0,writes=0,queries=[],before=null,after=null,provider=null;
    const record=value=>{bytes+=Buffer.byteLength(JSON.stringify(value));for(const r of Array.isArray(value)?value:[value]){reads+=r.meta?.rows_read??0;writes+=r.meta?.rows_written??0;}};
    const binding={
      prepare:sql=>{
        const wrap=(s,params=[])=>({
          __raw:s,sql,params,
          bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v),v);},
          all:async()=>{calls++;queries.push(sql);await before?.(sql,params);const out=await s.all();record(out);await after?.(sql,params);return out;},
          run:async()=>{calls++;queries.push(sql);await before?.(sql,params);const out=await s.run();record(out);await after?.(sql,params);return out;}
        });
        return wrap(d1.prepare(clock(sql)));
      },
      batch:async statements=>{
        calls++;const sql=statements.map(s=>s.sql).join('\n');queries.push(sql);
        await before?.(sql,statements[0]?.params);
        const out=await d1.batch(statements.map(s=>s.__raw));record(out);
        await after?.(sql,statements[0]?.params);return out;
      }
    };
    const insert=async(table,values)=>{
      const keys=Object.keys(values),source=catalog.tables.find(t=>t.schema==='public'&&t.name===table);
      const args=Object.entries(values).map(([key,value])=>{const type=source.columns.find(c=>c.name===key).type;return typeof value==='boolean'?Number(value):value!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(value):value;});
      await d1.prepare('INSERT INTO public__'+table+'('+keys.join(',')+')VALUES('+keys.map(()=>'?')+')').bind(...args).run();
    };
    const channel=(n,over={})=>insert('channel',{id:id(n),slug:'talent'+n,display_name:'Talent '+n,primary_platform:'youtube',review_status:'approved',...over});
    const stream=(n,host=1,over={})=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title:'ordinary',status:'live',created_at:stamp(f.now-n*1000),actual_start_at:stamp(f.now-H),...over});
    const external=(n,over={})=>insert('external_streamer',{id:id(n),raw_name:'External '+n,platform:'twitch',platform_handle:'partner'+n,platform_channel_id:String(1000+n),review_status:'approved',...over});
    const chip=(s,n,over={})=>insert('stream_collaborator',{stream_id:id(s),raw_name:'External '+n,external_streamer_id:id(n),source:'llm',review_status:'approved',confidence:1,...over});
    const table=async name=>(await d1.prepare('SELECT * FROM public__'+name+' ORDER BY 1').all()).results;
    const clockAt=async ms=>{f.now=ms;await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(stamp(ms),ms).run();};
    const counters=()=>{calls=bytes=reads=writes=0;queries=[];f.requests=[];f.logs=[];f.pg=0;};
    const reset=async()=>{
      await store?.drainDemandWrites();await quota?.drain();before=after=provider=null;
      for(const n of ['stream_event_stream','stream_classification','stream_classify_block','stream_collaborator','external_streamer_live_state','external_stream','external_streamer','stream','stream_event','channel_platform_link','channel','llm_model_exhaustion','llm_request_budget','external_live_control','external_refresh_viewer_budget','external_twitch_archive_budget','youtube_live_refresh_budget','youtube_status_control','youtube_admission_day','youtube_quota_usage'])await d1.prepare('DELETE FROM public__'+n).run();
      await d1.prepare('DELETE FROM app_classify_operation').run();
      f.enabled='true';f.live='1';f.key='fixture-key';f.delay=0;await clockAt(NOW);
      r=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);
      quota=r.createD1WorkerQuotaRuntime(binding,60000);
      store=r.createD1ClassifierRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,quota});
      await channel(1);
      await insert('external_live_control',{id:true,enabled:true,twitch_day:'2026-09-28',twitch_requests:0});
      await insert('youtube_status_control',{id:true,mode:'fast',strict_since:'2026-09-28',generation:3});
      await insert('youtube_admission_day',{usage_date:'2026-09-28',ordinary:0,status:0,search:0});
      f.fetch=async(url,options={})=>{
        options.signal?.throwIfAborted();const u=new URL(url);f.requests.push(u);
        if(provider)return provider(u,options);
        if(u.hostname==='generativelanguage.googleapis.com')return success();
        throw Error('Unexpected offline HTTP '+u.hostname+u.pathname);
      };
      r.adapters();counters();
    };
    // classifierKeys() reads keys through a process.env parameter, which the
    // GEMINI_API_KEY define cannot reach: mirror the fixture key into the real env.
    const tick=(options={})=>{process.env.GEMINI_API_KEY=f.key;delete process.env.CLAUDE_API_KEY;return r.classifyStreamsTick({storage:store,maintenanceExternallyOwned:true,...options});};
    const demandCalls=()=>queries.filter(q=>q.includes('INSERT INTO app_external_live_command')).length;

    await t.test('construction and disabled/missing-key/canceled entries are inert',async()=>{
      await reset();assert.equal(calls,0);
      assert.throws(()=>r.createD1ClassifierRuntime(binding,{textProfile:'unknown',quota}),/profile/i);
      for(const mode of ['disabled','key','aborted']){
        f.enabled=mode==='disabled'?'false':'true';f.key=mode==='key'?'':'fixture-key';
        const abort=new AbortController();if(mode==='aborted')abort.abort();
        assert.equal((await tick({signal:abort.signal})).picked,0);
      }
      assert.equal(calls+f.pg+f.requests.length,0);
    });
    await t.test('unsupported native legacy mode fails before any work',async()=>{
      await reset();f.live='0';
      await assert.rejects(tick,/permanent live/i);
      await assert.rejects(r.refreshCollaboratorMaintenance(undefined,store),/permanent live/i);
      assert.equal(calls+f.pg+f.requests.length,0);
    });
    await t.test('actual selection, HTTP admission, parse and classification use D1',async()=>{
      await reset();await stream(10);
      const result=await tick();assert.equal(result.classified,1);assert.equal(result.picked,1);
      assert.equal((await table('stream_classification'))[0].model,'primary');
      assert.equal((await table('llm_request_budget'))[0].requests_reserved,1);
      assert.equal(f.requests.length,1);assert.equal(f.pg,0);
      assert.ok(calls<=15);assert.ok(bytes<32768);
      t.diagnostic(JSON.stringify({case:'one-complete-classification',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes}));
      counters();assert.equal((await tick()).picked,0);assert.equal(f.requests.length,0);assert.equal(calls,1);
    });
    await t.test('URL and LLM demand share eight slots and settle before return',async()=>{
      await reset();await stream(9,1,{status:'ended'});
      for(let n=20;n<30;n++){await external(n);await chip(9,n);}
      await stream(10,1,{description:Array.from({length:10},(_,i)=>'https://www.twitch.tv/partner'+(20+i)).join('\n')});
      provider=async()=>success({...base,collaborators:Array.from({length:10},(_,i)=>({rawName:'External '+(20+i),suggestedChannelId:null,confidence:1}))});
      const result=await tick({batch:1});assert.equal(result.classified,1);
      assert.equal(demandCalls(),8);assert.equal(f.requests.length,1);assert.equal(f.pg,0);
      assert.ok((await table('external_streamer_live_state')).length>=8);
      const beforeDrain=calls;await store.drainDemandWrites();assert.equal(calls,beforeDrain);
    });
    await t.test('native demand is drained even when a later identity read throws',async()=>{
      await reset();await external(20);await stream(10,1,{description:'https://www.twitch.tv/partner20'});
      const started=deferred(),release=deferred();let demands=0;
      before=async(sql,params)=>{
        if(sql.includes('INSERT INTO app_external_live_command')&&JSON.parse(params[1]).kind==='event'){demands++;started.resolve();await release.promise;}
        if(sql.includes('public__channel_platform_link')&&sql.includes('channel_id=?'))throw Error('fixture handles unavailable');
      };
      let done=false;
      const work=tick().then(()=>{done=true;return null;},e=>{done=true;return e;});
      await started.promise;await new Promise(setImmediate);assert.equal(done,false);
      release.resolve();const error=await work;assert.match(String(error),/handles unavailable/);
      assert.equal(demands,1);assert.equal(f.pg,0);assert.equal(f.requests.length,0);
    });
    await t.test('lost demand acknowledgement is logged and never replayed',async()=>{
      await reset();await external(20);await stream(10,1,{description:'https://www.twitch.tv/partner20'});
      after=async(sql,params)=>{if(sql.includes('INSERT INTO app_external_live_command')&&JSON.parse(params[1]).kind==='event')throw Error('lost demand receipt');};
      assert.equal((await tick()).classified,1);assert.equal(demandCalls(),1);
      assert.ok(f.logs.some(e=>JSON.stringify(e).includes('lost demand receipt')));assert.equal(f.pg,0);
    });
    await t.test('full budgets and ambiguous admission prevent HTTP without resetting debit',async()=>{
      for(const mode of ['full','lost']){
        await reset();await stream(10);
        if(mode==='full')for(const [model,cap]of [['primary',500],['fallback',1500]])await insert('llm_request_budget',{model,usage_date:'2026-09-28',requests_reserved:cap,updated_at:stamp(NOW)});
        else after=async sql=>{if(sql.includes('INSERT INTO public__llm_request_budget'))throw Error('lost admission');};
        const denied=await tick();assert.equal(denied.classified,0);assert.equal(f.requests.length,0);
        // Our ledger's daily cap is an expected deferral; an unreadable ledger is a failure.
        assert.equal(denied.skipped,1);assert.equal(denied.blocked,0);
        assert.equal(denied.deferred,mode==='full'?1:0);assert.equal(denied.deferredByFailure,mode==='full'?0:1);
        const rows=await table('llm_request_budget');assert.ok(rows.length>0);assert.ok(rows.every(v=>v.requests_reserved>0));assert.equal(f.pg,0);
      }
    });
    await t.test('a 402 billing failure pauses both models and counts as a failed deferral',async()=>{
      await reset();await stream(10);
      provider=async()=>Response.json({error:{code:402,message:'Your prepayment credits are depleted.',status:'RESOURCE_EXHAUSTED'}},{status:402});
      const first=await tick();
      assert.equal(first.classified,0);assert.equal(first.skipped,1);assert.equal(f.requests.length,2);
      assert.equal(first.deferred,0);assert.equal(first.deferredByFailure,1);assert.equal(first.blocked,0);
      // Both models stay paused: the next tick sends nothing and is still a failure, not an expected deferral.
      const second=await tick();
      assert.equal(second.skipped,1);assert.equal(f.requests.length,2);
      assert.equal(second.deferred,0);assert.equal(second.deferredByFailure,1);assert.equal(f.pg,0);
    });
    await t.test('every model exhausted for the Pacific day is an expected deferral',async()=>{
      await reset();await stream(10);
      for(const model of ['primary','fallback'])await insert('llm_model_exhaustion',{model,day:'2026-09-28',reset_at:stamp(Date.parse('2026-09-29T07:00:00Z')),marked_at:stamp(NOW)});
      const exhausted=await tick();
      assert.equal(exhausted.classified,0);assert.equal(exhausted.skipped,1);assert.equal(f.requests.length,0);
      assert.equal(exhausted.deferred,1);assert.equal(exhausted.deferredByFailure,0);assert.equal(f.pg,0);
    });
    await t.test("ledger-capped primary plus the fallback's first daily 429 is an expected deferral",async()=>{
      await reset();await stream(10);await stream(11);
      await insert('llm_request_budget',{model:'primary',usage_date:'2026-09-28',requests_reserved:500,updated_at:stamp(NOW)});
      const daily={error:{code:429,status:'RESOURCE_EXHAUSTED',message:'You exceeded your current quota',details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel'}]}]}};
      provider=async u=>{assert.ok(u.pathname.includes('/fallback:'),u.pathname);return Response.json(daily,{status:429});};
      const lane=r.createClassifierDispatch();
      let first;await lane.dispatch(async()=>(first=await tick()),error=>{throw error;});
      assert.equal(first.picked,2);assert.equal(first.classified,0);assert.equal(first.skipped,2);
      assert.equal(first.deferred,2);assert.equal(first.deferredByFailure,0);assert.equal(f.requests.length,1);
      assert.equal(lane.snapshot().consecutiveFailedTicks,0);assert.equal(lane.snapshot().deferredTicks,1);
      // No per-stream cooldown for a global cause: both streams come back, still with no HTTP.
      let second;await lane.dispatch(async()=>(second=await tick()),error=>{throw error;});
      assert.equal(second.picked,2);assert.equal(second.deferred,2);assert.equal(f.requests.length,1);
      assert.equal(lane.snapshot().consecutiveFailedTicks,0);assert.equal(lane.snapshot().deferredTicks,2);assert.equal(f.pg,0);
    });
    await t.test('fallback safety refusal is durable and excludes the next tick',async()=>{
      await reset();await stream(10);
      provider=async u=>u.pathname.includes('/primary:')?success({invalid:true}):Response.json({promptFeedback:{blockReason:'PROHIBITED_CONTENT'}});
      const refused=await tick();assert.equal(refused.skipped,1);assert.equal(refused.blocked,1);assert.equal(refused.deferred,0);assert.equal(refused.deferredByFailure,0);
      const blocks=await table('stream_classify_block');assert.equal(blocks.length,1);assert.equal(blocks[0].model,'fallback');
      counters();assert.equal((await tick()).picked,0);assert.equal(f.requests.length,0);assert.equal(f.pg,0);
    });
    await t.test('fallback success records the responding model',async()=>{
      await reset();await stream(10);
      provider=async u=>u.pathname.includes('/primary:')?success({invalid:true}):success();
      assert.equal((await tick()).classified,1);assert.equal((await table('stream_classification'))[0].model,'fallback');
      assert.equal((await table('llm_request_budget')).length,2);assert.equal(f.pg,0);
    });
    await t.test('lost classification commit is not replayed by the next tick',async()=>{
      await reset();await stream(10);
      after=async sql=>{if(sql.includes('INSERT INTO app_classify_operation'))throw Error('lost classification receipt');};
      const result=await tick();assert.equal(result.classified,0);assert.equal(result.skipped,1);
      // A failed write is this stream's own failure: neither a deferral nor a safety block.
      assert.equal(result.deferred,0);assert.equal(result.deferredByFailure,0);assert.equal(result.blocked,0);
      assert.equal((await table('stream_classification')).length,1);
      after=null;counters();assert.equal((await tick()).picked,0);assert.equal(f.requests.length,0);assert.equal(f.pg,0);
    });
    await t.test('standalone empty tick repairs mentions, external ownership suppresses duplicate sweeps',async()=>{
      await reset();await channel(2);await stream(10);await stream(11,2,{title:'with talent1'});
      for(const n of [10,11])await insert('stream_classification',{stream_id:id(n),stream_type:'gameplay',confidence:1,model:'fixture',raw_json:{}});
      const externallyOwned=await tick();assert.equal(externallyOwned.reverseMentionsLinked,0);assert.equal((await table('stream_collaborator')).length,0);
      const standalone=await tick({maintenanceExternallyOwned:false});assert.equal(standalone.picked,0);assert.equal(standalone.reverseMentionsLinked,2);
      assert.equal(f.requests.length,0);assert.equal(f.pg,0);
    });
    await t.test('independent mention/event lanes continue while the model request is pending',async()=>{
      await reset();await channel(2);await stream(10);await stream(11,2,{title:'with talent1'});
      const started=deferred(),release=deferred();provider=async()=>{started.resolve();await release.promise;return success();};
      const work=tick({batch:1});await started.promise;
      assert.equal((await r.linkReverseMentions(store)).linked,2);
      await r.refreshCollaboratorMaintenance(undefined,store);
      assert.equal((await table('stream_event_stream')).length,2);
      release.resolve();await work;assert.equal(f.pg,0);
    });
    await t.test('maintenance throttle is shared per runtime, isolated between runtimes, and abortable',async()=>{
      await reset();await r.refreshCollaboratorMaintenance(undefined,store);assert.ok(calls>0);
      const first=calls;await r.refreshCollaboratorMaintenance(undefined,store);assert.equal(calls,first);
      await clockAt(NOW+180000-1);await r.refreshCollaboratorMaintenance(undefined,store);assert.equal(calls,first);
      await clockAt(NOW+180000);await r.refreshCollaboratorMaintenance(undefined,store);assert.ok(calls>first);
      const second=calls,other=r.createD1ClassifierRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,quota});
      await r.refreshCollaboratorMaintenance(undefined,other);assert.ok(calls>second);
      const beforeAbort=calls,abort=new AbortController();abort.abort();await r.refreshCollaboratorMaintenance(abort.signal,store);assert.equal(calls,beforeAbort);assert.equal(f.pg,0);
    });
    await t.test('composed external-live runtime resolves classifier demand through the real Twitch adapter',async()=>{
      await reset();await external(20);await stream(10,1,{description:'https://www.twitch.tv/partner20'});await tick();
      f.requests=[];provider=async u=>{
        if(u.hostname==='id.twitch.tv')return Response.json({access_token:'fixture-access',expires_in:3600});
        if(u.hostname==='api.twitch.tv')return Response.json({data:u.pathname.endsWith('/streams')?[{id:'900020',user_id:'1020',user_login:'partner20',user_name:'Partner 20',title:'Partner live',type:'live',started_at:new Date(NOW-H).toISOString(),viewer_count:42,game_name:'Game',thumbnail_url:'https://fixture.invalid/{width}x{height}.jpg',language:'ja'}]:[]});
        throw Error('Unexpected offline provider '+u.hostname);
      };
      await r.drainExternalLive({database:store,signal:new AbortController().signal});
      const state=await table('external_streamer_live_state');assert.equal(state[0].state,'live');
      assert.equal((await table('external_stream'))[0].platform_video_id,'900020');
      assert.equal((await table('external_live_control'))[0].twitch_requests,4);
      assert.equal(f.requests.length,2);assert.equal(f.pg,0);
    });
    await t.test('abort after the first result stops the remaining batch',async()=>{
      await reset();await stream(10);await stream(11);
      const abort=new AbortController();provider=async()=>{abort.abort();return success();};
      await tick({signal:abort.signal});assert.equal(f.requests.length,1);assert.equal(f.pg,0);
    });
  }finally{
    await store?.drainDemandWrites();await quota?.drain();await mf?.dispose();
    rmSync(dir,{recursive:true,force:true});
  }
});
