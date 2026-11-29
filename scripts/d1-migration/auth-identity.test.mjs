import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {buildSchema} from './schema.mjs';
import * as authSchema from './auth-identity-schema.mjs';
const {assertAuthIdentityCatalog,authIdentityChildTables,authIdentityDeletionBounds,authIdentityDescendantProbe,authIdentityFamilyCapacity}=authSchema;
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),NOW='2026-09-28T15:30:00.000000Z',q=s=>'"'+s.replaceAll('"','""')+'"';
assert.equal(createHash('sha256').update(readFileSync(new URL('./fixtures/web-auth-callback-source.ts',import.meta.url))).digest('hex'),'02f92ced17a4361b0d9b7dcaf825105aad84f41e9d4934b62adf379fa7fc2410');
// Failure modes and hosted nonactivation were recorded before these tests in auth-identity-plan.md.
test('local verified callback admission and permanent D1 deletion barrier',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-auth-identity-');let pg,mf;const fetch=globalThis.fetch,dev=process.env.TSUBAKI_DEV_AUTH;
 try {
  globalThis.fetch=async()=>{throw Error('Unexpected provider access')};process.env.TSUBAKI_DEV_AUTH='0';
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {createD1ProfileStore,createD1CallbackProfileStore} from './apps/web/lib/auth/d1-profile-store.ts';export {createD1AuthIdentityStore} from './apps/web/lib/auth/d1-auth-identity.ts';export {AUTH_DELETION_BOUNDS} from './packages/db/src/d1/auth-identity.ts';export {getOrCreateProfile} from './apps/web/lib/auth/create-profile.ts';export {loadSession} from './apps/web/lib/auth/session.ts';export {createPostgresProfileStore} from './apps/web/lib/auth/profile-store.ts';export {GET as callback} from './apps/web/app/auth/callback/route.ts';export {GET as sourceCallback} from 'source:callback';export {withQueryAbort} from './packages/db/src/query-abort.ts';export * as sourceSchema from './packages/db/src/schema.ts';`},bundle:true,write:false,format:'esm',platform:'node',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},tsconfig:root+'apps/web/tsconfig.json',plugins:[{name:'offline-auth-boundaries',setup(b){
   b.onResolve({filter:/^source:callback$/},a=>({path:a.path,namespace:'original'}));
   b.onLoad({filter:/.*/,namespace:'original'},()=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/web-auth-callback-source.ts','utf8'),loader:'ts',resolveDir:root+'apps/web/app/auth/callback'}));
   b.onResolve({filter:/^next\/server$/},()=>({path:web.resolve('next/server'),external:true}));
   b.onResolve({filter:/callback-profile-store$/},()=>({path:'selector',namespace:'offline'}));
   b.onResolve({filter:/supabase\/server$/},()=>({path:'auth',namespace:'offline'}));
   b.onResolve({filter:/^postgres$/},()=>({path:'pg',namespace:'offline'}));
   b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'db',namespace:'offline'}));
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='selector'?`export function getCallbackProfileStore(user){globalThis.__identitySelected.push(user.id);return globalThis.__identityFactory(user.id);}`:a.path==='pg'?`export default function(){throw Error('Forbidden network PostgreSQL')}`:a.path==='auth'?`export async function createSupabaseServerClient(){return {auth:{getUser:async()=>{globalThis.__identityAuth.get++;return globalThis.__identityAuth.answer},exchangeCodeForSession:async()=>{globalThis.__identityAuth.exchange++;return globalThis.__identityAuth.answer}}}}`:`export * from './packages/db/src/index.ts';export function getDb(){globalThis.__identityPgCalls++;if(!globalThis.__identityPg)throw Error('Forbidden PostgreSQL fallback');return globalThis.__identityPg}` }));
  }}]});
  writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {NextRequest}=web('next/server'),{PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');pg=new PGlite();await pg.exec("CREATE TYPE user_role AS ENUM('admin','moderator');CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);CREATE TABLE public.channel(id uuid PRIMARY KEY);");
  for(const name of ['user_profile','user_role_assignment']){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+NOW+"'::timestamptz"):''));for(const c of table.constraints.filter(c=>['p','u','c','f'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE public.'+q(name)+'('+defs.join(',')+')');}
  const sourceDb=drizzle(pg,{schema:r.sourceSchema});
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'identity',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'auth-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll("'now'","'"+NOW+"'")).run();
  let calls=0,reads=0,writes=0,bytes=0,before,after,mutate;const raw=new WeakMap(),query=new WeakMap(),wrap=(s,text)=>{const out={bind:(...v)=>wrap(s.bind(...v),text)};raw.set(out,s);query.set(out,text);return out};
  const binding={prepare:text=>wrap(d1.prepare(text.replaceAll("'now'","'"+NOW+"'")),text),batch:async ss=>{calls++;const sql=ss.map(s=>query.get(s)).join('\n');await before?.(sql);const result=await d1.batch(ss.map(s=>raw.get(s)));for(const row of result){reads+=row.meta.rows_read;writes+=row.meta.rows_written;}bytes+=Buffer.byteLength(JSON.stringify(result));await after?.(sql);return mutate?mutate(result):result}};
  const profiles=r.createD1ProfileStore(binding),bridge=r.createD1AuthIdentityStore(binding),native=n=>r.createD1CallbackProfileStore(binding,id(n));
  const reset=n=>{calls=reads=writes=bytes=0;before=after=mutate=null;globalThis.__identityPg=undefined;globalThis.__identityPgCalls=0;globalThis.__identitySelected=[];globalThis.__identityFactory=authId=>r.createD1CallbackProfileStore(binding,authId);globalThis.__identityAuth={get:0,exchange:0,answer:{data:{user:{id:id(n),email:'user'+n+'@example.test',user_metadata:{full_name:'猫 🎵',role:'admin'}}},error:null}}};
  const source=async f=>{globalThis.__identityPg=sourceDb;try{return await f()}finally{globalThis.__identityPg=undefined}};
  const request=(params='code=fixture&next=%2Fmusic',headers={})=>new NextRequest('https://local.example/auth/callback?'+params,{headers});
  const put=async(name,values)=>{const keys=Object.keys(values);return d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>values[k])).run()};
  const count=async(table,where,values)=>(await d1.prepare('SELECT count(*) n FROM '+table+' WHERE '+where).bind(...values).first()).n;
  const create=async n=>(await r.getOrCreateProfile(native(n),{id:id(n),email:'local'+n+'@example.test'},'en')).profile.id;
  const deletion=(auth,profile,op)=>({authId:id(auth),profileId:profile,operationId:id(op)});
  await t.test('actual callback matches frozen PostgreSQL source; only verified Auth UUID is admitted',async()=>{
   reset(101);await pg.query('INSERT INTO auth.users(id) VALUES($1)',[id(101)]);
   const req=request('code=fixture&next=%2Fmusic&userId='+id(999),{'accept-language':'ja'});
   const expected=await source(()=>r.sourceCallback(req));globalThis.__identityAuth.exchange=0;globalThis.__identityPgCalls=0;
   const actual=await r.callback(req);assert.equal(actual.headers.get('location'),expected.headers.get('location'));assert.deepEqual(globalThis.__identitySelected,[id(101)]);assert.equal(globalThis.__identityAuth.exchange,1);assert.equal(globalThis.__identityAuth.get,0);assert.equal(globalThis.__identityPgCalls,0);assert.equal(calls,2);
   const p=(await source(()=>r.createPostgresProfileStore(sourceDb).load(id(101))))[0],n=(await profiles.load(id(101)))[0];assert.deepEqual({...n.profile,id:p.profile.id},p.profile);assert.equal(n.role,null);assert.equal(await count('app_auth_identity','id=?',[id(999)]),0);
   t.diagnostic(JSON.stringify({case:'new callback plus verification read',calls,reads,writes,bytes}));
   for(const [params,answer] of [['next=%2Fmusic',null],['code=bad',{data:{user:null},error:{message:'expired'}}]]){reset(102);if(answer)globalThis.__identityAuth.answer=answer;const expected=await source(()=>r.sourceCallback(request(params))),actual=await r.callback(request(params));assert.equal(actual.headers.get('location'),expected.headers.get('location'));assert.equal(calls,0);assert.deepEqual(globalThis.__identitySelected,[])}
  });
  await t.test('existing callback and normal session preserve roles and never write identity or add Auth calls',async()=>{
   reset(103);const profileId=await create(103);await put('user_role_assignment',{user_id:profileId,role:'moderator'});reset(103);
   const session=await r.loadSession({profileStore:profiles});assert.deepEqual(session.roles,['moderator']);assert.equal(globalThis.__identityAuth.get,1);assert.equal(calls,1);assert.equal(writes,0);
   reset(103);await r.callback(request());assert.equal(globalThis.__identityAuth.exchange,1);assert.equal(calls,2);assert.equal(await count('app_auth_identity','id=?',[id(103)]),1);
   reset(104);const missing=await r.loadSession({profileStore:profiles});assert.equal(missing.profile,null);assert.equal(writes,0);assert.equal(await count('app_auth_identity','id=?',[id(104)]),0);await assert.rejects(r.getOrCreateProfile(profiles,{id:id(104),email:'missing@example.test'},'en'));assert.equal(await count('app_auth_identity','id=?',[id(104)]),0);
  });
  await t.test('same identity races and wrong capability identity retain one profile without privilege escalation',async()=>{
   reset(105);const user={id:id(105),email:'race@example.test',user_metadata:{role:'admin'}};
   const [a,b]=await Promise.all([r.getOrCreateProfile(native(105),user,'ja'),r.getOrCreateProfile(native(105),user,'en')]);assert.equal(a.profile.id,b.profile.id);assert.equal(await count('public__user_profile','supabase_user_id=?',[id(105)]),1);assert.equal((await profiles.load(id(105)))[0].role,null);
   reset(106);await assert.rejects(native(106).insert({supabaseUserId:id(107),username:'other',displayName:'Other'}),/identity/i);assert.equal(calls,0);
   await d1.prepare(`CREATE TRIGGER fixture_abort_profile BEFORE INSERT ON public__user_profile WHEN NEW.supabase_user_id='${id(106)}' BEGIN SELECT RAISE(ABORT,'late profile fixture failure'); END`).run();
   await assert.rejects(native(106).insert({supabaseUserId:id(106),username:'valid106',displayName:'Valid'}));assert.equal(await count('app_auth_identity','id=?',[id(106)]),0);await d1.prepare('DROP TRIGGER fixture_abort_profile').run();
  });
  await t.test('deletion before first admission is permanent and direct insert/update cannot revive it',async()=>{
   reset(108);const command=deletion(108,null,1108);const result=await bridge.deleteIdentity(command);assert.equal(result.authId,id(108));assert.deepEqual(await bridge.deleteIdentity(command),result);assert.deepEqual(await bridge.findDeletion(command),result);
   await assert.rejects(create(108));await assert.rejects(d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(108)).run());await create(109);await assert.rejects(d1.prepare('UPDATE app_auth_identity SET id=? WHERE id=?').bind(id(108),id(109)).run());
   await assert.rejects(d1.prepare('DELETE FROM app_auth_identity_tombstone WHERE auth_id=?').bind(id(108)).run());await assert.rejects(d1.prepare('UPDATE app_auth_identity_tombstone SET operation_id=? WHERE auth_id=?').bind(id(2208),id(108)).run());
   await assert.rejects(d1.prepare('INSERT OR REPLACE INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) VALUES(?,NULL,?)').bind(id(110),id(1108)).run());assert.ok(await bridge.findDeletion(command));
   await assert.rejects(bridge.deleteIdentity({...command,operationId:id(2108)}));await assert.rejects(bridge.deleteIdentity(deletion(110,null,1108)));assert.equal(await count('app_auth_identity_tombstone','auth_id=?',[id(110)]),0);
  });
  await t.test('all account child families cascade atomically and preserve the other account/shared rows',async()=>{
   reset(111);const a=await create(111),b=await create(112);await put('channel',{id:id(301),slug:'auth-fixture',display_name:'Shared',primary_platform:'youtube'});await put('stream',{id:id(302),channel_id:id(301),platform:'youtube',platform_video_id:'auth_stream',title:'Shared',status:'ended'});await put('clip_channel',{id:id(303),platform_channel_id:'auth_clip_channel'});await put('clip_video',{id:id(304),clip_channel_id:id(303),platform_video_id:'auth_clip_video',title:'Shared'});
   const populate=async(user,n)=>{
    await put('user_role_assignment',{user_id:user,role:'moderator'});await put('user_favorite',{user_id:user,channel_id:id(301)});await put('user_music_preference',{user_id:user});await put('stream_note',{user_id:user,stream_id:id(302),body:'private'});await put('stream_watch_progress',{user_id:user,stream_id:id(302)});await put('subtitle_cue_feedback',{user_id:user,platform:'youtube',platform_video_id:'auth_stream',target_lang:'ja',track_revision:id(400+n),source_lang:'en',model:'fixture',cue_start_ms:0,cue_end_ms:100,source_text:'hello',translated_text:'こんにちは',reason:'translation'});await put('user_feedback',{user_id:user,category:'bug',body:'private'});await put('listening_event',{user_id:user});await put('user_clip_favorite',{user_id:user,clip_video_id:id(304)});await put('user_clip_block',{user_id:user,clip_video_id:id(304)});await put('user_clip_channel_block',{user_id:user,clip_channel_id:id(303)});await put('user_playlist',{id:id(500+n),user_id:user,playlist_type:'stream',name:'Private'});await put('user_playlist_item',{playlist_id:id(500+n),stream_id:id(302)});
   };
   await populate(a,1);await populate(b,2);reset(111);await assert.rejects(bridge.deleteIdentity(deletion(111,b,1111)));assert.equal(await count('public__user_profile','id=?',[a]),1);
   reset(111);const command=deletion(111,a,1111),deleted=await bridge.deleteIdentity(command);assert.equal(deleted.profileId,a);assert.equal(calls,1);t.diagnostic(JSON.stringify({case:'13 descendants atomic deletion',calls,reads,writes,bytes}));
   for(const table of authIdentityChildTables){assert.equal(await count('public__'+table,'user_id=?',[a]),0,table);assert.equal(await count('public__'+table,'user_id=?',[b]),1,table)}assert.equal(await count('public__user_playlist_item','playlist_id=?',[id(501)]),0);assert.equal(await count('public__user_playlist_item','playlist_id=?',[id(502)]),1);assert.equal(await count('public__channel','id=?',[id(301)]),1);
   await assert.rejects(put('stream_note',{user_id:a,stream_id:id(302),body:'late'}));await assert.rejects(native(111).insert({supabaseUserId:id(111),username:'late111',displayName:'Late'}));assert.deepEqual(await profiles.load(id(111)),[]);
  });
  await t.test('late callback versus deletion and writes both serialize behind the terminal barrier',async()=>{
   reset(113);const profileId=await create(113);const captured=native(113);await bridge.deleteIdentity(deletion(113,profileId,1113));const response=await r.callback(request());assert.match(response.headers.get('location'),/profile_setup_pending/);await assert.rejects(captured.insert({supabaseUserId:id(113),username:'late113',displayName:'Late'}));
   reset(114);await Promise.allSettled([create(114),bridge.deleteIdentity(deletion(114,null,1114))]).then(async results=>{
    // A null pair is valid only before a profile exists. If admission won, an operator must capture that profile and retry with the corrected pair.
    if(results[1].status==='rejected'){const p=(await profiles.find(id(114)))[0];await bridge.deleteIdentity(deletion(114,p.id,1114))}
   });assert.equal(await count('app_auth_identity','id=?',[id(114)]),0);assert.equal(await count('public__user_profile','supabase_user_id=?',[id(114)]),0);
  });
  await t.test('forced late cascade failure rolls the entire tombstone and profile deletion back',async()=>{
   reset(115);const profileId=await create(115);await put('listening_event',{user_id:profileId});await d1.prepare(`CREATE TRIGGER fixture_abort_delete BEFORE DELETE ON public__listening_event WHEN OLD.user_id='${profileId}' BEGIN SELECT RAISE(ABORT,'late fixture failure'); END`).run();
   await assert.rejects(bridge.deleteIdentity(deletion(115,profileId,1115)));assert.equal(await count('app_auth_identity_tombstone','auth_id=?',[id(115)]),0);assert.equal(await count('app_auth_identity','id=?',[id(115)]),1);assert.equal(await count('public__listening_event','user_id=?',[profileId]),1);await d1.prepare('DROP TRIGGER fixture_abort_delete').run();
  });
  // Review round 1 (#7): an ordinary active account (1,000 history events + 1
  // favorite) exceeded the old 1,000-descendant bound and could not be deleted.
  // Failure modes recorded before these tests:
  // - an account the application can produce (every capped family at its cap)
  //   is refused or split -> it must delete in ONE atomic batch;
  // - a family without an application cap (watch history, clip/channel blocks)
  //   makes any single-batch bound reachable -> a larger account is sealed in
  //   one atomic batch (barrier, identity removal, no profile for the Auth UUID,
  //   no shared playlist, no admin-visible feedback) and drained in bounded,
  //   re-runnable steps to zero; an unknown step outcome is resolved by the
  //   same command, never a different one;
  // - a drain record cannot be forged for a live account, redirected or dropped
  //   while rows remain; a seal or step that fails rolls back entirely.
  const seq=n=>JSON.stringify(Array(n).fill(0)),gen=g=>`printf('00000000-0000-4000-a%03d-%012d',${g},key)`,bulk=(sql,...v)=>d1.prepare(sql).bind(...v).run();
  const families=[...authIdentityChildTables,'user_playlist_item'];
  const familyCounts=async profileId=>{const out={};for(const table of authIdentityChildTables)out[table]=await count('public__'+table,'user_id=?',[profileId]);out.user_playlist_item=(await d1.prepare('SELECT count(*) n FROM public__user_playlist p JOIN public__user_playlist_item i ON i.playlist_id=p.id WHERE p.user_id=?').bind(profileId).first()).n;return out;};
  const total=counts=>Object.values(counts).reduce((n,v)=>n+v,0);
  // Every capped family at its application cap; `watch`/`blocks` add rows to two uncapped families.
  const populateMaximal=async(profileId,g,{watch=0,blocks=0}={})=>{
   await bulk(`INSERT INTO public__channel(id,slug,display_name,primary_platform) SELECT ${gen(g)},'cap-${g}-'||key,'Cap','youtube' FROM json_each(?)`,seq(1012));
   await bulk(`INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) SELECT ${gen(g+1)},?,'youtube','cap${g}s'||key,'s','ended' FROM json_each(?)`,id(301),seq(Math.max(50,watch)));
   await bulk(`INSERT INTO public__clip_video(id,clip_channel_id,platform_video_id,title) SELECT ${gen(g+2)},?,'cap${g}c'||key,'c' FROM json_each(?)`,id(303),seq(2000));
   await bulk(`INSERT INTO public__performance(id,primary_channel_id,platform,platform_video_id,performance_type,title_raw) SELECT ${gen(g+3)},?,'youtube','cap${g}p'||key,'original','p' FROM json_each(?)`,id(301),seq(200));
   if(blocks)await bulk(`INSERT INTO public__clip_channel(id,platform_channel_id) SELECT ${gen(g+4)},'cap${g}cc'||key FROM json_each(?)`,seq(blocks));
   await bulk('INSERT INTO public__listening_event(user_id) SELECT ? FROM json_each(?)',profileId,seq(1000));
   await bulk("INSERT INTO public__stream_note(user_id,stream_id,body) SELECT ?,?,'n' FROM json_each(?)",profileId,id(302),seq(5000));
   await bulk("INSERT INTO public__subtitle_cue_feedback(user_id,platform,platform_video_id,target_lang,track_revision,source_lang,model,cue_start_ms,cue_end_ms,source_text,translated_text,reason) SELECT ?,'youtube','auth_stream','ja',?,'en','fixture',key,key+1,'a','b','translation' FROM json_each(?)",profileId,id(400+g),seq(500));
   await bulk(`INSERT INTO public__user_clip_favorite(user_id,clip_video_id) SELECT ?,${gen(g+2)} FROM json_each(?)`,profileId,seq(2000));
   await bulk(`INSERT INTO public__user_favorite(user_id,channel_id) SELECT ?,${gen(g)} FROM json_each(?)`,profileId,seq(1012));
   await bulk("INSERT INTO public__user_feedback(user_id,category,body) SELECT ?,'bug','b' FROM json_each(?)",profileId,seq(30));
   await put('user_music_preference',{user_id:profileId});for(const role of ['admin','moderator'])await put('user_role_assignment',{user_id:profileId,role});
   await bulk(`INSERT INTO public__user_playlist(id,user_id,playlist_type,name) SELECT ${gen(g+5)},?,CASE WHEN key<50 THEN 'music' ELSE 'stream' END,'p'||key FROM json_each(?)`,profileId,seq(100));
   await bulk(`INSERT INTO public__user_playlist_item(playlist_id,performance_id) SELECT printf('00000000-0000-4000-a%03d-%012d',${g+5},p.key),printf('00000000-0000-4000-a%03d-%012d',${g+3},q.key) FROM json_each(?) p,json_each(?) q`,seq(50),seq(200));
   await bulk(`INSERT INTO public__user_playlist_item(playlist_id,stream_id) SELECT printf('00000000-0000-4000-a%03d-%012d',${g+5},50+p.key),printf('00000000-0000-4000-a%03d-%012d',${g+1},q.key) FROM json_each(?) p,json_each(?) q`,seq(50),seq(50));
   if(watch)await bulk(`INSERT INTO public__stream_watch_progress(user_id,stream_id) SELECT ?,${gen(g+1)} FROM json_each(?)`,profileId,seq(watch));
   if(blocks)await bulk(`INSERT INTO public__user_clip_channel_block(user_id,clip_channel_id) SELECT ?,${gen(g+4)} FROM json_each(?)`,profileId,seq(blocks));
  };
  await t.test('capacity inventory: every account family has its enforced cap or is named uncapped; the direct bound covers every cap',async()=>{
   assert.deepEqual(authIdentityFamilyCapacity.map(f=>f.family).sort(),[...families].sort());
   assert.deepEqual(authIdentityFamilyCapacity.filter(f=>f.cap===null).map(f=>f.family).sort(),['stream_watch_progress','user_clip_block','user_clip_channel_block']);
   const sum=authIdentityFamilyCapacity.reduce((n,f)=>n+(f.cap??0),0);assert.equal(sum,22145);
   assert.deepEqual(authIdentityDeletionBounds,{direct:25000,step:5000});assert.deepEqual({...r.AUTH_DELETION_BOUNDS},{...authIdentityDeletionBounds},'store receipts and schema share one bound');assert.ok(authIdentityDeletionBounds.direct>=sum,'every capped family at its cap fits one atomic batch');
   for(const f of authIdentityFamilyCapacity){
    assert.ok(typeof f.enforcedBy==='string'&&f.enforcedBy.length>0,f.family);
    for(const [file,text] of f.evidence??[])assert.ok(readFileSync(root+file,'utf8').includes(text),`${f.family} cap evidence ${file}: ${text}`);
    if(f.primaryKey)assert.deepEqual(catalog.tables.find(x=>x.name===f.family).constraints.find(c=>c.kind==='p').columns,f.primaryKey,f.family);
    assert.ok(f.cap===null||(f.evidence?.length||f.primaryKey),f.family+' cap has evidence');
   }
   assert.deepEqual(catalog.enums.find(e=>e.name==='user_role').labels,['admin','moderator']);
   reset(116);const profileId=await create(116);
   for(const table of authIdentityChildTables){const plan=await d1.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM public__'+table+' WHERE user_id=? LIMIT 25001').bind(profileId).all();assert.ok(plan.results.some(r=>/USING.*INDEX/.test(r.detail)),table+' indexed bound')}
   const changed=structuredClone(catalog);changed.tables.push({schema:'public',name:'new_user_child',constraints:[{kind:'f',refSchema:'public',refTable:'user_profile',columns:['user_id'],refColumns:['id'],deleteAction:'c'}]});assert.throws(()=>assertAuthIdentityCatalog(changed),/drift|inventory/i);
  });
  await t.test('reviewer boundary: 1,000 listening events and one favorite delete in one atomic batch',async()=>{
   reset(116);const profileId=await create(116);await bulk('INSERT INTO public__listening_event(user_id) SELECT ? FROM json_each(?)',profileId,seq(1000));await put('user_favorite',{user_id:profileId,channel_id:id(301)});
   reset(116);const command=deletion(116,profileId,1116),deleted=await bridge.deleteIdentity(command);
   assert.equal(calls,1);assert.equal(deleted.draining,false);assert.equal(total(await familyCounts(profileId)),0);assert.equal(await count('public__user_profile','id=?',[profileId]),0);assert.equal(await count('app_auth_identity','id=?',[id(116)]),0);
   t.diagnostic(JSON.stringify({case:'1,000 history + 1 favorite, one batch',calls,reads,writes,bytes}));
  });
  await t.test('a maximal account (every capped family at its cap, 25,000 rows) deletes atomically in one batch',async()=>{
   reset(120);const profileId=await create(120);await populateMaximal(profileId,10,{watch:2855});
   const before=await familyCounts(profileId);for(const f of authIdentityFamilyCapacity)if(f.cap!==null)assert.equal(before[f.family],f.cap,f.family+' at its cap');
   assert.equal(total(before),25000);
   reset(120);const started=performance.now(),deleted=await bridge.deleteIdentity(deletion(120,profileId,1120)),ms=Math.round(performance.now()-started);
   assert.equal(calls,1);assert.equal(deleted.draining,false);assert.equal(total(await familyCounts(profileId)),0);assert.equal(await count('public__user_profile','id=?',[profileId]),0);
   assert.ok(writes<=25100&&reads<=150000,JSON.stringify({reads,writes}));
   t.diagnostic(JSON.stringify({case:'25,000-row maximal account, one atomic batch (local workerd)',calls,reads,writes,bytes,ms}));
  });
  await t.test('an account above the direct bound is sealed atomically, then drained in bounded re-runnable steps to zero',async()=>{
   reset(121);const profileId=await create(121);await populateMaximal(profileId,20,{watch:3000,blocks:7000});
   reset(122);const other=await create(122);await put('stream_watch_progress',{user_id:other,stream_id:'00000000-0000-4000-a021-000000000000'});await put('user_clip_channel_block',{user_id:other,clip_channel_id:'00000000-0000-4000-a024-000000000000'});
   const token='shared-token-121';await d1.prepare("UPDATE public__user_playlist SET share_token=?,visibility='unlisted' WHERE id='00000000-0000-4000-a025-000000000000'").bind(token).run();
   assert.equal(total(await familyCounts(profileId)),32145);
   const command=deletion(121,profileId,1121);reset(121);const sealed=await bridge.deleteIdentity(command);
   assert.equal(calls,1);assert.equal(sealed.draining,true);assert.deepEqual([sealed.authId,sealed.profileId,sealed.operationId],[id(121),profileId,id(1121)]);
   assert.ok(writes<=200,'the seal is bounded: '+writes);t.diagnostic(JSON.stringify({case:'seal of a 32,145-row account',calls,reads,writes,bytes}));
   // Sealed: the barrier exists, the Auth UUID has no identity and no profile, so no session reaches the rows.
   assert.equal(await count('app_auth_identity','id=?',[id(121)]),0);assert.equal(await count('app_auth_identity_tombstone','auth_id=?',[id(121)]),1);
   assert.equal(await count('public__user_profile','supabase_user_id=?',[id(121)]),0);assert.deepEqual(await profiles.load(id(121)),[]);assert.deepEqual(await profiles.find(id(121)),[]);
   const parked=await d1.prepare('SELECT supabase_user_id AS key FROM public__user_profile WHERE id=?').bind(profileId).first();assert.notEqual(parked.key,id(121));assert.equal(parked.key[14],'8','the parking key is a version-8 UUID no Supabase user can have');
   await assert.rejects(create(121));await assert.rejects(d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(121)).run(),/permanently deleted/);await assert.rejects(d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(parked.key).run());
   // Session lookups exclude a draining profile even if an Auth user ever presents the parking UUID (round 2 #3).
   assert.deepEqual(await profiles.load(parked.key),[]);assert.deepEqual(await profiles.find(parked.key),[]);assert.deepEqual(await r.createD1CallbackProfileStore(binding,parked.key).find(parked.key),[]);
   // Paths that do not start from the owner's session are closed by the seal itself.
   assert.equal(await count('public__user_feedback','user_id=?',[profileId]),0);assert.equal(await count('public__user_playlist','share_token IS NOT NULL AND user_id=?',[profileId]),0);assert.equal(await count('public__user_playlist','share_token=?',[token]),0);
   // A request already in flight at the seal cannot re-share a playlist or add admin-visible feedback.
   await assert.rejects(d1.prepare("UPDATE public__user_playlist SET share_token='late-token' WHERE id='00000000-0000-4000-a025-000000000001'").run(),/being deleted/);
   await assert.rejects(d1.prepare("INSERT INTO public__user_playlist(user_id,playlist_type,name,share_token) VALUES(?,'stream','late','late-token-2')").bind(profileId).run(),/being deleted/);
   await assert.rejects(put('user_feedback',{user_id:profileId,category:'bug',body:'late'}),/being deleted/);
   assert.equal((await bridge.findDeletion(command)).draining,true);reset(121);assert.deepEqual(await bridge.deleteIdentity(command),sealed);assert.equal(writes,0,'an exact replay writes nothing');
   await assert.rejects(bridge.deleteIdentity({...command,operationId:id(2121)}),/conflict/);
   // Drain: bounded steps; one lost reply is resolved by the same command.
   let steps=0,state=sealed,lost=false,maximum={reads:0,writes:0};
   while(state.draining){
    assert.ok(steps<20,'drain terminates');reset(121);steps++;
    if(steps===2&&!lost){lost=true;after=()=>{throw Error('lost drain reply')};await assert.rejects(bridge.drainDeletion(command),/lost/);after=null;continue;}
    state=await bridge.drainDeletion(command);assert.equal(calls,1);maximum={reads:Math.max(maximum.reads,reads),writes:Math.max(maximum.writes,writes)};
    assert.ok(writes<=5100,'one step deletes at most 5,000 rows: '+writes);
   }
   assert.ok(steps>=7,'32,115 rows left after the seal need seven 5,000-row steps: '+steps);t.diagnostic(JSON.stringify({case:'drain of 32,145 rows',steps,maximumPerStep:maximum}));
   assert.equal(total(await familyCounts(profileId)),0);assert.equal(await count('public__user_profile','id=?',[profileId]),0);assert.equal(await count('app_auth_identity','id=?',[parked.key]),0);
   assert.equal(await count('app_auth_identity_tombstone','auth_id=?',[id(121)]),1);assert.equal(await count('app_auth_identity_drain','auth_id=?',[id(121)]),0);
   assert.equal((await bridge.findDeletion(command)).draining,false);reset(121);assert.equal((await bridge.drainDeletion(command)).draining,false);assert.equal(writes,0,'a finished drain is a no-op');
   assert.equal(await count('public__stream_watch_progress','user_id=?',[other]),1);assert.equal(await count('public__user_clip_channel_block','user_id=?',[other]),1);assert.deepEqual((await profiles.load(id(122)))[0].profile.id,other);
  });
  await t.test('drain records cannot be forged for a live account, redirected, or dropped while rows remain',async()=>{
   reset(119);const profileId=await create(119);await bulk("INSERT INTO public__user_playlist(user_id,playlist_type,name) SELECT ?,'stream','empty_'||key FROM json_each(?)",profileId,seq(30000));
   const probe=await d1.prepare('SELECT '+authIdentityDescendantProbe('?1')+' AS n').bind(profileId).all();assert.equal(probe.results[0].n,25001);assert.ok(probe.meta.rows_read<=26000,'the probe stops at the bound: '+probe.meta.rows_read);
   t.diagnostic(JSON.stringify({case:'30,000 empty playlists bounded probe',reads:probe.meta.rows_read}));
   const live=await create(123),parked=id(1123).slice(0,14)+'8'+id(1123).slice(15);
   await assert.rejects(d1.prepare('INSERT INTO app_auth_identity_drain(auth_id,profile_id,operation_id,drain_id) VALUES(?,?,?,?)').bind(id(123),live,id(1123),parked).run());
   const command=deletion(119,profileId,1119),sealed=await bridge.deleteIdentity(command);assert.equal(sealed.draining,true);
   await assert.rejects(d1.prepare('UPDATE app_auth_identity_drain SET profile_id=? WHERE auth_id=?').bind(live,id(119)).run());
   await assert.rejects(d1.prepare('DELETE FROM app_auth_identity_drain WHERE auth_id=?').bind(id(119)).run());
   await assert.rejects(d1.prepare('DELETE FROM app_auth_identity_tombstone WHERE auth_id=?').bind(id(119)).run());
   let steps=0,state=sealed;while(state.draining&&steps<20){steps++;state=await bridge.drainDeletion(command);}
   assert.equal(state.draining,false);assert.ok(steps>=6,'30,000 playlists take six 5,000-row steps: '+steps);assert.equal(await count('public__user_playlist','user_id=?',[profileId]),0);
   assert.equal((await profiles.load(id(123)))[0].profile.id,live);
  });
  await t.test('unknown admission/deletion commits never retry; exact operation reconciles one settled tombstone',async()=>{
   reset(117);after=sql=>{if(/insert into/i.test(sql))throw Error('lost committed admission')};await assert.rejects(create(117),/lost/);assert.equal(calls,2);after=null;assert.equal(await count('app_auth_identity','id=?',[id(117)]),1);const p=(await profiles.find(id(117)))[0];reset(117);after=()=>{throw Error('lost committed deletion')};const command=deletion(117,p.id,1117);await assert.rejects(bridge.deleteIdentity(command),/lost/);assert.equal(calls,1);after=null;assert.equal((await bridge.findDeletion(command)).authId,id(117));assert.equal(await count('public__user_profile','id=?',[p.id]),0);
   reset(118);for(const command of [{authId:'bad',profileId:null,operationId:id(1118)},{authId:id(118),profileId:null,operationId:id(1118),role:'admin'}])await assert.rejects(bridge.deleteIdentity(command));assert.equal(calls,0);await assert.rejects(r.withQueryAbort(AbortSignal.abort(),()=>bridge.deleteIdentity(deletion(118,null,1118))));assert.equal(calls,0);
   reset(118);mutate=rows=>{delete rows[0].meta.rows_written;return rows};await assert.rejects(bridge.deleteIdentity(deletion(118,null,1118)),/receipt/);assert.equal(calls,1);mutate=null;assert.ok(await bridge.findDeletion(deletion(118,null,1118)));
  });
 } finally {await mf?.dispose();await pg?.close();globalThis.fetch=fetch;if(dev===undefined)delete process.env.TSUBAKI_DEV_AUTH;else process.env.TSUBAKI_DEV_AUTH=dev;for(const k of ['__identityAuth','__identityPg','__identityPgCalls','__identityFactory','__identitySelected'])delete globalThis[k];rmSync(dir,{recursive:true,force:true})}
});
