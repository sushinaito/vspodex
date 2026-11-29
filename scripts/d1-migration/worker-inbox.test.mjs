import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const webRequire=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(webRequire.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=dbRequire('@electric-sql/pglite');
const ts=dbRequire('typescript');
const NOW='2026-09-27T14:30:00.000Z',NOW6='2026-09-27T14:30:00.000000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const opid=n=>{const x=Date.parse(NOW).toString(16).padStart(12,'0');return x.slice(0,8)+'-'+x.slice(8)+'-7000-8000-'+String(n).padStart(12,'0');};
const names=['channel','channel_platform_link','clip_channel','websub_event','websub_subscription','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'];
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const row={link_id:id(2),channel_id:id(1),platform:'youtube',platform_channel_id:'UC'+'a'.repeat(22)};
const sample={platformVideoId:'abcdefghijk',title:'APEX 配信',description:null,status:'live',scheduledStartAt:null,actualStartAt:'2026-09-27T14:29:00.000Z',actualEndAt:null,concurrentViewers:42,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null};
const snapshot=()=>({channelId:row.channel_id,platform:row.platform,streams:[sample],skipOrphanReconciliation:true});
const revive=a=>({...a,streams:a.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))});
async function createOracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
    const defs=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'").replaceAll('clock_timestamp()',"TIMESTAMPTZ '"+NOW+"'"):''}`);
    for(const c of t.constraints.filter(c=>c.kind==='p'||c.kind==='u'))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
    await pg.exec(`CREATE TABLE ${quote(t.name)} (${defs.join(',')})`);
    for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  const migration=readFileSync(root+'packages/db/migrations/0098_snapshot_writer_locking.sql','utf8');
  for(const name of ['lock_channel_snapshot','youtube_snapshot_state_v2'])await pg.exec(migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))[0]);
  return pg;
}catch(e){await pg.close();throw e;}}
const pollSource=ts.createSourceFile('poll.ts',readFileSync(root+'apps/worker/src/cli/poll.ts','utf8'),ts.ScriptTarget.Latest,true);
const drain=pollSource.statements.find(s=>ts.isFunctionDeclaration(s)&&s.name?.text==='drainWebsubEvents');assert.ok(drain);

test('native worker selection and WebSub inbox/verification/inline transaction',async t=>{
  const source=await build({stdin:{resolveDir:root,loader:'ts',contents:`
    import {drizzle} from 'drizzle-orm/pglite';import {sql,eq,and,or,inArray,isNull,isNotNull,lt} from 'drizzle-orm';
    import {channelPlatformLink,clipChannel,websubEvent} from './packages/db/src/schema.ts';
    import {selectPollCandidates} from './apps/worker/src/lib/poll-selection.ts';
    import {partitionWebsubEventsByOwner,planStreamWebsubDrain,websubChannelKey} from './apps/worker/src/lib/websub-routing.ts';
    import {decideSubscribeVerification} from './apps/web/lib/websub/verification.ts';
    import {recordVerifiedWebsubTopic} from './packages/db/src/websub-subscription.ts';
    import {applyChannelSnapshot,pickPollIntervalSeconds,findChannelByPlatformId} from './packages/db/src/ingest.ts';
    const wrap=pg=>new Proxy(pg,{get(target,key){if(key==='query')return(text,params,opts)=>target.query(text.replaceAll('now()',"TIMESTAMPTZ '${NOW}'"),params,opts);if(key==='transaction')return cb=>target.transaction(tx=>cb(wrap(tx)));const value=target[key];return typeof value==='function'?value.bind(target):value;}});
    let active;const db=()=>active;const log={info(){}};const WEBSUB_ORPHAN_GRACE_MS=1800000;
    ${drain.getText(pollSource)}
    export async function select(pg,limits){const d=drizzle(wrap(pg));return selectPollCandidates({execute:async q=>(await d.execute(q)).rows},limits);}
    export async function drainEvents(pg){active=drizzle(wrap(pg));return drainWebsubEvents();}
    export async function find(pg,platform,channelId){return findChannelByPlatformId(drizzle(wrap(pg)),platform,channelId);}
    export async function verify(pg,input){const d=drizzle(wrap(pg));const table=input.kind==='youtube'?channelPlatformLink:clipChannel;
      const [row]=await d.select({id:table.id,attemptedAt:table.websubSubscribeAttemptedAt}).from(table).where(and(eq(table.platform,'youtube'),eq(table.platformChannelId,input.channelId),input.kind==='clips'?eq(clipChannel.reviewStatus,'approved'):undefined)).limit(1);
      const outcome=decideSubscribeVerification({knownChannel:Boolean(row),lookupFailed:false,subscribeAttemptedAt:row?.attemptedAt??null,leaseSecondsRaw:input.leaseSecondsRaw,now:Date.now()});
      if(outcome.kind!=='record')return false;
      await d.transaction(async tx=>{await tx.update(table).set({websubExpiresAt:outcome.expiresAt}).where(eq(table.id,row.id));await recordVerifiedWebsubTopic(tx,input.kind,input.channelId,input.topic);});return true;}
    export async function inline(pg,row,args){return drizzle(wrap(pg)).transaction(async tx=>{const result=await applyChannelSnapshot(tx,args);/* apps/web/lib/websub/postgres-store.ts after staging cfd426c2 */const refreshedAt=new Date();await tx.update(channelPlatformLink).set({lastPolledAt:refreshedAt,lastSuccessfulPollAt:refreshedAt,pollIntervalSeconds:pickPollIntervalSeconds(result)}).where(eq(channelPlatformLink.id,row.link_id));return result;});}
  `},banner:{js:`const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:['${NOW}']));}static now(){return NativeDate.parse('${NOW}');}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'node',format:'esm',target:'node22'});
  const scratch=mkdtempSync(join(tmpdir(),'d1-worker-oracle-'));t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const oraclePath=join(scratch,'oracle.mjs');writeFileSync(oraclePath,source.outputFiles[0].text,{mode:0o600});
  const oracle=await import(pathToFileURL(oraclePath).href);
  const native=await build({stdin:{resolveDir:root,contents:`
    import {selectPollCandidates,findChannelByPlatformId,enqueueWebsubEvent,drainStreamWebsubEvents,verifyWebsubSubscription,prepareWebsubSnapshot,applyWebsubSnapshot,claimPoll,prepareOwnedPoll,applyOwnedPoll} from './packages/db/src/d1/index.ts';
    export default {async fetch(request,env){const d=await request.json();let calls=0;let metrics=[];const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);if(d.failAfterCommit)throw Error('fixture lost acknowledgement');return r;},rawStatement:s});const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(INGEST_CLOCK_SQL)},d.advanceVerificationClock&&q.includes('INSERT INTO public__websub_subscription')?"'2026-09-27T14:30:00.001000Z'":"'${NOW6}'"))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(s=>s.meta);if(d.failAfterCommit)throw Error('fixture lost acknowledgement');return r;}};
      try{let result;const revive=a=>({...a,streams:a.streams.map(s=>({...s,...Object.fromEntries(['scheduledStartAt','actualStartAt','actualEndAt'].map(k=>[k,s[k]===null?null:new Date(s[k])]))}))});
        switch(d.action){case 'select':result=await selectPollCandidates(db,d.limits);break;case 'find':result=await findChannelByPlatformId(db,d.platform,d.channelId);break;
        case 'enqueue':result=await enqueueWebsubEvent(db,{...d.event,publishedAt:d.event.publishedAt===null?null:new Date(d.event.publishedAt)});break;
        case 'drain':result=await drainStreamWebsubEvents(db);break;case 'verify':result=await verifyWebsubSubscription(db,d.verification);break;
        case 'claim':result=await claimPoll(db,d.row,d.owner);break;
        case 'inline':result=await applyWebsubSnapshot(db,await prepareWebsubSnapshot(d.row,revive(d.snapshot),{id:d.id,issuedAt:new Date('${NOW}')}));break;
        case 'poll':result=await applyOwnedPoll(db,await prepareOwnedPoll(d.row,d.owner,{snapshot:revive(d.snapshot)},{id:d.id,issuedAt:new Date('${NOW}')}));break;}
        return Response.json({result,calls,metrics});
      }catch(error){return Response.json({error:error.message,calls,metrics});}
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
  assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|\/node_modules\/drizzle-orm\/postgres-js\//.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'worker-inbox',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'worker-inbox-local'}}]}),telemetry:{enabled:false}});
  let pg;let serial=200;
  try{
    pg=await createOracle();const d1=await mf.getD1Database('DB');
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();
    const call=async(action,opts={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({action,row,owner:id(3),id:opid(serial++),snapshot:snapshot(),...opts})})).json();
    const both=async sql=>{await pg.exec(sql);await d1.prepare(sql.replaceAll(/\b(channel_platform_link|channel|clip_channel|websub_event|websub_subscription)\b/g,'public__$1').replaceAll('true','1').replaceAll('false','0')).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const name of ['stream_status_history','stream_viewer_snapshot','notification_outbox','stream','channel_platform_link','channel','clip_channel','websub_event','websub_subscription','youtube_status_control'])await d1.prepare('DELETE FROM public__'+name).run();await d1.prepare('DELETE FROM app_ingest_operation').run();await both(`INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES('${row.channel_id}','fixture','fixture','youtube',true,'approved')`);await both(`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds)VALUES('${row.link_id}','${row.channel_id}','youtube','${row.platform_channel_id}',300)`);await pg.exec("INSERT INTO youtube_status_control(id,mode)VALUES(true,'legacy')");await d1.prepare("INSERT INTO public__youtube_status_control(id,mode)VALUES(1,'legacy')").run();};
    const stamp=c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`;
    const comparable=async(table,cols,times=[],order=cols[0])=>{const expected=(await pg.query(`SELECT ${[...cols,...times.map(stamp)].join(',')} FROM ${table} ORDER BY ${order}`)).rows;const actual=(await d1.prepare(`SELECT ${[...cols,...times].join(',')} FROM public__${table} ORDER BY ${order}`).all()).results;assert.deepEqual(actual,expected);return actual;};
    await t.test('the due queue preserves NULL/tie order, per-platform allowance, due count and exact boundary',async()=>{
      await setup();for(let n=0;n<8;n++)await both(`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,last_polled_at,poll_interval_seconds)VALUES('${id(10+n)}','${row.channel_id}','${n%2?'twitch':'youtube'}','queue-${n}',${n<4?'NULL':"'2026-09-27T14:20:00.000000Z'"},300)`);
      await both(`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,last_polled_at,poll_interval_seconds)VALUES('${id(30)}','${row.channel_id}','youtube','boundary','2026-09-27T14:25:00.000000Z',300)`);
      for(const limits of [{batch:2,youtubeLimit:0},{batch:5,youtubeLimit:1},{batch:100,youtubeLimit:100}]){const expected=await oracle.select(pg,limits);const actual=await call('select',{limits});assert.equal(actual.error,undefined);assert.equal(actual.calls,1);assert.deepEqual(actual.result,expected.map(r=>({...r,last_polled_at:r.last_polled_at===null?null:new Date(r.last_polled_at).toISOString()})));assert.ok(actual.result.every(r=>r.platform_channel_id!=='boundary'));}
      await both("UPDATE channel SET is_active=false");assert.deepEqual((await call('select',{limits:{batch:20,youtubeLimit:20}})).result,[]);
      await both("UPDATE channel SET is_active=true,review_status='rejected'");assert.deepEqual((await call('select',{limits:{batch:20,youtubeLimit:20}})).result,[]);
      for(const limits of [{batch:0,youtubeLimit:0},{batch:101,youtubeLimit:0},{batch:20,youtubeLimit:-1},{batch:1.5,youtubeLimit:0}]){const r=await call('select',{limits});assert.ok(r.error);assert.equal(r.calls,0);}
    });
    await t.test('exact platform lookup and duplicate/concurrent inbox delivery retain one audit row',async()=>{
      await setup();for(const platform of ['youtube','twitch'])assert.deepEqual((await call('find',{platform,channelId:row.platform_channel_id})).result,await oracle.find(pg,platform,row.platform_channel_id));
      const event={platform:'youtube',platformChannelId:row.platform_channel_id,platformVideoId:'abcdefghijk',publishedAt:'2026-09-27T14:00:00.123Z',processed:true};
      const results=await Promise.all(Array.from({length:12},()=>call('enqueue',{event})));assert.equal(results.filter(r=>r.result!==null).length,1);assert.ok(results.every(r=>!r.error));
      const before=await d1.prepare('SELECT * FROM public__websub_event').first();assert.equal(before.processed_at,NOW6);assert.equal(before.published_at,'2026-09-27T14:00:00.123000Z');
      assert.equal((await call('enqueue',{event:{...event,processed:false,publishedAt:null}})).result,null);assert.deepEqual(await d1.prepare('SELECT * FROM public__websub_event').first(),before);
    });
    await t.test('stream drain matches the actual source function and leaves clip-only/shared events pending',async()=>{
      await setup();await both(`UPDATE channel_platform_link SET last_polled_at='${NOW6}'`);
      await both(`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,last_polled_at)VALUES('${id(4)}','${row.channel_id}','youtube','shared','${NOW6}')`);
      for(const [n,name]of ['clip-only','shared'].entries())await both(`INSERT INTO clip_channel(id,platform,platform_channel_id,review_status)VALUES('${id(10+n)}','youtube','${name}','approved')`);
      for(const [n,name]of [row.platform_channel_id,'clip-only','shared','orphan-old','orphan-fresh','orphan-boundary'].entries())await both(`INSERT INTO websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES('${id(100+n)}','youtube','${name}','video-${n}','${name==='orphan-old'?'2026-09-27T13:59:59.999999Z':name==='orphan-boundary'?'2026-09-27T14:00:00.000000Z':NOW6}')`);
      await oracle.drainEvents(pg);const result=await call('drain');assert.equal(result.error,undefined);assert.equal(result.calls,1);await comparable('websub_event',['platform_video_id'],['processed_at']);await comparable('channel_platform_link',['platform_channel_id'],['last_polled_at']);
      const replay=await call('drain');assert.equal(replay.error,undefined);assert.equal(replay.metrics.reduce((n,m)=>n+m.rows_written,0),0,'already-null shared nudges produce no physical write');
    });
    await t.test('drain selection is bounded to fifty events even when more are pending',async()=>{
      await setup();for(let n=0;n<60;n++)await both(`INSERT INTO websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES('${id(100+n)}','youtube','${row.platform_channel_id}','bounded-${n}','2026-09-27T14:29:${String(n).padStart(2,'0')}.000000Z')`);
      const result=await call('drain');assert.equal(result.error,undefined);assert.equal(await d1.prepare('SELECT count(*)n FROM public__websub_event WHERE processed_at IS NOT NULL').first('n'),50);assert.ok(result.metrics.reduce((n,m)=>n+m.rows_written,0)<200);
    });
    await t.test('verification matches the existing solicited-window and lease-clamp policy for both callback kinds',async()=>{
      for(const kind of ['youtube','clips'])for(const [attempt,raw]of [[null,'86400'],['2026-09-27T13:29:59.999000Z','86400'],['2026-09-27T13:30:00.000000Z','60'],['2026-09-27T14:20:00.000000Z','999999999'],['2026-09-27T14:20:00.000000Z','86400junk'],['2026-09-27T14:20:00.000000Z',null]]){
        await setup();const table=kind==='youtube'?'channel_platform_link':'clip_channel';if(kind==='clips')await both(`INSERT INTO clip_channel(id,platform,platform_channel_id,review_status)VALUES('${id(10)}','youtube','${row.platform_channel_id}','approved')`);await both(`UPDATE ${table} SET websub_subscribe_attempted_at=${attempt?"'"+attempt+"'":'NULL'}`);
        const input={kind,channelId:row.platform_channel_id,topic:'https://www.youtube.com/xml/feeds/videos.xml?channel_id='+row.platform_channel_id,leaseSecondsRaw:raw};const expected=await oracle.verify(pg,input);const actual=await call('verify',{verification:input});assert.equal(actual.error,undefined);assert.equal(actual.result,expected);await comparable(table,['platform_channel_id'],['websub_expires_at']);await comparable('websub_subscription',['callback_kind','platform_channel_id','topic'],['verified_at'],'callback_kind,platform_channel_id');
      }
    });
    await t.test('invalid topic and rejected clip ownership cannot record a verified lease',async()=>{
      await setup();await both(`INSERT INTO clip_channel(id,platform,platform_channel_id,review_status,websub_subscribe_attempted_at)VALUES('${id(10)}','youtube','${row.platform_channel_id}','rejected','${NOW6}')`);
      const input={kind:'clips',channelId:row.platform_channel_id,topic:'https://www.youtube.com/feeds/videos.xml?channel_id='+row.platform_channel_id,leaseSecondsRaw:'60'};assert.equal((await call('verify',{verification:input})).result,false);const bad=await call('verify',{verification:{...input,kind:'youtube',topic:'https://example.test/forged'}});assert.ok(bad.error);assert.equal(bad.calls,0);
    });
    await t.test('crossing the solicitation deadline cannot commit only half the verification',async()=>{
      await setup();await both("UPDATE channel_platform_link SET websub_subscribe_attempted_at='2026-09-27T13:30:00.000000Z'");
      const result=await call('verify',{advanceVerificationClock:true,verification:{kind:'youtube',channelId:row.platform_channel_id,topic:'https://www.youtube.com/xml/feeds/videos.xml?channel_id='+row.platform_channel_id,leaseSecondsRaw:'60'}});
      const lease=await d1.prepare('SELECT websub_expires_at FROM public__channel_platform_link').first('websub_expires_at');
      const topics=await d1.prepare('SELECT count(*)n FROM public__websub_subscription').first('n');assert.equal(Boolean(lease),Boolean(topics),'lease and topic must commit together');assert.equal(result.error,undefined);
    });
    await t.test('importing existing subscription rows never mutates imported lease values',async()=>{
      await setup();await d1.prepare("UPDATE public__channel_platform_link SET websub_expires_at='2026-09-28T00:00:00.000000Z'").run();
      await d1.prepare("INSERT INTO public__websub_subscription(callback_kind,platform_channel_id,topic,verified_at) VALUES('youtube',?,'imported-topic','2026-09-26T00:00:00.000000Z')").bind(row.platform_channel_id).run();assert.equal(await d1.prepare('SELECT websub_expires_at FROM public__channel_platform_link').first('websub_expires_at'),'2026-09-28T00:00:00.000000Z');
    });
    await t.test('a failed topic write rolls back the lease update',async()=>{
      await setup();await both(`UPDATE channel_platform_link SET websub_subscribe_attempted_at='${NOW6}'`);await d1.prepare("CREATE TRIGGER test_topic_failure BEFORE INSERT ON public__websub_subscription BEGIN SELECT RAISE(ABORT,'fixture topic failure');END").run();try{const result=await call('verify',{verification:{kind:'youtube',channelId:row.platform_channel_id,topic:'https://www.youtube.com/xml/feeds/videos.xml?channel_id='+row.platform_channel_id,leaseSecondsRaw:'60'}});assert.match(result.error,/fixture topic failure/);assert.equal(await d1.prepare('SELECT websub_expires_at FROM public__channel_platform_link').first('websub_expires_at'),null);}finally{await d1.prepare('DROP TRIGGER test_topic_failure').run();}
    });
    await t.test('inline ingestion publishes cadence and preserves a concurrently held ordinary poll lease',async()=>{
      await setup();assert.ok((await call('claim')).result);const lease=await d1.prepare('SELECT poll_lease_owner,poll_lease_expires_at FROM public__channel_platform_link').first();const expected=await oracle.inline(pg,row,revive(snapshot()));const actual=await call('inline');assert.equal(actual.error,undefined);assert.deepEqual(actual.result,expected);await comparable('channel_platform_link',['platform_channel_id','poll_interval_seconds'],['last_polled_at','last_successful_poll_at']);assert.deepEqual(await d1.prepare('SELECT poll_lease_owner,poll_lease_expires_at FROM public__channel_platform_link').first(),lease);
      const polled=await call('poll');assert.equal(polled.error,undefined);assert.equal(polled.result.outcome,'success');assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_status_history').first('n'),1);assert.equal(await d1.prepare('SELECT poll_lease_owner FROM public__channel_platform_link').first('poll_lease_owner'),null);
    });
    await t.test('inline receipt replay and changed link identity cannot repeat effects or overwrite a new lease',async()=>{
      await setup();const operation=opid(serial++);assert.match((await call('inline',{id:operation,failAfterCommit:true})).error,/lost acknowledgement/);await d1.prepare('UPDATE public__channel_platform_link SET last_polled_at=NULL').run();assert.ok((await call('claim')).result);const before=await d1.prepare('SELECT * FROM public__channel_platform_link').first();const replay=await call('inline',{id:operation});assert.equal(replay.error,undefined);assert.equal(replay.result.inserted,1);assert.deepEqual(await d1.prepare('SELECT * FROM public__channel_platform_link').first(),before);assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_viewer_snapshot').first('n'),1);
      await d1.prepare("UPDATE public__channel_platform_link SET platform_channel_id='replacement'").run();const denied=await call('inline');assert.equal(denied.error,undefined);assert.equal(denied.result,null);assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream_viewer_snapshot').first('n'),1);
    });
    await t.test('late inline cadence failure rolls back the stream and receipt together',async()=>{
      await setup();await d1.prepare("CREATE TRIGGER test_inline_failure BEFORE UPDATE ON public__channel_platform_link WHEN NEW.last_polled_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture inline failure');END").run();try{assert.match((await call('inline')).error,/fixture inline failure/);assert.equal(await d1.prepare('SELECT count(*)n FROM public__stream').first('n'),0);assert.equal(await d1.prepare('SELECT count(*)n FROM app_ingest_operation').first('n'),0);}finally{await d1.prepare('DROP TRIGGER test_inline_failure').run();}
    });
  }finally{await mf.dispose();if(pg)await pg.close();}
});
