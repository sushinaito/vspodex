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
const owner='UC'+'1'.repeat(22),video='v0000000010';
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const waitFor=async(predicate,label)=>{
  const end=Date.now()+8000;
  while(!await predicate()){
    if(Date.now()>end)throw Error('Timed out waiting for '+label);
    await new Promise(r=>setTimeout(r,2));
  }
};
const classification={streamType:'gameplay',game:{canonicalName:null,confidence:0.5},eventName:null,collaborators:[],overallConfidence:0.9,reasoning:'offline loop'};
const success=()=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify(classification)}]},finishReason:'STOP'}]});

test('actual runPoll owns all native lanes, budgets and shutdown',async t=>{
  const f=globalThis.__nativePollLoop={now:NOW,elapsed:0,enabled:'true',live:'1',pg:0,logs:[],pushes:[],requests:[],waits:[],fetch:null,sleep:null,active:0,httpActive:0};
  const dir=mkdtempSync(tmpdir()+'/d1-poll-loop-');
  // Since the 2026-11-21 Claude switch the classify tick reads its keys from the process.env object
  // (classifierKeys), which the build's define does not rewrite. Without a key at run time it logs
  // "no API key" and never classifies, so the run gets the fixture key ("primary" is a Gemini-style
  // model name) and the caller's keys are put back afterwards.
  const savedKeys={GEMINI_API_KEY:process.env.GEMINI_API_KEY,CLAUDE_API_KEY:process.env.CLAUDE_API_KEY};
  process.env.GEMINI_API_KEY='fixture-key';delete process.env.CLAUDE_API_KEY;
  let mf,r,runtime,serial=0,handles=[];
  const releases=[];
  try{
    const exports=[
      "export {createD1PollRuntime} from './apps/worker/src/lib/d1-poll-runtime.ts';",
      "export {runPoll} from './apps/worker/src/cli/poll.ts';",
      "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';"
    ].join('\n');
    const code=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:exports},bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
      define:{
        'process.env.STREAM_CLASSIFY_ENABLED':'globalThis.__nativePollLoop.enabled',
        'process.env.EXTERNAL_LIVE_PAGES_ENABLED':'globalThis.__nativePollLoop.live',
        'process.env.GEMINI_API_KEY':'"fixture-key"',
        'process.env.YOUTUBE_API_KEYS':'"fixture-key001"',
        'process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"',
        'process.env.STREAM_CLASSIFY_MODEL':'"primary"',
        'process.env.STREAM_CLASSIFY_FALLBACK_MODEL':'"fallback"',
        'process.env.POLL_BATCH_SIZE':'"20"',
        'process.env.POLL_TICK_MS':'"5000"',
        'process.env.POLL_LEASES_ENABLED':'"0"',
        'process.env.STREAM_CLASSIFY_PER_TICK':'"5"',
        'process.env.STREAM_SWEEP_INTERVAL_MS':'"180000"',
        'process.env.STALE_SCHEDULED_SWEEP_MS':'"900000"',
        'process.env.STREAMS_STATS_PUSH_FLOOR_MS':'"300000"'
      },
      banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__nativePollLoop.now]));}static now(){return globalThis.__nativePollLoop.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const performance={now:()=>globalThis.__nativePollLoop.elapsed};const fetch=(...a)=>globalThis.__nativePollLoop.fetch(...a);"},
      plugins:[{name:'offline-poll-loop',setup(b){
        b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'offline'}:undefined);
        b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'offline'}:undefined);
        b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')?{path:'revalidate',namespace:'offline'}:undefined);
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='db'
          ?"export function db(){globalThis.__nativePollLoop.pg++;throw Error('PostgreSQL fallback forbidden');}export async function closeDb(){}"
          :a.path==='revalidate'
          ?"export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(tags){globalThis.__nativePollLoop.pushes.push(tags);}"
          :"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__nativePollLoop.logs.push({k,a})]));export const sleep=(ms,signal)=>globalThis.__nativePollLoop.sleep(ms,signal);"}));
      }}]
    });
    writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'poll-loop',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'poll-loop-local'}}]}),telemetry:{enabled:false}});
    const d1=await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(stamp TEXT,ms INTEGER)').run();
    await d1.prepare('INSERT INTO fixture_clock VALUES(?,?)').bind(stamp(NOW),NOW).run();
    const clock=sql=>sql.replaceAll(INGEST_CLOCK_SQL,'(SELECT stamp FROM fixture_clock)').replaceAll(YOUTUBE_CLOCK_MS,'(SELECT ms FROM fixture_clock)');
    for(const item of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(item.sql.startsWith('CREATE TABLE')?item.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(NOW)):clock(item.sql)).run();
    let calls=0,bytes=0,reads=0,writes=0,queries=[],before=null,after=null,provider=null,counts={},methodActive=0,viewerCount=42;
    const record=value=>{bytes+=Buffer.byteLength(JSON.stringify(value));for(const row of Array.isArray(value)?value:[value]){reads+=row.meta?.rows_read??0;writes+=row.meta?.rows_written??0;}};
    const execute=async(sql,params,operation)=>{
      calls++;queries.push(sql);f.active++;
      try{await before?.(sql,params);const out=await operation();record(out);await after?.(sql,params);return out;}
      finally{f.active--;}
    };
    const binding={
      prepare:sql=>{
        let native=clock(sql);
        native=native.replace('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)','INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll,created_at)').replace('SELECT ?,?,?,?,?','SELECT ?,?,?,?,?,(SELECT stamp FROM fixture_clock)');
        native=native.replace('INSERT INTO app_youtube_status_write(id,request) VALUES(1,?)','INSERT INTO app_youtube_status_write(id,request,now_ms) VALUES(1,?,(SELECT ms FROM fixture_clock))');
        const wrap=(s,params=[])=>({
          __raw:s,sql,params,
          bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v),v);},
          all:()=>execute(sql,params,()=>s.all()),
          run:()=>execute(sql,params,()=>s.run()),
          raw:async()=>{const out=await execute(sql,params,()=>s.all());return out.results.map(Object.values);}
        });
        return wrap(d1.prepare(native));
      },
      batch:statements=>execute(statements.map(s=>s.sql).join('\n'),statements[0]?.params,()=>d1.batch(statements.map(s=>s.__raw)))
    };
    const insert=async(table,values)=>{
      const keys=Object.keys(values),source=catalog.tables.find(t=>t.schema==='public'&&t.name===table);
      const args=Object.entries(values).map(([key,value])=>{const type=source.columns.find(c=>c.name===key).type;return typeof value==='boolean'?Number(value):value!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(value):value;});
      await d1.prepare('INSERT INTO public__'+table+'('+keys.join(',')+')VALUES('+keys.map(()=>'?')+')').bind(...args).run();
    };
    const table=async name=>(await d1.prepare('SELECT * FROM public__'+name+' ORDER BY 1').all()).results;
    const count=async name=>d1.prepare('SELECT count(*) AS n FROM public__'+name).first('n');
    const channel=(n,over={})=>insert('channel',{id:id(n),slug:'talent'+n,display_name:'Talent '+n,primary_platform:'youtube',review_status:'approved',...over});
    const stream=(n,host=1,over={})=>insert('stream',{id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:n===10?video:'v'+String(n).padStart(10,'0'),title:'ordinary',status:'live',created_at:stamp(f.now-n*1000),actual_start_at:stamp(f.now-H),...over});
    const clockAt=async ms=>{f.now=ms;f.elapsed=ms-NOW;await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(stamp(ms),ms).run();};
    const park=(lane,ms,signal)=>new Promise((resolve,reject)=>{
      const entry={lane,ms,signal,done:false,finish:null};
      const finish=aborted=>{if(entry.done)return;entry.done=true;signal?.removeEventListener('abort',abort);if(aborted&&lane==='status')reject(signal.reason);else resolve();};
      const abort=()=>finish(true);entry.finish=()=>finish(false);f.waits.push(entry);
      if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
    });
    const instrument=(store,name,key)=>{
      const original=store[name].bind(store);
      store[name]=async(...args)=>{counts[key]=(counts[key]??0)+1;methodActive++;try{return await original(...args);}finally{methodActive--;}};
    };
    const settle=async()=>{
      let quiet=0;
      await waitFor(async()=>{await new Promise(r=>setTimeout(r,2));if(!f.active&&!f.httpActive&&!methodActive)quiet++;else quiet=0;return quiet>=3;},'local operations to settle');
    };
    const reset=async()=>{
      for(const h of handles)h.ctrl.abort();for(const release of releases.splice(0))release();
      await Promise.all(handles.map(h=>h.result));handles=[];
      await runtime?.quota.drain();before=after=provider=null;
      for(const name of ['websub_event','stream_event_stream','stream_classification','stream_classify_block','stream_collaborator','stream_status_history','stream_viewer_snapshot','notification_outbox','external_streamer_live_state','external_stream','external_streamer','stream','stream_event','channel_platform_link','channel','llm_model_exhaustion','llm_request_budget','external_live_control','external_refresh_viewer_budget','external_twitch_archive_budget','youtube_live_refresh_budget','youtube_status_control','youtube_status_frame','youtube_admission_day','youtube_quota_usage'])await d1.prepare('DELETE FROM public__'+name).run();
      for(const name of ['app_classify_operation','app_ingest_operation'])await d1.prepare('DELETE FROM '+name).run();
      await clockAt(NOW);f.enabled='true';f.live='1';f.pg=f.active=f.httpActive=0;f.logs=[];f.pushes=[];f.requests=[];f.waits=[];counts={};methodActive=0;viewerCount=42;
      r=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);
      runtime=r.createD1PollRuntime(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
      runtime.status.wait=(ms,signal)=>park('status',ms,signal);
      f.sleep=(ms,signal)=>park('main',ms,signal);
      instrument(runtime.classifier,'candidates','classify');
      instrument(runtime.classifier,'linkReverseMentions','mentions');
      instrument(runtime.classifier,'sweepCollabOverlapEvents','maintenance');
      instrument(runtime.repair,'retire','repair');
      await channel(1);
      await insert('youtube_status_control',{id:true,mode:'legacy',generation:6,strict_since:'2026-09-28',entered_at:stamp(NOW)});
      await insert('youtube_status_frame',{id:true,last_frame:-1,cursor_video:''});
      await insert('youtube_admission_day',{usage_date:'2026-09-28',ordinary:0,status:0,search:0});
      await insert('external_live_control',{id:true,enabled:true,twitch_day:'2026-09-28',twitch_requests:0});
      f.fetch=async(url,options={})=>{
        options.signal?.throwIfAborted();const u=new URL(url);f.requests.push(u);f.httpActive++;
        try{
          const response=await provider?.(u,options);if(response)return response;
          if(u.hostname==='generativelanguage.googleapis.com')return success();
          assert.equal(u.hostname,'www.googleapis.com');
          if(u.pathname.endsWith('/channels'))return Response.json({items:[{id:owner,snippet:{title:'Talent 1',description:'fixture'},contentDetails:{relatedPlaylists:{uploads:'UU'+owner.slice(2)}}}]});
          if(u.pathname.endsWith('/playlistItems'))return Response.json({items:[{contentDetails:{videoId:video}}]});
          if(u.pathname.endsWith('/videos'))return Response.json({items:(u.searchParams.get('id')??'').split(',').map(v=>({id:v,snippet:{channelId:owner,title:'ordinary',description:'fixture',liveBroadcastContent:'live',publishedAt:new Date(NOW-H).toISOString()},status:{privacyStatus:'public',uploadStatus:'processed',embeddable:true},liveStreamingDetails:{actualStartTime:new Date(NOW-H).toISOString(),concurrentViewers:String(viewerCount)}}))});
          throw Error('Unexpected synthetic request '+u.pathname);
        }finally{f.httpActive--;}
      };
      calls=bytes=reads=writes=0;queries=[];
    };
    const start=(options={})=>{
      const ctrl=new AbortController(),handle={ctrl,done:false,result:null};
      handle.result=r.runPoll({signal:ctrl.signal,runtime,...options}).then(()=>{handle.done=true;return {};},error=>{handle.done=true;return {error};});
      handles.push(handle);return handle;
    };
    const waiting=(lane='main')=>f.waits.find(w=>w.lane===lane&&!w.done);
    const cycle=async()=>{await waitFor(()=>waiting(),'main loop sleep');await settle();};
    const step=async(ms=5000)=>{const next=waiting();assert.ok(next);await clockAt(f.now+ms);next.finish();await cycle();};
    const stop=async handle=>{handle.ctrl.abort();const result=await handle.result;if(result.error)throw result.error;assert.equal(handle.done,true);};
    const seedLink=()=>insert('channel_platform_link',{id:id(101),channel_id:id(1),platform:'youtube',platform_channel_id:owner,poll_interval_seconds:60});

    await t.test('factory and canceled startup are inert; incomplete/native legacy configuration rejects before SQL',async()=>{
      await reset();assert.equal(calls,0);
      assert.throws(()=>r.createD1PollRuntime(binding,{textProfile:'bad'}),/profile/i);
      const abort=new AbortController();abort.abort();await r.runPoll({signal:abort.signal,runtime});
      await assert.rejects(r.runPoll({signal:new AbortController().signal,runtime:{...runtime,classifier:undefined}}),/complete native|incomplete/i);
      f.live='0';await assert.rejects(r.runPoll({signal:new AbortController().signal,runtime}),/permanent live/i);
      assert.equal(calls+f.pg+f.requests.length,0);
    });
    await t.test('one actual loop drains WebSub, installs admission, polls, classifies and repairs entirely in D1',async()=>{
      await reset();await seedLink();await insert('websub_event',{id:id(400),platform:'youtube',platform_channel_id:owner,platform_video_id:video,received_at:stamp(NOW)});
      const handle=start();await cycle();await waitFor(async()=>await count('stream_classification')===1,'persisted classification');await settle();
      assert.equal((await table('websub_event'))[0].processed_at,stamp(NOW));
      assert.equal((await table('stream'))[0].status,'live');assert.equal((await table('channel_platform_link'))[0].poll_lease_owner,null);
      assert.equal(counts.classify,1);assert.equal(counts.mentions,1);assert.equal(counts.maintenance,1);assert.equal(counts.repair,1);
      const ledger=(await table('youtube_admission_day'))[0];assert.equal(ledger.ordinary,3);assert.equal(f.requests.filter(u=>u.hostname==='www.googleapis.com').length,3);
      assert.equal(f.requests.filter(u=>u.hostname==='generativelanguage.googleapis.com').length,1);assert.equal(f.pg,0);assert.ok(f.pushes.length>=1);
      await stop(handle);assert.ok(f.waits.every(w=>w.done));
      t.diagnostic(JSON.stringify({case:'one-complete-native-loop',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,providerRequests:f.requests.length}));
    });
    await t.test('existing empty classifier, mention, maintenance and scheduled-repair cadences remain bounded',async()=>{
      await reset();const handle=start();await cycle();
      assert.deepEqual(counts,{classify:1,mentions:1,maintenance:1,repair:1});
      for(let n=0;n<11;n++)await step();
      assert.equal(counts.classify,1);assert.equal(counts.mentions,2);assert.equal(counts.maintenance,1);assert.equal(counts.repair,1);
      await step();assert.equal(counts.classify,2);assert.equal(counts.mentions,3);
      await step(120000);assert.equal(counts.classify,3);assert.equal(counts.maintenance,2);assert.equal(counts.repair,1);
      await step(720000);assert.equal(counts.repair,2);assert.equal(f.requests.length,0);assert.equal(f.pg,0);await stop(handle);
    });
    await t.test('model latency does not block full-loop ticks or independent mention maintenance',async()=>{
      await reset();await channel(2);await stream(10);await stream(11,2,{title:'with talent1'});
      const entered=deferred();
      provider=async(u,options)=>{
        if(u.hostname!=='generativelanguage.googleapis.com')return;
        entered.resolve();return new Promise((_,reject)=>{if(options.signal.aborted)reject(options.signal.reason);else options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});});
      };
      const handle=start();await entered.promise;await waitFor(()=>waiting(),'model-stalled main loop');
      await waitFor(async()=>await count('stream_collaborator')===2,'independent reciprocal mentions');
      for(let n=0;n<6;n++){const w=waiting();await clockAt(f.now+5000);w.finish();await waitFor(()=>waiting(),'next independent tick');}
      await waitFor(()=>counts.mentions===2,'second mention tick');
      assert.equal(counts.classify,1);assert.equal(f.requests.length,1);assert.equal(f.pg,0);
      await stop(handle);assert.equal(f.requests.length,1);
    });
    await t.test('a committed full poll wakes the same native classifier after its empty backoff',async()=>{
      await reset();const handle=start();await cycle();assert.equal(counts.classify,1);
      await seedLink();await step();await waitFor(async()=>await count('stream_classification')===1,'classification after committed poll wake');
      assert.equal(counts.classify,2);assert.equal(f.pg,0);await stop(handle);
    });
    await t.test('pending mention/event and repair work is joined before normal shutdown',async()=>{
      for(const lane of ['mentions','maintenance','repair']){
        await reset();const gate=deferred(),entered=deferred();releases.push(gate.resolve);
        const store=lane==='repair'?runtime.repair:runtime.classifier,name=lane==='repair'?'retire':lane==='mentions'?'linkReverseMentions':'sweepCollabOverlapEvents';
        const original=store[name].bind(store);
        store[name]=async(...args)=>{entered.resolve();await gate.promise;return original(...args);};
        const handle=start();await entered.promise;handle.ctrl.abort();
        await new Promise(setImmediate);assert.equal(handle.done,false,lane);
        gate.resolve();await stop(handle);const final=calls;await new Promise(setImmediate);assert.equal(calls,final);assert.equal(f.pg,0);
      }
    });
    await t.test('failed background work is joined and logged once without shutdown replay',async()=>{
      await reset();let attempts=0;const gate=deferred(),entered=deferred();releases.push(gate.resolve);
      runtime.classifier.sweepCollabOverlapEvents=async()=>{attempts++;entered.resolve();await gate.promise;throw Error('lost native maintenance receipt');};
      const handle=start();await entered.promise;handle.ctrl.abort();gate.resolve();await stop(handle);
      assert.equal(attempts,1);assert.equal(f.logs.filter(e=>JSON.stringify(e).includes('lost native maintenance receipt')).length,1);assert.equal(f.pg,0);
    });
    await t.test('exceptional exit aborts the owned status loop even when parent signal is live',async()=>{
      await reset();const handle=start({observer:{tickStarted(){},phaseChanged(){},tickFinished(){throw Error('fixture observer failed');}}});
      const result=await handle.result;assert.match(String(result.error),/observer failed/);assert.equal(handle.ctrl.signal.aborted,false);
      assert.ok(f.waits.every(w=>w.done));assert.equal(f.pg,0);
    });
    await t.test('status frames keep running during a slow full snapshot',async()=>{
      await reset();f.enabled='false';await seedLink();await stream(10,1,{status:'scheduled',actual_start_at:null,scheduled_start_at:stamp(NOW)});
      await d1.prepare("UPDATE public__youtube_status_control SET mode='fast'").run();
      const entered=deferred();provider=async(u,options)=>{
        if(!u.pathname.endsWith('/channels'))return;
        entered.resolve();return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
      };
      const handle=start();await entered.promise;await waitFor(()=>waiting('status'),'native status frame wait');
      const statusWait=waiting('status');await clockAt(f.now+Math.max(0,statusWait.ms));statusWait.finish();
      await waitFor(async()=>(await table('stream'))[0].status==='live','independent status transition');
      assert.ok((await table('youtube_admission_day'))[0].status>=1);assert.equal(f.pg,0);await stop(handle);
    });
    await t.test('visible changes wake cache immediately while stats-only pushes retain the five-minute floor',async()=>{
      await reset();f.enabled='false';await seedLink();const handle=start();await cycle();assert.equal(f.pushes.length,1);
      viewerCount=45;await step(65000);assert.equal((await table('stream'))[0].concurrent_viewers,45);assert.equal(f.pushes.length,1);
      viewerCount=48;await step(240000);assert.equal(f.pushes.length,2);assert.equal(f.pg,0);await stop(handle);
    });
    // Worker request cadence (R2): channel metadata at most every six hours per link.
    await t.test('a second poll within six hours skips channels.list: two more requests and two more admissions',async()=>{
      await reset();f.enabled='false';await seedLink();const handle=start();await cycle();
      const google=()=>f.requests.filter(u=>u.hostname==='www.googleapis.com').map(u=>u.pathname.split('/').pop());
      assert.deepEqual(google(),['channels','playlistItems','videos']);assert.equal((await table('youtube_admission_day'))[0].ordinary,3);
      await step(65000);
      assert.deepEqual(google().slice(3),['playlistItems','videos']);assert.equal((await table('youtube_admission_day'))[0].ordinary,5);
      const link=(await table('channel_platform_link'))[0];assert.equal(link.last_successful_poll_at,stamp(f.now));assert.equal(link.poll_lease_owner,null);
      assert.equal((await table('stream'))[0].status,'live');assert.equal((await table('channel'))[0].description,'fixture');assert.equal(f.pg,0);await stop(handle);
    });
    // Worker request budget (R4): one prelude batch per native tick replaces the
    // separate WebSub drain, quota read and selection.
    await t.test('one prelude request per tick: an empty tick sends 1 request, a polling tick 1 + claim + admissions + apply',async()=>{
      await reset();f.enabled='false';const handle=start();await cycle();
      const kind=q=>q.includes('platform_due')?'prelude':q.includes('SET poll_lease_owner=?')?'claim':q.includes('app_youtube_admission')?'admission'
        :q.includes('app_ingest_operation')?'apply':q.includes('public__youtube_quota_usage')?'accounting':'other: '+q.slice(0,120);
      const tick=async ms=>{
        const from=queries.length,google=f.requests.length;await step(ms);
        const kinds={};for(const q of queries.slice(from))kinds[kind(q)]=(kinds[kind(q)]??0)+1;
        return {kinds,google:f.requests.length-google};
      };
      // Seven empty ticks cross the 30 s quota cache: still one request each.
      for(let n=0;n<7;n++)assert.deepEqual(await tick(5000),{kinds:{prelude:1},google:0});
      await seedLink();
      assert.deepEqual(await tick(5000),{kinds:{prelude:1,claim:1,admission:3,apply:1},google:3});
      assert.deepEqual(await tick(65000),{kinds:{prelude:1,claim:1,admission:2,apply:1},google:2});
      assert.equal((await table('youtube_admission_day'))[0].ordinary,5);assert.equal((await table('stream'))[0].status,'live');
      assert.equal(f.pg,0);await stop(handle);
    });
    await t.test('lost native admission cannot send a provider request or invoke PostgreSQL',async()=>{
      await reset();f.enabled='false';await seedLink();
      after=async(sql,params)=>{if(sql.includes('INSERT INTO app_youtube_admission')&&JSON.parse(params[0]).operation!=='status')throw Error('lost native admission');};
      const handle=start();await cycle();assert.equal(f.requests.length,0);assert.equal(f.pg,0);
      assert.ok((await table('youtube_admission_day'))[0].ordinary>0);await stop(handle);
    });
    await t.test('the unchanged default entrypoint still selects PostgreSQL explicitly',async()=>{
      await reset();f.enabled='false';const ctrl=new AbortController();
      const handle=start({signal:ctrl.signal,runtime:undefined,observer:{tickStarted(){},phaseChanged(){},tickFinished(){ctrl.abort();}}});
      const result=await handle.result;assert.equal(result.error,undefined);assert.ok(f.pg>0);assert.equal(calls,0);
    });
  }finally{
    try{
      for(const handle of handles)handle.ctrl.abort();for(const release of releases)release();
      await Promise.allSettled(handles.map(h=>h.result));await runtime?.quota.drain();await mf?.dispose();
      rmSync(dir,{recursive:true,force:true});
    }finally{
      // Restored even when a teardown step throws (GPT Pro round 1 of #1683).
      for(const [key,value] of Object.entries(savedKeys)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    }
  }
});
