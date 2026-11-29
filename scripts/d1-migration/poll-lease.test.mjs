import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const webRequire=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(webRequire.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-27T14:00:00.000Z',NOW6='2026-09-27T14:00:00.000000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const opid=n=>{const stamp=Date.parse(NOW).toString(16).padStart(12,'0');return stamp.slice(0,8)+'-'+stamp.slice(8)+'-7000-8000-'+String(n).padStart(12,'0');};
const row={link_id:id(2),channel_id:id(1),platform:'youtube',platform_channel_id:'fixture'};
const sample=extra=>({platformVideoId:'abcdefghijk',title:'APEX 配信',description:null,status:'live',scheduledStartAt:null,actualStartAt:'2026-09-27T13:59:00.000Z',actualEndAt:null,concurrentViewers:42,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null,...extra});
const snapshot=(streams=[sample()])=>({channelId:row.channel_id,platform:row.platform,streams,skipOrphanReconciliation:true});
const revive=a=>({...a,streams:a.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))});
const quote=s=>'"'+s.replaceAll('"','""')+'"';
async function createOracle(){
  const pg=new PGlite();
  try{
    for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
    for(const t of catalog.tables.filter(t=>t.schema==='public'&&['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'].includes(t.name))){
      const cols=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
      for(const c of t.constraints.filter(c=>c.kind==='p'||c.kind==='u'))cols.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
      await pg.exec(`CREATE TABLE ${quote(t.name)} (${cols.join(',')})`);
      for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
    }
    const migration=readFileSync(root+'packages/db/migrations/0098_snapshot_writer_locking.sql','utf8');
    for(const name of ['lock_channel_snapshot','youtube_snapshot_state_v2']){
      await pg.exec(migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))[0]);
      assert.equal((await pg.query('SELECT md5(pg_get_functiondef(oid)) hash FROM pg_proc WHERE proname=$1',[name])).rows[0].hash,catalog.functions.find(f=>f.name===name).definitionMd5);
    }
    return pg;
  }catch(e){await pg.close();throw e;}
}

test('native poll ownership, atomic lifecycle/cadence and PostgreSQL contract',async t=>{
  const native=await build({stdin:{resolveDir:root,contents:`
    import {claimPoll,prepareOwnedPoll,applyOwnedPoll} from './packages/db/src/d1/index.ts';
    export default {async fetch(request,env){const d=await request.json();let calls=0;let metrics=[];
      const prepare=q=>{const statement=env.DB.prepare(q.replaceAll(${JSON.stringify(INGEST_CLOCK_SQL)},"'${NOW6}'"));
        const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);if(d.dropReceipt)r.results=[];if(d.failAfterCommit)throw Error('fixture lost acknowledgement');return r;},rawStatement:s});return wrap(statement);};
      const db={prepare,batch:async qs=>{calls++;const statements=qs.map(s=>s.rawStatement);if(d.expireBeforeFinish)statements.splice(statements.length-2,0,env.DB.prepare("UPDATE public__channel_platform_link SET poll_lease_expires_at='${NOW6}' WHERE id=?").bind(d.row.link_id));const r=await env.DB.batch(statements);metrics=r.map(v=>v.meta);if(d.dropReceipt)r[r.length-1].results=[];if(d.failAfterCommit)throw Error('fixture lost acknowledgement');return r;}};
      try{let result;if(d.action==='claim')result=await claimPoll(db,d.row,d.owner);else{
        const attempt=d.attempt.snapshot?{snapshot:{...d.attempt.snapshot,streams:d.attempt.snapshot.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))}}:d.attempt;
        let command=await prepareOwnedPoll(d.row,d.owner,attempt,{id:d.id,issuedAt:new Date('${NOW}')});
        if(d.tamper){const p=JSON.parse(command.payload);p.poll.owner='not-a-uuid';const payload=JSON.stringify(p);const h=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(payload));command={...command,payload,requestHash:[...new Uint8Array(h)].map(v=>v.toString(16).padStart(2,'0')).join('')};}
        result=d.action==='prepare'?command:await applyOwnedPoll(db,command);
      }return Response.json({result,calls,metrics});}catch(e){return Response.json({error:e.message,calls,metrics});}
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
  assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|\/node_modules\/drizzle-orm\/postgres-js\//.test(p)));
  const source=await build({stdin:{resolveDir:root,contents:`
    import {drizzle} from 'drizzle-orm/pglite';import {sql} from 'drizzle-orm';
    import {claimPoll,applyOwnedPoll} from './apps/worker/src/lib/poll-lease.ts';
    import {applyChannelSnapshot,pickPollIntervalSeconds} from './packages/db/src/ingest.ts';
    const wrapPg=pg=>new Proxy(pg,{get(target,key){if(key==='query')return async(text,params,opts)=>{text=text.replaceAll('clock_timestamp()',"TIMESTAMPTZ '${NOW}'").replaceAll('now()',"TIMESTAMPTZ '${NOW}'");if(text.startsWith('SET LOCAL')){await target.exec(text);return {rows:[]};}return target.query(text,params,opts);};if(key==='transaction')return cb=>target.transaction(tx=>cb(wrapPg(tx)));const v=target[key];return typeof v==='function'?v.bind(target):v;}});
    const wrapDb=db=>new Proxy(db,{get(target,key){if(key==='execute')return async q=>(await target.execute(q)).rows;if(key==='transaction')return cb=>target.transaction(tx=>cb(wrapDb(tx)));const v=target[key];return typeof v==='function'?v.bind(target):v;}});
    export const claim=(pg,row,owner)=>claimPoll(wrapDb(drizzle(wrapPg(pg))),row,owner);
    export const apply=(pg,row,owner,attempt)=>applyOwnedPoll(wrapDb(drizzle(wrapPg(pg))),row,owner,async tx=>{
      if(!attempt.snapshot){if(!attempt.retryEarly)await tx.execute(sql\`UPDATE channel_platform_link SET last_polled_at=now() WHERE id=\$\{row.link_id\}::uuid\`);return {outcome:attempt.outcome,snapshot:null};}
      const result=await applyChannelSnapshot(tx,attempt.snapshot);await tx.execute(sql\`UPDATE channel_platform_link SET last_polled_at=now(),last_successful_poll_at=now(),poll_interval_seconds=\$\{pickPollIntervalSeconds(result)\} WHERE id=\$\{row.link_id\}::uuid\`);return {outcome:'success',snapshot:result};
    });`},banner:{js:`const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:['${NOW}']));}static now(){return NativeDate.parse('${NOW}');}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'node',format:'esm',target:'node22'});
  const oracle=await import('data:text/javascript;base64,'+Buffer.from(source.outputFiles[0].text).toString('base64'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'poll-lease',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'poll-local'}}]}),telemetry:{enabled:false}});
  let pg;let serial=100;
  try{
    pg=await createOracle();const d1=await mf.getD1Database('DB');
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();
    const call=async(action,opts={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({action,row,owner:id(3),id:opid(serial++),attempt:{snapshot:snapshot()},...opts})})).json();
    const both=async sql=>{await pg.exec(sql);await d1.prepare(sql.replaceAll(/\b(channel_platform_link|channel)\b/g,'public__$1').replaceAll('true','1').replaceAll('false','0')).run();};
    const setup=async()=>{
      await pg.exec('TRUNCATE channel_platform_link,channel,stream,stream_status_history,stream_viewer_snapshot,notification_outbox,youtube_status_control');
      for(const name of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','youtube_status_control'])await d1.prepare('DELETE FROM public__'+name).run();
      await d1.prepare('DELETE FROM app_ingest_operation').run();
      await both(`INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES('${row.channel_id}','fixture','fixture','youtube',true,'approved')`);
      await both(`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds)VALUES('${row.link_id}','${row.channel_id}','youtube','fixture',300)`);
      await pg.exec("INSERT INTO youtube_status_control(id,mode)VALUES(true,'legacy')");await d1.prepare("INSERT INTO public__youtube_status_control(id,mode)VALUES(1,'legacy')").run();
    };
    const link=()=>d1.prepare('SELECT poll_lease_owner,poll_lease_expires_at,last_polled_at,last_successful_poll_at,poll_interval_seconds FROM public__channel_platform_link WHERE id=?').bind(row.link_id).first();
    const effects=()=>d1.prepare('SELECT (SELECT count(*) FROM public__stream)s,(SELECT count(*) FROM public__stream_status_history)h,(SELECT count(*) FROM public__stream_viewer_snapshot)v,(SELECT count(*) FROM public__notification_outbox)n').first();
    await t.test('exact identity, approval, due time and lease boundary agree with the actual PostgreSQL claimant',async()=>{
      for(const [sql,changed,allowed] of [
        ['',{},true], ["UPDATE channel SET is_active=false",{},false], ["UPDATE channel SET review_status='rejected'",{},false],
        ['', {platform_channel_id:'replacement'},false],['',{channel_id:id(99)},false],['',{link_id:id(99)},false],['',{platform:'twitch'},false],
        [`UPDATE channel_platform_link SET last_polled_at='2026-09-27T13:55:00.000000Z'`,{},false],
        [`UPDATE channel_platform_link SET last_polled_at='2026-09-27T13:54:59.999999Z'`,{},true],
        [`UPDATE channel_platform_link SET poll_lease_owner='${id(8)}',poll_lease_expires_at='${NOW6}'`,{},true],
        [`UPDATE channel_platform_link SET poll_lease_owner='${id(8)}',poll_lease_expires_at='2026-09-27T14:00:00.000001Z'`,{},false],
      ]){await setup();if(sql)await both(sql);const identity={...row,...changed};const expected=await oracle.claim(pg,identity,id(3));const actual=await call('claim',{row:identity});assert.equal(actual.error,undefined);assert.equal(actual.result?.owner??null,expected);assert.equal(Boolean(actual.result),allowed);assert.equal(actual.calls,1);assert.ok(actual.metrics.reduce((n,m)=>n+m.rows_read,0)<30);if(!allowed)assert.equal(actual.metrics.reduce((n,m)=>n+m.rows_written,0),0);else{assert.equal(actual.result.databaseNow,NOW6);assert.equal(actual.result.expiresAt,'2026-09-27T14:00:45.000000Z');}}
    });
    await t.test('twelve competing claims admit exactly one worker; a lost claim reply is not silently renewed',async()=>{
      await setup();const claims=await Promise.all(Array.from({length:12},(_,n)=>call('claim',{owner:id(n+20)})));assert.equal(claims.filter(r=>r.result).length,1);assert.ok(claims.every(r=>!r.error));
      await setup();assert.match((await call('claim',{failAfterCommit:true})).error,/lost acknowledgement/);assert.equal((await call('claim')).result,null);assert.equal((await link()).poll_lease_owner,id(3));assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});
    });
    await t.test('successful live, imminent, scheduled and idle polls match cadence and snapshot PostgreSQL results',async()=>{
      for(const streams of [[sample()],[sample({status:'scheduled',actualStartAt:null,scheduledStartAt:'2026-09-27T14:04:00.000Z',concurrentViewers:null})],[sample({status:'scheduled',actualStartAt:null,scheduledStartAt:'2026-09-27T15:00:00.000Z',concurrentViewers:null})],[]]){
        await setup();await oracle.claim(pg,row,id(3));assert.ok((await call('claim')).result);const args=snapshot(streams);const expected=await oracle.apply(pg,row,id(3),{snapshot:revive(args)});const actual=await call('apply',{attempt:{snapshot:args}});assert.equal(actual.error,undefined);assert.deepEqual(actual.result,expected);assert.equal(actual.calls,1);
        const current=await link();const prior=(await pg.query('SELECT poll_lease_owner,poll_interval_seconds FROM channel_platform_link')).rows[0];assert.equal(current.poll_lease_owner,prior.poll_lease_owner);assert.equal(current.poll_lease_expires_at,null);assert.equal(current.poll_interval_seconds,prior.poll_interval_seconds);assert.equal(current.last_polled_at,NOW6);assert.equal(current.last_successful_poll_at,NOW6);assert.deepEqual(await d1.prepare('SELECT input,state,poll FROM app_ingest_operation').first(),{input:null,state:null,poll:null});
      }
    });
    await t.test('adapter, quota and known data failures advance only attempted time and release ownership',async()=>{
      for(const outcome of ['adapter_failed','quota_deferred','write_failed']){await setup();await oracle.claim(pg,row,id(3));await call('claim');const expected=await oracle.apply(pg,row,id(3),{outcome});const actual=await call('apply',{attempt:{outcome}});assert.equal(actual.error,undefined);assert.deepEqual(actual.result,expected);assert.deepEqual(await link(),{poll_lease_owner:null,poll_lease_expires_at:null,last_polled_at:NOW6,last_successful_poll_at:null,poll_interval_seconds:300});assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});}
    });
    // staging 3fc9ba53: an early-retry failure releases ownership but leaves
    // last_polled_at alone, so the link stays at the head of the due queue.
    // The oracle's failure branch mirrors poll.ts applyPollSnapshot; the actual
    // poll.ts in both PostgreSQL modes is compared in poll-early-retry.test.mjs.
    const pgLink=async()=>(await pg.query(`SELECT poll_lease_owner,poll_lease_expires_at,${['last_polled_at','last_successful_poll_at'].map(c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`).join(',')},poll_interval_seconds FROM channel_platform_link`)).rows[0];
    await t.test('an early retry releases ownership without advancing attempted time and stays claimable',async()=>{
      for(const outcome of ['adapter_failed','quota_deferred'])for(const prior of [null,'2026-09-27T13:50:00.000000Z']){
        await setup();if(prior)await both(`UPDATE channel_platform_link SET last_polled_at='${prior}',last_successful_poll_at='${prior}',poll_interval_seconds=120`);
        assert.equal(await oracle.claim(pg,row,id(3)),id(3));assert.ok((await call('claim')).result);
        const expected=await oracle.apply(pg,row,id(3),{outcome,retryEarly:true});const actual=await call('apply',{attempt:{outcome,retryEarly:true}});
        assert.equal(actual.error,undefined);assert.deepEqual(actual.result,expected);assert.equal(actual.calls,1);
        assert.deepEqual(await link(),await pgLink());
        assert.deepEqual(await link(),{poll_lease_owner:null,poll_lease_expires_at:null,last_polled_at:prior,last_successful_poll_at:prior,poll_interval_seconds:prior?120:300});
        assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});assert.deepEqual(await d1.prepare('SELECT input,state,poll FROM app_ingest_operation').first(),{input:null,state:null,poll:null});
        assert.equal(await oracle.claim(pg,row,id(4)),id(4));assert.equal((await call('claim',{owner:id(4)})).result?.owner,id(4));
      }
    });
    await t.test('the early-retry flag is signed into the envelope, optional when false, and never valid for data failures',async()=>{
      await setup();
      const prepared=async(attempt,n=900)=>(await call('prepare',{id:opid(n),attempt})).result;
      const plain=await prepared({outcome:'adapter_failed'}),off=await prepared({outcome:'adapter_failed',retryEarly:false}),on=await prepared({outcome:'adapter_failed',retryEarly:true});
      assert.deepEqual(off,plain);assert.notEqual(on.requestHash,plain.requestHash);assert.equal(JSON.parse(on.payload).poll.retry_early,true);assert.equal('retry_early' in JSON.parse(plain.payload).poll,false);
      for(const attempt of [{outcome:'write_failed',retryEarly:true},{outcome:'adapter_failed',retryEarly:'true'},{outcome:'quota_deferred',retryEarly:1}]){const invalid=await call('apply',{attempt});assert.match(invalid.error,/Invalid poll/);assert.equal(invalid.calls,0);}
      // The database refuses a forged envelope even when it bypasses the TypeScript preparer.
      assert.ok((await call('claim')).result);
      for(const [attempt,flag] of [[{snapshot:snapshot()},true],[{outcome:'write_failed'},true],[{outcome:'adapter_failed'},false],[{outcome:'adapter_failed'},'true'],[{outcome:'adapter_failed'},1]]){
        const command=await prepared(attempt,serial++),input=JSON.parse(command.payload);input.poll.retry_early=flag;
        await assert.rejects(d1.prepare('INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)VALUES(?,?,?,?,?)').bind(command.id,command.requestHash,JSON.stringify(input),'2026-09-27T14:10:00.000000Z',JSON.stringify(input.poll)).run(),/invalid poll envelope/);
      }
      assert.equal(await d1.prepare('SELECT count(*) n FROM app_ingest_operation').first('n'),0);assert.equal((await link()).poll_lease_owner,id(3));
    });
    await t.test('a lost early-retry acknowledgement replays its receipt and never stamps a newer lease',async()=>{
      await setup();await call('claim');const operation=opid(serial++);
      assert.match((await call('apply',{id:operation,attempt:{outcome:'adapter_failed',retryEarly:true},failAfterCommit:true})).error,/lost acknowledgement/);
      assert.deepEqual(await link(),{poll_lease_owner:null,poll_lease_expires_at:null,last_polled_at:null,last_successful_poll_at:null,poll_interval_seconds:300});
      assert.ok((await call('claim',{owner:id(4)})).result);const newLease=await link();
      const replay=await call('apply',{id:operation,attempt:{outcome:'adapter_failed',retryEarly:true}});assert.equal(replay.error,undefined);assert.deepEqual(replay.result,{outcome:'adapter_failed',snapshot:null});assert.deepEqual(await link(),newLease);
      assert.ok((await call('apply',{id:operation,attempt:{outcome:'adapter_failed'}})).error,'the same receipt id cannot be reused for a stamping failure');assert.deepEqual(await link(),newLease);
    });
    await t.test('expired, replaced, relinked or rejected ownership cannot write or clear a newer lease',async()=>{
      for(const sql of [`UPDATE channel_platform_link SET poll_lease_expires_at='${NOW6}'`,`UPDATE channel_platform_link SET poll_lease_owner='${id(4)}'`,"UPDATE channel_platform_link SET platform_channel_id='replacement'","UPDATE channel SET review_status='rejected'","UPDATE channel SET is_active=false"]){await setup();await oracle.claim(pg,row,id(3));await call('claim');await both(sql);const before=await link();assert.equal(await oracle.apply(pg,row,id(3),{snapshot:revive(snapshot())}),null);const actual=await call('apply');assert.equal(actual.error,undefined);assert.equal(actual.result,null);assert.deepEqual(await link(),before);assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});assert.equal(await d1.prepare('SELECT count(*) n FROM app_ingest_operation').first('n'),0);}
    });
    await t.test('lost completion acknowledgement replays original outcome even after a new worker owns the link',async()=>{
      await setup();await call('claim');const operation=opid(serial++);assert.match((await call('apply',{id:operation,failAfterCommit:true})).error,/lost acknowledgement/);const before=await effects();await d1.prepare('UPDATE public__channel_platform_link SET last_polled_at=NULL').run();assert.ok((await call('claim',{owner:id(4)})).result);const newLease=await link();const replay=await call('apply',{id:operation});assert.equal(replay.error,undefined);assert.equal(replay.result.outcome,'success');assert.equal(replay.result.snapshot.inserted,1);assert.deepEqual(await effects(),before);assert.deepEqual(await link(),newLease);const conflict=await call('apply',{id:operation,owner:id(4)});assert.ok(conflict.error);assert.deepEqual(await link(),newLease);
    });
    await t.test('a missing returned row after reported writes is unknown, never a denied claim or completion',async()=>{
      await setup();const lostClaim=await call('claim',{dropReceipt:true});assert.match(lostClaim.error,/unknown.*claim/i);assert.equal((await link()).poll_lease_owner,id(3));
      const operation=opid(serial++);const lostApply=await call('apply',{id:operation,dropReceipt:true});assert.match(lostApply.error,/unknown.*poll/i);const prior=await effects();assert.equal(prior.s,1);const replay=await call('apply',{id:operation});assert.equal(replay.error,undefined);assert.equal(replay.result.outcome,'success');assert.deepEqual(await effects(),prior);
    });
    await t.test('expiry at the final statement rolls back stream, receipt, cadence and release together',async()=>{
      await setup();await call('claim');const before=await link();const failed=await call('apply',{expireBeforeFinish:true});assert.match(failed.error,/ownership expired/i);assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});assert.deepEqual(await link(),before);assert.equal(await d1.prepare('SELECT count(*) n FROM app_ingest_operation').first('n'),0);
    });
    await t.test('a late cadence failure rolls back ingestion; a separate known-failure settlement preserves backoff',async()=>{
      await setup();await call('claim');const before=await link();await d1.prepare("CREATE TRIGGER test_poll_fail BEFORE UPDATE ON public__channel_platform_link WHEN NEW.last_successful_poll_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture cadence failure'); END").run();try{assert.match((await call('apply')).error,/fixture cadence failure/);assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});assert.deepEqual(await link(),before);assert.equal(await d1.prepare('SELECT count(*) n FROM app_ingest_operation').first('n'),0);}finally{await d1.prepare('DROP TRIGGER test_poll_fail').run();}const settled=await call('apply',{attempt:{outcome:'write_failed'}});assert.equal(settled.result.outcome,'write_failed');assert.equal((await link()).last_successful_poll_at,null);
    });
    await t.test('mismatched snapshot, forged payload and invalid identities fail before dispatch',async()=>{
      await setup();await call('claim');for(const opts of [{attempt:{snapshot:{...snapshot(),channelId:id(9)}}},{attempt:{snapshot:{...snapshot(),platform:'twitch'}}},{owner:'bad'},{row:{...row,link_id:'bad'}},{attempt:{outcome:'unknown'}},{tamper:true}]){const invalid=await call('apply',opts);assert.ok(invalid.error);assert.equal(invalid.calls,0);}assert.deepEqual(await effects(),{s:0,h:0,v:0,n:0});
    });
    await t.test('failure settlement does not need lifecycle control; successful snapshots still fail closed without it',async()=>{
      await setup();await call('claim');await d1.prepare('DELETE FROM public__youtube_status_control').run();assert.match((await call('apply')).error,/lifecycle control/);const failed=await call('apply',{attempt:{outcome:'adapter_failed'}});assert.equal(failed.error,undefined);assert.equal(failed.result.outcome,'adapter_failed');
    });
    await t.test('maximum owned snapshot keeps bounded reads and receipt storage',async()=>{
      await setup();await call('claim');const streams=Array.from({length:1000},(_,n)=>sample({platformVideoId:'bulk-'+n,status:'ended',actualEndAt:NOW,concurrentViewers:null}));const result=await call('apply',{attempt:{snapshot:snapshot(streams)}});assert.equal(result.error,undefined);assert.equal(result.result.snapshot.inserted,1000);const read=result.metrics.reduce((n,m)=>n+m.rows_read,0),written=result.metrics.reduce((n,m)=>n+m.rows_written,0);assert.ok(read<110000,read);assert.ok(written<27000,written);assert.equal(await d1.prepare('SELECT count(*)n FROM app_ingest_operation WHERE input IS NOT NULL OR state IS NOT NULL OR poll IS NOT NULL').first('n'),0);t.diagnostic(JSON.stringify({maximumOwnedSnapshot:{read,written,metrics:result.metrics}}));
    });
  }finally{await mf.dispose();if(pg)await pg.close();}
});
