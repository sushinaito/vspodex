// Worker request budget, poll-tick prelude (R4). One batch per native tick:
// the two WebSub drain UPDATEs, the YouTube quota read and a candidate pool.
// pickPollCandidates over that pool must equal selectPollCandidates exactly,
// the drain must equal drainStreamWebsubEvents, the quota statement must be
// readYouTubeQuotaBudget's own SQL, and a lost acknowledgement must fail the
// tick after one binding call and prime nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const MIN=60_000;
// Deterministic PRNG so a failure names its seed.
const rng=seed=>()=>{seed|=0;seed=seed+0x6D2B79F5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};

test('native poll-tick prelude equals the separate drain, quota read and selection',async t=>{
  const f=globalThis.__pollPrelude={pg:0,logs:[]};
  const dir=mkdtempSync(tmpdir()+'/d1-poll-prelude-');
  let mf;
  try{
    const code=await tools('esbuild').build({
      stdin:{resolveDir:root,contents:[
        "export {openPollTick,pickPollCandidates,selectPollCandidates,drainStreamWebsubEvents,readYouTubeQuotaBudget,createD1Db} from './packages/db/src/d1/index.ts';",
        "export {createD1PollRuntime} from './apps/worker/src/lib/d1-poll-runtime.ts';",
        "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';",
        "export {youtubeQuotaDay} from '@tsukimi/platform';",
      ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',
      nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
      define:{'process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"','process.env.STREAM_CLASSIFY_ENABLED':'"false"'},
      banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"},
      plugins:[{name:'offline-prelude',setup(b){
        b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'offline'}:undefined);
        b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'offline'}:undefined);
        b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='db'
          ?"export function db(){globalThis.__pollPrelude.pg++;throw Error('PostgreSQL fallback forbidden');}export async function closeDb(){}"
          :"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__pollPrelude.logs.push({k,a})]));export const sleep=async()=>{};"}));
      }}]
    });
    writeFileSync(dir+'/prelude.mjs',code.outputFiles[0].text);
    const r=await import(pathToFileURL(dir+'/prelude.mjs').href);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'poll-prelude',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{A:'poll-prelude-a',B:'poll-prelude-b'}}]}),telemetry:{enabled:false}});
    const A=await mf.getD1Database('A'),B=await mf.getD1Database('B');
    for(const db of [A,B])for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
    const insert=async(db,table,values)=>{
      const keys=Object.keys(values),source=catalog.tables.find(x=>x.schema==='public'&&x.name===table);
      const args=Object.entries(values).map(([key,value])=>{const type=source.columns.find(c=>c.name===key).type;return typeof value==='boolean'?Number(value):value!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(value):value;});
      await db.prepare('INSERT INTO public__'+table+'('+keys.join(',')+')VALUES('+keys.map(()=>'?')+')').bind(...args).run();
    };
    const clear=async db=>{for(const name of ['websub_event','clip_channel','channel_platform_link','channel','youtube_admission_day','youtube_quota_usage','youtube_status_control'])await db.prepare('DELETE FROM public__'+name).run();};
    const both=async fn=>{await fn(A);await fn(B);};
    // Counting binding: every binding call is one transport request in production.
    const counting=(inner,hooks={})=>{
      const s={calls:0,log:[]};
      const wrap=(st,sql,params)=>({__raw:st,sql,params,
        bind:(...v)=>wrap(st.bind(...v),sql,v),
        all:async()=>{s.calls++;s.log.push({sql,params});return st.all();},
        run:async()=>{s.calls++;s.log.push({sql,params});return st.run();},
        raw:async(...a)=>{s.calls++;s.log.push({sql,params});return st.raw(...a);},
        first:async(...a)=>{s.calls++;s.log.push({sql,params});return st.first(...a);}});
      s.binding={prepare:sql=>wrap(inner.prepare(sql),sql,[]),batch:async statements=>{
        s.calls++;s.log.push({batch:statements.map(x=>({sql:x.sql,params:x.params}))});
        const out=await inner.batch(statements.map(x=>x.__raw));await hooks.afterBatch?.(out);return out;}};
      return s;
    };
    const day=r.youtubeQuotaDay();

    await t.test('seeded property: pickPollCandidates(openPollTick) deep-equals selectPollCandidates for youtubeLimit 0..8',async()=>{
      let compared=0,pools=0,truncations=0;
      for(let seed=1;seed<=12;seed++){
        const random=rng(seed);await clear(A);
        const channels=4+Math.floor(random()*5);
        for(let c=1;c<=channels;c++)await insert(A,'channel',{id:id(c),slug:'p'+seed+'-'+c,display_name:'Talent '+c,primary_platform:'youtube',
          review_status:random()<0.85?'approved':random()<0.5?'pending':'rejected',is_active:random()<0.9});
        const links=6+Math.floor(random()*34),now=Date.now();
        for(let n=1;n<=links;n++){
          const interval=[30,60,120,300,1800][Math.floor(random()*5)];
          // Offsets are m minutes + 17 s and intervals multiples of 30 s, so no
          // link is within 13 s of its due boundary while both reads run.
          const minutes=Math.floor(random()*40);
          await insert(A,'channel_platform_link',{id:id(1000+n),channel_id:id(1+Math.floor(random()*channels)),platform:random()<0.6?'youtube':'twitch',
            platform_channel_id:'acct-'+seed+'-'+n,poll_interval_seconds:interval,
            last_polled_at:random()<0.2?null:stamp(now-(minutes*60+17)*1000)});
        }
        for(const batch of [1,3,8,20]){
          for(let youtubeLimit=0;youtubeLimit<=8;youtubeLimit++){
            const expected=await r.selectPollCandidates(A,{batch,youtubeLimit});
            const tick=await r.openPollTick(A,{batch,usageDate:day});
            assert.ok(tick.pool.length<=2*batch);pools+=tick.pool.length;
            assert.deepEqual(r.pickPollCandidates(tick.pool,{batch,youtubeLimit}),expected,JSON.stringify({seed,batch,youtubeLimit}));
            assert.deepEqual(tick.drained,{nudged:0,settled:0});compared++;
            // A pool that lost any row, or a whole platform, is refused while any row survives.
            const cut=[...tick.pool.map((_,n)=>tick.pool.filter((__,m)=>m!==n)),...['youtube','twitch'].map(p=>tick.pool.filter(row=>row.platform!==p))]
              .filter(rows=>rows.length>0&&rows.length<tick.pool.length);
            for(const rows of cut)assert.throws(()=>r.pickPollCandidates(rows,{batch,youtubeLimit}),/Unknown poll selection result/,JSON.stringify({seed,batch,youtubeLimit,rows:rows.length}));
            truncations+=cut.length;
          }
        }
      }
      assert.equal(compared,12*4*9);assert.ok(pools>0);assert.ok(truncations>0);
      t.diagnostic(JSON.stringify({case:'prelude-selection-property',seeds:12,compared,pooledRows:pools,refusedTruncations:truncations}));
    });

    await t.test('the prelude drain has the same effects and receipt as drainStreamWebsubEvents, and selection sees it',async()=>{
      await both(clear);const now=Date.now();
      await both(async db=>{
        await insert(db,'channel',{id:id(1),slug:'drain',display_name:'Drain',primary_platform:'youtube',review_status:'approved',is_active:true});
        await insert(db,'channel_platform_link',{id:id(11),channel_id:id(1),platform:'youtube',platform_channel_id:'UCstream',poll_interval_seconds:300,last_polled_at:stamp(now-MIN)});
        await insert(db,'channel_platform_link',{id:id(12),channel_id:id(1),platform:'twitch',platform_channel_id:'twitch-1',poll_interval_seconds:300,last_polled_at:stamp(now-2*MIN)});
        await insert(db,'clip_channel',{id:id(21),platform:'youtube',platform_channel_id:'UCclip',review_status:'approved'});
        await insert(db,'websub_event',{id:id(31),platform:'youtube',platform_channel_id:'UCstream',platform_video_id:'v1',received_at:stamp(now-MIN)});
        await insert(db,'websub_event',{id:id(32),platform:'youtube',platform_channel_id:'UCclip',platform_video_id:'v2',received_at:stamp(now-MIN)});
        await insert(db,'websub_event',{id:id(33),platform:'youtube',platform_channel_id:'UCorphan',platform_video_id:'v3',received_at:stamp(now-31*MIN)});
        await insert(db,'websub_event',{id:id(34),platform:'youtube',platform_channel_id:'UCorphan',platform_video_id:'v4',received_at:stamp(now-MIN)});
        await insert(db,'websub_event',{id:id(35),platform:'youtube',platform_channel_id:'UCstream',platform_video_id:'v5',received_at:stamp(now-2*MIN),processed_at:stamp(now-MIN)});
      });
      const drained=await r.drainStreamWebsubEvents(A);
      const tick=await r.openPollTick(B,{batch:8,usageDate:day});
      assert.deepEqual(drained,{nudged:1,settled:2});assert.deepEqual(tick.drained,drained);
      const state=async db=>({events:(await db.prepare('SELECT id,processed_at IS NULL AS pending FROM public__websub_event ORDER BY id').all()).results,
        links:(await db.prepare('SELECT id,last_polled_at FROM public__channel_platform_link ORDER BY id').all()).results});
      assert.deepEqual(await state(B),await state(A));
      assert.deepEqual((await state(B)).events.map(e=>e.pending),[0,1,0,1,0]);
      // The pool is read after the nudge in the same batch, as the separate drain then selection did.
      assert.equal(tick.pool[0].link_id,id(11));assert.equal(tick.pool[0].last_polled_at,null);
      assert.deepEqual(r.pickPollCandidates(tick.pool,{batch:8,youtubeLimit:8}),await r.selectPollCandidates(A,{batch:8,youtubeLimit:8}));
      // A drain beyond its bounded receipt is unknown, exactly as before.
      const big=counting(B,{afterBatch:out=>{out[0].meta.changes=51;}});
      await assert.rejects(r.openPollTick(big.binding,{batch:8,usageDate:day}),/Unknown/);assert.equal(big.calls,1);
    });

    await t.test('the quota statement is readYouTubeQuotaBudget\'s SQL and parameters, and decodes identically',async()=>{
      await clear(A);
      const read=counting(A),tick=counting(A);
      await r.readYouTubeQuotaBudget(r.createD1Db(read.binding),day);
      await r.openPollTick(tick.binding,{batch:4,usageDate:day});
      assert.equal(read.calls,1);assert.equal(tick.calls,1);
      const [statement]=read.log,[{batch}]=tick.log;
      assert.equal(batch.length,4);
      assert.deepEqual(batch[2],{sql:statement.sql,params:statement.params});
      const states=[
        ['strict valid',async()=>{await insert(A,'youtube_status_control',{id:true,mode:'fast',generation:1,strict_since:day});await insert(A,'youtube_admission_day',{usage_date:day,ordinary:500,status:20,search:3,comments:40});}],
        ['legacy valid',async()=>{await insert(A,'youtube_status_control',{id:true,mode:'legacy',generation:1,strict_since:null});await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'aaaaaa',units_used:250});await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'bbbbbb',units_used:50});}],
        ['future strict_since keeps the legacy ledger',async()=>{await insert(A,'youtube_status_control',{id:true,mode:'fast',generation:1,strict_since:'2999-01-01'});await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'aaaaaa',units_used:70});await insert(A,'youtube_admission_day',{usage_date:day,ordinary:900});}],
        ['missing control row is denied',async()=>{await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'aaaaaa',units_used:70});}],
        ['int32 overflow is denied',async()=>{await insert(A,'youtube_status_control',{id:true,mode:'legacy',generation:1,strict_since:null});await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'aaaaaa',units_used:2_000_000_000});await insert(A,'youtube_quota_usage',{usage_date:day,api_key_suffix:'bbbbbb',units_used:2_000_000_000});}],
        ['empty strict day is zero',async()=>{await insert(A,'youtube_status_control',{id:true,mode:'fast',generation:1,strict_since:day});}],
      ];
      const seen=[];
      for(const [label,seed] of states){
        await clear(A);await seed();
        const expected=await r.readYouTubeQuotaBudget(r.createD1Db(A),day);
        const actual=(await r.openPollTick(A,{batch:4,usageDate:day})).quota;
        assert.deepEqual(actual,expected,label);seen.push([label,actual.unitsUsed,actual.backgroundUnitsUsed]);
      }
      assert.deepEqual(seen.map(x=>x.slice(1)),[[520,460],[300,300],[70,70],[Infinity,Infinity],[Infinity,Infinity],[0,0]]);
      await assert.rejects(r.openPollTick(A,{batch:4,usageDate:'2026-02-30'}),/Invalid quota day/);
      for(const batch of [0,101,1.5])await assert.rejects(r.openPollTick(A,{batch,usageDate:day}),/Invalid poll selection bound/);
    });

    await t.test('pickPollCandidates refuses a malformed pool instead of selecting from it',()=>{
      const row=(over={})=>({link_id:id(1),channel_id:id(2),platform:'youtube',platform_channel_id:'UCx',last_polled_at:null,poll_interval_seconds:30,platform_rank:1,platform_due:1,due_total:1,...over});
      assert.deepEqual(r.pickPollCandidates([],{batch:4,youtubeLimit:4}),[]);
      assert.deepEqual(r.pickPollCandidates([row()],{batch:4,youtubeLimit:0}),[]);
      const pool=[row({due_total:3}),row({link_id:id(3),platform:'twitch',platform_due:2,due_total:3}),row({link_id:id(4),platform:'twitch',platform_rank:2,platform_due:2,due_total:3})];
      assert.deepEqual(r.pickPollCandidates(pool,{batch:4,youtubeLimit:1}).map(x=>[x.link_id,x.due_count]),[[id(1),3],[id(3),3],[id(4),3]]);
      assert.deepEqual(r.pickPollCandidates(pool,{batch:2,youtubeLimit:0}).map(x=>[x.link_id,x.due_count]),[[id(3),2],[id(4),2]]);
      // An incomplete pool (a due rank missing) is refused, not selected from.
      for(const pool of [[row({platform:'kick'})],[row({platform_rank:0})],[row({platform_rank:5})],[row({platform_due:0})],[row({platform_rank:1.5})],[row({platform_due:2})],
        [row(),row({link_id:id(3),platform_rank:2,platform_due:2})],Array.from({length:9},(_,n)=>row({link_id:id(10+n),platform:n%2?'twitch':'youtube',platform_rank:Math.floor(n/2)+1,platform_due:9,due_total:18}))]){
        assert.throws(()=>r.pickPollCandidates(pool,{batch:4,youtubeLimit:4}),/Unknown poll selection result/,JSON.stringify(pool[0]));
      }
      // A platform missing entirely (round 1, P3): [Y1] of the due set [Y1, T1] at batch 1.
      for(const youtubeLimit of [0,1])assert.throws(()=>r.pickPollCandidates([row({due_total:2})],{batch:1,youtubeLimit}),/Unknown poll selection result/,'youtubeLimit '+youtubeLimit);
      // The due total is every row's, an integer, and the platforms' due counts add up to it.
      for(const pool of [[row({due_total:undefined})],[row({due_total:1.5})],[row({due_total:0})],[row({due_total:'1'})],
        [row({due_total:3}),row({link_id:id(3),platform:'twitch',platform_due:2,due_total:3}),row({link_id:id(4),platform:'twitch',platform_rank:2,platform_due:2,due_total:4})]]){
        assert.throws(()=>r.pickPollCandidates(pool,{batch:4,youtubeLimit:4}),/Unknown poll selection result/,JSON.stringify(pool.map(x=>x.due_total)));
      }
      for(const options of [{batch:0,youtubeLimit:0},{batch:4,youtubeLimit:-1},{batch:4,youtubeLimit:101}])assert.throws(()=>r.pickPollCandidates([],options),/Invalid poll selection bound/);
    });

    await t.test('an empty due set answers one anchor row; a missing pool result or a dropped platform fails the tick',async()=>{
      await clear(A);
      const empty=counting(A,{afterBatch:out=>{empty.raw=out[3].results.map(x=>({...x}));}});
      assert.deepEqual((await r.openPollTick(empty.binding,{batch:4,usageDate:day})).pool,[]);
      assert.equal(empty.raw.length,1,'the anchor row');assert.ok(Object.values(empty.raw[0]).every(v=>v===null),JSON.stringify(empty.raw[0]));
      for(const results of [[],[{...empty.raw[0]},{...empty.raw[0]}]]){
        const lost=counting(A,{afterBatch:out=>{out[3].results=results;}});
        await assert.rejects(r.openPollTick(lost.binding,{batch:4,usageDate:day}),/Unknown poll tick outcome/,JSON.stringify(results));assert.equal(lost.calls,1);
      }
      await insert(A,'channel',{id:id(1),slug:'cut',display_name:'Cut',primary_platform:'youtube',review_status:'approved',is_active:true});
      await insert(A,'channel_platform_link',{id:id(11),channel_id:id(1),platform:'youtube',platform_channel_id:'UCcut',poll_interval_seconds:300,last_polled_at:null});
      await insert(A,'channel_platform_link',{id:id(12),channel_id:id(1),platform:'twitch',platform_channel_id:'twitch-cut',poll_interval_seconds:300,last_polled_at:stamp(Date.now()-60*MIN)});
      const whole=await r.openPollTick(A,{batch:1,usageDate:day});
      assert.deepEqual(whole.pool.map(x=>[x.platform,x.platform_due,x.due_total]),[['youtube',1,2],['twitch',1,2]]);
      assert.deepEqual(r.pickPollCandidates(whole.pool,{batch:1,youtubeLimit:0}),await r.selectPollCandidates(A,{batch:1,youtubeLimit:0}));
      // An anchor row beside real rows is not a pool.
      const mixed=counting(A,{afterBatch:out=>{out[3].results=[...out[3].results.slice(0,1),{...empty.raw[0]}];}});
      await assert.rejects(r.openPollTick(mixed.binding,{batch:1,usageDate:day}),/Unknown poll tick outcome/);
      for(const platform of ['youtube','twitch']){
        const cut=counting(A,{afterBatch:out=>{out[3].results=out[3].results.filter(x=>x.platform!==platform);}});
        const tick=await r.openPollTick(cut.binding,{batch:1,usageDate:day});
        assert.equal(tick.pool.length,1);
        for(const youtubeLimit of [0,1])assert.throws(()=>r.pickPollCandidates(tick.pool,{batch:1,youtubeLimit}),/Unknown poll selection result/,platform+' '+youtubeLimit);
      }
    });

    await t.test('the store primes the shared quota cache only from an acknowledged tick; a lost acknowledgement fails after one call',async()=>{
      await both(clear);
      await both(async db=>{await insert(db,'youtube_status_control',{id:true,mode:'fast',generation:1,strict_since:day});await insert(db,'youtube_admission_day',{usage_date:day,ordinary:1200,status:5});
        await insert(db,'channel',{id:id(1),slug:'store',display_name:'Store',primary_platform:'youtube',review_status:'approved',is_active:true});
        await insert(db,'channel_platform_link',{id:id(11),channel_id:id(1),platform:'youtube',platform_channel_id:'UCstore',poll_interval_seconds:300,last_polled_at:null});
        await insert(db,'websub_event',{id:id(31),platform:'youtube',platform_channel_id:'UCstore',platform_video_id:'v1',received_at:stamp(Date.now()-MIN)});});
      const ok=counting(A),native=r.createD1PollRuntime(ok.binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
      assert.equal(ok.calls,0,'construction is inert');
      const tick=await native.poll.openTick({batch:8});
      assert.equal(ok.calls,1);assert.deepEqual(tick.drained,{nudged:0,settled:1});assert.equal(tick.pool.length,1);
      const snapshot=await native.quota.snapshot();
      assert.equal(ok.calls,1,'the quota snapshot is a cache hit after the tick');
      assert.equal(snapshot.unitsUsed,1205);assert.equal(snapshot.backgroundUnitsUsed,1200);assert.equal(snapshot.usageDate,day);
      const lost=counting(B,{afterBatch:()=>{throw Error('fixture lost acknowledgement');}});
      const lostRuntime=r.createD1PollRuntime(lost.binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,dailyLimit:60000});
      await assert.rejects(lostRuntime.poll.openTick({batch:8}),/lost acknowledgement/);
      assert.equal(lost.calls,1,'one binding call, no retry');
      assert.equal(await B.prepare('SELECT processed_at IS NOT NULL AS done FROM public__websub_event').first('done'),1,'the batch committed');
      const after=lost.calls;await lostRuntime.quota.snapshot();
      assert.equal(lost.calls,after+1,'nothing was primed: the next snapshot reads');
      // An aborted tick sends nothing.
      const ac=new AbortController();ac.abort();const before=ok.calls;
      await assert.rejects(native.poll.openTick({batch:8},ac.signal));assert.equal(ok.calls,before);
      assert.equal(f.pg,0);
    });
  }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__pollPrelude;}
});
