// seed-vspo: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - a member's channel row and its YouTube link are one unit: a failure in
//    either leaves neither (the source could leave a channel without a link);
//  - re-running must refresh rows in place: no second channel for a slug, no
//    second link for a platform account, and an existing link keeps the
//    channel it already points at;
//  - an existing avatar / media timestamp is kept when the resolve returns
//    nothing usable;
//  - every YouTube resolve is debited on the shared native ledger before
//    dispatch; a failed or unacknowledged write stops the seed before the
//    next provider request and is never retried;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id,ADMISSION_EXPORTS,LEDGER_TABLES,quotaModule,seedNativeLedger,nativeAdmission,sourceAdmission,ledger,youtubeApi} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'seed-vspo':'ebc07f533dc4be99dc4d1d2cb71c4f9e1840d9b337c8eb5105af54cdc204befa'});
const tables=['channel','channel_platform_link'];
const ARGV=['node','worker','seed-vspo'];
const MEMBERS=32,WITH_TWITCH=29;
const GENERIC_AVATAR='https://yt3.ggpht.com/e_Vc-qiRBWmj9PaysPGhh9b2bn5YDLs-FhmqDwZTiog6umosQzQEa7phbJwz4eaZsGwzfFze=s800-c-k-c0x00ffffff-no-rj';

test('seed-vspo native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-seed-vspo',tables,d1Only:LEDGER_TABLES,extraSchema:workerCommandsSchemaStatements,modules:[quotaModule],entry:`
  export {createD1RosterSeedStore} from './apps/worker/src/lib/commands/d1-roster-seed.ts';
  export {runSeedVspo as run} from './apps/worker/src/cli/seed-vspo.ts';
  export {runSeedVspo as original} from 'source:seed-vspo';
  ${ADMISSION_EXPORTS}`});
 const {r,f,d1,pg,put,meter,meters,hooks,source}=h;
 const signal=()=>new AbortController().signal;
 let quota,baseline;
 // The Twitch adapter keeps its app token for the process, so only the first run exchanges one.
 const drain=()=>{const out=h.drain();return {...out,requests:out.requests.filter(x=>x!=='twitch:oauth')};};
 const store=()=>r.createD1RosterSeedStore(h.binding);
 const original=async()=>{process.argv=[...ARGV];sourceAdmission(h);await source(()=>r.original({signal:signal()}));return drain();};
 const native=async()=>{process.argv=[...ARGV];quota=nativeAdmission(h);f.pgCalls=0;await r.run({signal:signal(),store:store()});await quota.drain();assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 /** Logical state: channels by slug, links by account with the slug they point at (ids are generated per store). */
 const state=async()=>{
  const channels='slug,display_name,description,country,primary_platform,avatar_url,banner_url,is_active,review_status,accent_color,generation,legacy_team,debut_date,birthday,x_handle,signature_games,aliases,fanmark,sub_x_handle';
  const stamp=c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`;
  const shape=rows=>rows.map(row=>({...row,is_active:!!row.is_active,signature_games:typeof row.signature_games==='string'?JSON.parse(row.signature_games):row.signature_games,aliases:typeof row.aliases==='string'?JSON.parse(row.aliases):row.aliases}));
  const links='c.slug,l.platform,l.platform_channel_id,l.platform_handle,l.poll_interval_seconds';
  // Sorted here: PostgreSQL orders the platform enum by declaration, SQLite by text.
  const byAccount=rows=>rows.sort((a,b)=>(a.platform+' '+a.platform_channel_id<b.platform+' '+b.platform_channel_id?-1:1));const bySlug=rows=>rows.sort((a,b)=>a.slug<b.slug?-1:1);
  return {
   target:{channels:bySlug(shape((await d1.prepare('SELECT '+channels+',created_at,updated_at,media_refreshed_at FROM public__channel').all()).results)),links:byAccount((await d1.prepare('SELECT '+links+',l.discovered_at FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id').all()).results)},
   source:{channels:bySlug(shape((await pg.query('SELECT '+channels+','+['created_at','updated_at','media_refreshed_at'].map(stamp).join(',')+' FROM channel')).rows)),links:byAccount((await pg.query('SELECT '+links+",to_char(l.discovered_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS discovered_at FROM channel_platform_link l JOIN channel c ON c.id=l.channel_id")).rows)},
  };
 };
 const same=async()=>{const s=await state();assert.deepEqual(s.target,s.source);return s.target;};
 const both=async()=>{const expected=await original();meter();const before=await ledger(h);const actual=await native();assert.deepEqual(actual,expected);const rows=await same();
  const after=await ledger(h);assert.equal(after.ordinary-before.ordinary,actual.requests.filter(x=>x.startsWith('/channels')).length,'every YouTube resolve was admitted on the ledger');assert.equal(after.search,before.search);return {...actual,rows};};
 const complete=out=>out.logs.find(line=>line[1]==='seed-vspo: complete')?.[2];

 let y;
 const seed=async()=>{
  await h.reset();await seedNativeLedger(h);y=youtubeApi(f);
  // Every roster member resolves unless a test says otherwise.
  y.channelFor=query=>{const key=query.id??query.handle;const channelId=query.id??('UC'+Buffer.from(key).toString('hex').padEnd(22,'0').slice(0,22));
   return {id:channelId,title:'Channel '+key,description:'説明 '+key,handle:'@'+String(key).toLowerCase(),avatar:'https://yt3.ggpht.com/avatar/'+key,banner:'https://yt3.ggpht.com/banner/'+key,country:'JP'};};
  y.twitchFor=true;
 };
 // Twitch users are synthesized through the intercept so every configured login resolves.
 const twitch=(overrides={})=>(u,path)=>{
  if(path!=='twitch:/helix/users')return overrides.youtube?.(u,path)??null;
  const login=u.searchParams.get('login');if(overrides.twitch){const custom=overrides.twitch(login);if(custom!==undefined)return custom;}
  return Response.json({data:[{id:'tw-'+login,login,display_name:login.toUpperCase(),description:'',profile_image_url:'https://static-cdn.jtvnw.net/'+login,offline_image_url:''}]});
 };
 const channel=(n,slug,over={})=>({id:id(n),slug,display_name:'Old '+slug,primary_platform:'twitch',review_status:'pending',is_active:false,created_at:'2026-01-01T00:00:00.000000Z',updated_at:'2026-01-01T00:00:00.000000Z',...over});
 const link=(n,channelN,platform,key,handle=null)=>({id:id(n),channel_id:id(channelN),platform,platform_channel_id:key,platform_handle:handle,discovered_at:'2026-01-01T00:00:00.000000Z',poll_interval_seconds:120});
 try{
  await t.test('empty database: every member, YouTube link and Twitch link is created identically',async()=>{
   await seed();y.intercept=twitch();const out=await both();
   assert.deepEqual(complete(out),{total:MEMBERS,channelsAdded:MEMBERS,channelsUpdated:0,twitchLinksAdded:WITH_TWITCH,failed:0});
   assert.equal(out.rows.channels.length,MEMBERS);assert.equal(out.rows.links.length,MEMBERS+WITH_TWITCH);
   assert.ok(out.rows.channels.every(row=>row.review_status==='approved'&&row.is_active&&row.primary_platform==='youtube'));
   assert.equal(meters.queries.filter(sql=>/^select/i.test(sql)&&/public__channel/.test(sql)).length,0,'no read-then-write round trips');
   baseline={reads:meters.reads,writes:meters.writes};
   t.diagnostic(JSON.stringify({case:'emptySeed',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('re-run: rows are refreshed in place and nothing is duplicated',async()=>{
   await seed();y.intercept=twitch();await both();const again=await both();
   assert.deepEqual(complete(again),{total:MEMBERS,channelsAdded:0,channelsUpdated:MEMBERS,twitchLinksAdded:0,failed:0});
   assert.equal(again.rows.channels.length,MEMBERS);assert.equal(again.rows.links.length,MEMBERS+WITH_TWITCH);
  });
  await t.test('existing rows: metadata is overwritten, usable media is kept, existing links keep their channel',async()=>{
   await seed();
   await put('channel',[
    channel(1,'kaga-sumire',{avatar_url:'https://kept.example/avatar.png',banner_url:'https://old.example/banner.png',media_refreshed_at:'2026-02-02T00:00:00.000000Z',aliases:['old alias'],x_handle:'old'}),
    channel(2,'kaga-nazuna',{avatar_url:'https://old.example/nazuna.png'}),
    channel(3,'another-channel',{review_status:'approved',is_active:true}),
   ]);
   await put('channel_platform_link',[
    link(11,3,'youtube','UCyLGcqYs7RsBb3L0SJfzGYA','@old_handle'),   // sumire's account, owned by another channel
    link(12,2,'youtube','UCiMG6VdScBabPhJ1ZtaVmbw',null),             // nazuna's own link without a handle
    link(13,3,'twitch','tw-kagasumire','oldlogin'),                   // sumire's Twitch account, owned by another channel
   ]);
   // Sumire resolves with YouTube's default avatar and no banner: nothing usable, so media stays untouched.
   y.channels.set('UCyLGcqYs7RsBb3L0SJfzGYA',{id:'UCyLGcqYs7RsBb3L0SJfzGYA',title:'花芽すみれ',description:null,handle:'@sumire',avatar:GENERIC_AVATAR,banner:undefined});
   // Nazuna resolves without a custom URL: the stored NULL handle is left as it is.
   y.channels.set('UCiMG6VdScBabPhJ1ZtaVmbw',{id:'UCiMG6VdScBabPhJ1ZtaVmbw',title:'花芽なずな',description:'新しい説明',handle:undefined,avatar:'https://yt3.ggpht.com/new-nazuna',banner:'https://yt3.ggpht.com/new-banner'});
   y.intercept=twitch();const out=await both();
   assert.deepEqual(complete(out),{total:MEMBERS,channelsAdded:MEMBERS-2,channelsUpdated:2,twitchLinksAdded:WITH_TWITCH-1,failed:0});
   const sumire=out.rows.channels.find(row=>row.slug==='kaga-sumire'),nazuna=out.rows.channels.find(row=>row.slug==='kaga-nazuna');
   assert.equal(sumire.avatar_url,'https://kept.example/avatar.png');assert.equal(sumire.banner_url,null);assert.equal(sumire.media_refreshed_at,'2026-02-02T00:00:00.000000Z');
   assert.equal(sumire.created_at,'2026-01-01T00:00:00.000000Z');assert.equal(sumire.updated_at,h.now);assert.equal(sumire.review_status,'approved');assert.deepEqual(sumire.aliases,['花芽すみれ','かがすみれ','sumire','すみれ']);
   assert.equal(nazuna.avatar_url,'https://yt3.ggpht.com/new-nazuna');assert.equal(nazuna.media_refreshed_at,h.now);
   const owner=key=>out.rows.links.find(row=>row.platform_channel_id===key);
   assert.deepEqual(owner('UCyLGcqYs7RsBb3L0SJfzGYA'),{slug:'another-channel',platform:'youtube',platform_channel_id:'UCyLGcqYs7RsBb3L0SJfzGYA',platform_handle:'@sumire',poll_interval_seconds:120,discovered_at:'2026-01-01T00:00:00.000000Z'});
   assert.equal(owner('UCiMG6VdScBabPhJ1ZtaVmbw').platform_handle,null);assert.equal(owner('tw-kagasumire').slug,'another-channel');assert.equal(owner('tw-kagasumire').platform_handle,'kagasumire');
  });
  await t.test('provider failures are reported per member exactly as the source does',async()=>{
   await seed();
   y.intercept=twitch({
    youtube:(u,path)=>path!=='/channels'?null:u.searchParams.get('id')==='UCgTzsBI0DIRopMylJEDqnog'?Response.json({items:[]}):u.searchParams.get('id')==='UC5LyYg6cCA4yHEYvtUsir3g'?Response.json({error:{errors:[{reason:'backendError'}]}},{status:500}):null,
    twitch:login=>login==='kagasumire'?Response.json({data:[]}):login==='nazunakaga'?Response.json({message:'boom'},{status:500}):undefined,
   });
   const out=await both();
   assert.deepEqual(complete(out),{total:MEMBERS,channelsAdded:MEMBERS-2,channelsUpdated:0,twitchLinksAdded:WITH_TWITCH-3,failed:2});
   assert.ok(out.logs.some(line=>line[0]==='warn'&&line[1]==='seed-vspo: youtube not found'&&line[2].slug==='kogara-toto'));
   assert.ok(out.logs.some(line=>line[0]==='error'&&line[1]==='seed-vspo: failed'&&line[3].slug==='ichinose-uruha'));
   assert.ok(out.logs.some(line=>line[0]==='warn'&&line[1]==='seed-vspo: twitch login not found'&&line[2].slug==='kaga-sumire'));
   assert.ok(out.logs.some(line=>line[0]==='warn'&&line[1]==='seed-vspo: twitch resolve failed'&&line[2].slug==='kaga-nazuna'));
  });
  await t.test('an exhausted ledger denies every resolve before dispatch; a provider quota error is reported per member',async()=>{
   await seed();y.intercept=twitch();await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50675').run();
   const denied=await native();assert.equal(denied.requests.filter(x=>x.startsWith('/channels')).length,5,'five admitted resolves, then denial without HTTP');
   assert.deepEqual(complete(denied),{total:MEMBERS,channelsAdded:5,channelsUpdated:0,twitchLinksAdded:4,failed:MEMBERS-5});assert.equal((await ledger(h)).ordinary,50680);
   await seed();let calls=0;y.intercept=twitch({youtube:(u,path)=>path==='/channels'&&++calls>3?Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403}):null});
   const expected=await original();calls=0;const actual=await native();assert.deepEqual(actual,expected);await same();assert.equal(complete(actual).failed,MEMBERS-3);
  });
  await t.test('a failed member batch leaves neither channel nor link and stops before the next provider request',async()=>{
   await seed();y.intercept=twitch();
   await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__channel_platform_link WHEN NEW.platform_channel_id='UCgTzsBI0DIRopMylJEDqnog' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/fixture failure/);await quota.drain();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   const failed=drain();assert.equal(failed.requests.at(-1),'/channels?id=UCgTzsBI0DIRopMylJEDqnog&part=snippet,brandingSettings','no provider request after the failed write');
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__channel WHERE slug='kogara-toto'").first()).n,0,'the channel upsert rolled back with its link');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__channel').first()).n,2);assert.equal(f.pgCalls,0);
  });
  await t.test('a lost or malformed acknowledgement stops the seed without a retry',async()=>{
   await seed();y.intercept=twitch();let writes=0;hooks.after=(sql,value)=>{if(sql==='batch'&&value.length===2&&++writes===2)throw Error('lost acknowledgement');};
   process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/lost acknowledgement/);await quota.drain();hooks.after=null;const lost=drain();
   assert.equal(lost.requests.filter(x=>x.startsWith('/channels')).length,2);assert.equal((await d1.prepare('SELECT count(*) n FROM public__channel').first()).n,2,'the unacknowledged batch had committed and was not replayed');
   await seed();y.intercept=twitch();hooks.mutate=(value,sql)=>sql==='batch'&&value.length===2?value.map(v=>({...v,results:[]})):value;
   process.argv=[...ARGV];quota=nativeAdmission(h);await assert.rejects(r.run({signal:signal(),store:store()}),/acknowledgement|receipt/);await quota.drain();hooks.mutate=null;
   assert.equal(drain().requests.filter(x=>x.startsWith('/channels')).length,1);
   await seed();y.intercept=twitch();hooks.mutate=(value,sql)=>sql==='batch'&&value.length===1&&/platform_link/.test(meters.queries.at(-1))?value.map(v=>({...v,success:false})):value;
   process.argv=[...ARGV];quota=nativeAdmission(h);await assert.rejects(r.run({signal:signal(),store:store()}),/acknowledgement|receipt/);await quota.drain();hooks.mutate=null;
   assert.equal(drain().requests.filter(x=>x.startsWith('/channels')).length,1,'an unknown Twitch-link outcome also stops the seed');
  });
  await t.test('thousands of unrelated channels and links stay out of the read path; writes use the unique indexes',async()=>{
   await seed();y.intercept=twitch();
   await put('channel',Array.from({length:2000},(_,n)=>channel(1000+n,'unrelated-'+n,{review_status:'approved',is_active:true})));
   await put('channel_platform_link',Array.from({length:2000},(_,n)=>link(5000+n,1000+n,n%2?'youtube':'twitch','acct-'+n,'@h'+n)));
   const plans=[],seen=new Set();
   hooks.before=async(sql,batch)=>{for(const text of batch??[sql]){if(text==='batch'||seen.has(text)||/app_youtube_admission/.test(text))continue;seen.add(text);plans.push('-- '+text.replace(/\s+/g,' ').slice(0,70),...await h.plan(text,...Array((text.match(/\?/g)??[]).length).fill('x'))) ;}};
   const out=await both();hooks.before=null;
   assert.deepEqual(complete(out),{total:MEMBERS,channelsAdded:MEMBERS,channelsUpdated:0,twitchLinksAdded:WITH_TWITCH,failed:0});
   t.diagnostic(JSON.stringify({case:'seedAmong4000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   t.diagnostic(JSON.stringify({case:'queryPlans',plans}));
   // Inserting a channel costs ~2,300 row reads in the existing search-index triggers, with or without
   // other rows. What must not happen is any dependence on table size: the same seed beside 4,000
   // unrelated rows reads and writes what it does on an empty database. (The plan also lists the
   // channel's foreign-key child scans; SQLite runs those only when the key itself changes.)
   assert.ok(Math.abs(meters.reads-baseline.reads)<200,'seed read '+meters.reads+' rows beside 4,000 unrelated rows, '+baseline.reads+' on an empty database');
   assert.ok(Math.abs(meters.writes-baseline.writes)<50,'seed wrote '+meters.writes+' rows against '+baseline.writes);
   assert.ok(plans.some(line=>line.includes('sqlite_autoindex_public__channel_2 (slug=?)')),JSON.stringify(plans));
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();y.intercept=twitch();const expected=await original();const rows=(await state()).source;
   await h.pg.exec('TRUNCATE channel,channel_platform_link');
   process.argv=[...ARGV];sourceAdmission(h);meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);assert.deepEqual((await state()).source,rows);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete roster seed store/);assert.deepEqual(drain().requests,[]);
  });
 }finally{await quota?.drain();process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
