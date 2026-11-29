import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createHash} from 'node:crypto';
assert.equal(createHash('sha256').update(readFileSync(new URL('./fixtures/web-auth-session-source.ts',import.meta.url))).digest('hex'),'313bd62f1ae3311ae5288b18dbe7987d5b723b6f603c1de9cea75aeb7bd956d3');
assert.equal(createHash('sha256').update(readFileSync(new URL('./fixtures/web-auth-create-profile-source.ts',import.meta.url))).digest('hex'),'6d86fd2e1d6c080d2aa772b6e7643aeea60e1eba2a3fde1ce425505b6b768cc0');
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),NOW='2026-09-28T15:30:00.000000Z';
const q=s=>'"'+s.replaceAll('"','""')+'"';
// Expected account isolation, deadline and finite usage are written first in web-profile-plan.md.
test('actual website profile/session helpers preserve Supabase Auth identity with native D1',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-web-profile-');let pg,mf;const originalFetch=globalThis.fetch,originalEnv=process.env.TSUBAKI_DEV_AUTH;
 try{
  globalThis.fetch=async()=>{throw Error('Unexpected hosted/provider request')};process.env.TSUBAKI_DEV_AUTH='0';
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {createD1ProfileStore} from './apps/web/lib/auth/d1-profile-store.ts';export {getOrCreateProfile} from './apps/web/lib/auth/create-profile.ts';export {loadSession} from './apps/web/lib/auth/session.ts';export {createPostgresProfileStore} from './apps/web/lib/auth/profile-store.ts';export {withActionDeadline} from './apps/web/lib/actions/action-deadline.ts';export {withQueryAbort} from './packages/db/src/query-abort.ts';export {getOrCreateProfile as sourceCreateProfile} from 'source:profile';export {loadSession as sourceSession} from 'source:session';export * as sourceSchema from './packages/db/src/schema.ts';`},bundle:true,write:false,format:'esm',platform:'node',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},tsconfig:root+'apps/web/tsconfig.json',plugins:[{name:'source-and-offline-boundaries',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path,namespace:'original'}));
   b.onLoad({filter:/.*/,namespace:'original'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/web-auth-'+(a.path==='source:profile'?'create-profile':'session')+'-source.ts','utf8'),loader:'ts',resolveDir:root+'apps/web/lib/auth'}));
   b.onResolve({filter:/supabase\/server$/},()=>({path:'auth',namespace:'offline'}));
   b.onResolve({filter:/^postgres$/},()=>({path:'pg',namespace:'offline'}));
   b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'db',namespace:'offline'}));
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:a.path==='pg'?"export default function(){throw Error('Forbidden PostgreSQL network fallback')}" : a.path==='auth'?"export async function createSupabaseServerClient(){return {auth:{getUser:async()=>{globalThis.__profileAuth.calls++;return globalThis.__profileAuth.answer;}}}}":`export * from './packages/db/src/index.ts';export function getDb(){globalThis.__profilePgCalls++;if(!globalThis.__profilePg)throw Error('Forbidden PostgreSQL profile fallback');return globalThis.__profilePg;}`}));
  }}]});
  writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  pg=new PGlite();await pg.exec("CREATE TYPE user_role AS ENUM('admin','moderator');CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);CREATE TABLE public.channel(id uuid PRIMARY KEY);");
  for(const name of ['user_profile','user_role_assignment']){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+NOW+"'::timestamptz"):''));for(const c of table.constraints.filter(c=>['p','u','c','f'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE public.'+q(name)+'('+defs.join(',')+')');}
  const sourceDb=drizzle(pg,{schema:r.sourceSchema});
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'profile',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'profile-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll("'now'","'"+NOW+"'")).run();
  let calls=0,reads=0,writes=0,bytes=0,before,after,mutate;
  const raw=new WeakMap(),queries=new WeakMap(),wrap=(s,text)=>{const out={bind:(...values)=>wrap(s.bind(...values),text)};raw.set(out,s);queries.set(out,text);return out;};
  const binding={prepare:text=>wrap(d1.prepare(text.replaceAll("'now'","'"+NOW+"'")),text),batch:async ss=>{calls++;const text=ss.map(s=>queries.get(s)).join('\n');await before?.(text);const result=await d1.batch(ss.map(s=>raw.get(s)));for(const row of result){reads+=row.meta.rows_read;writes+=row.meta.rows_written;}bytes+=Buffer.byteLength(JSON.stringify(result));await after?.(text);return mutate?mutate(result):result;}};
  const store=r.createD1ProfileStore(binding);
  const reset=async()=>{before=after=mutate=null;for(const n of ['user_role_assignment','user_profile']){await d1.prepare('DELETE FROM public__'+n).run();await pg.exec('DELETE FROM public.'+n);}await d1.prepare('DELETE FROM app_auth_identity').run();await pg.exec('DELETE FROM auth.users');for(const n of [11,12,13]){await d1.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(n)).run();await pg.query('INSERT INTO auth.users(id) VALUES($1)',[id(n)]);}calls=reads=writes=bytes=0;globalThis.__profilePg=undefined;globalThis.__profilePgCalls=0;globalThis.__profileAuth={calls:0,answer:{data:{user:{id:id(11),email:'private@example.test',user_metadata:{role:'admin'}}},error:null}};};
  const source=async run=>{globalThis.__profilePg=sourceDb;try{return await run();}finally{globalThis.__profilePg=undefined;}};
  const put=async(name,values)=>{const keys=Object.keys(values),table=catalog.tables.find(t=>t.name===name);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+') VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>values[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const v=values[k];return table.columns.find(c=>c.name===k).type==='jsonb'&&v!==null?JSON.stringify(v):v;})).run();};
  const profile=(n,user,extra={})=>put('user_profile',{id:id(n),supabase_user_id:id(user),username:'viewer_'+n,display_name:'Viewer '+n,...extra});
  const assertNoNativeFallback=()=>assert.equal(globalThis.__profilePgCalls,0);
  const session=()=>r.loadSession({profileStore:store});
  await t.test('inert construction and authenticated user/roles preserve exact current DTOs',async()=>{
   await reset();r.createD1ProfileStore(binding);assert.equal(calls,0);
   await profile(1,11,{display_name:'猫 🎵',theme_preference:'unrecognized',bio:'私の紹介',subtitle_appearance:{scale:1.2},ai_subtitle_notice_ack_at:'2026-09-28T01:02:03.123456Z',onboarded_at:NOW});
   for(const role of ['admin','moderator'])await put('user_role_assignment',{user_id:id(1),role});
   const expected=await source(()=>r.sourceSession());globalThis.__profilePgCalls=0;const actual=await session();assert.deepEqual(actual,expected);assert.equal(actual.profile.themePreference,'dark');assert.equal(calls,1);assertNoNativeFallback();assert.equal(actual.profile.aiSubtitleNoticeAckAt instanceof Date,true);assert.deepEqual(actual.profile.subtitleAppearance,{scale:1.2});
   t.diagnostic(JSON.stringify({case:'one profile/two roles',calls,reads,writes,bytes}));
  });
  await t.test('two concurrent verified identities cannot borrow profiles or roles and user metadata never grants admin',async()=>{
   await reset();await profile(1,11);await profile(2,12);await put('user_role_assignment',{user_id:id(1),role:'admin'});
   const [a,b]=await Promise.all([store.load(id(11)),store.load(id(12))]);assert.equal(a[0].profile.id,id(1));assert.equal(a[0].role,'admin');assert.equal(b[0].profile.id,id(2));assert.equal(b[0].role,null);
   globalThis.__profileAuth.answer.data.user.id=id(12);const other=await session();assert.deepEqual(other.roles,[]);assert.equal(other.profile.id,id(2));
   globalThis.__profileAuth.answer.data.user.id=id(13);const missing=await session();assert.equal(missing.profile,null);assert.deepEqual(missing.roles,[]);assertNoNativeFallback();
  });
  await t.test('anonymous and Auth failures perform zero profile work and a late Auth answer cannot dispatch after action expiry',async()=>{
   await reset();globalThis.__profileAuth.answer={data:{user:null},error:null};assert.equal(await session(),null);assert.equal(calls,0);
   globalThis.__profileAuth.answer={data:{user:null},error:{name:'AuthApiError',status:503}};assert.equal(await session(),null);assert.equal(calls,0);
   const pending=Promise.withResolvers();globalThis.__profileAuth.answer=pending.promise;
   await assert.rejects(r.withActionDeadline('profile-fixture',deadline=>r.loadSession({profileStore:store,deadline}),{deadlineMs:20}),/exceeded/);
   pending.resolve({data:{user:{id:id(11)}},error:null});await new Promise(resolve=>setTimeout(resolve,5));assert.equal(calls,0);assertNoNativeFallback();
  });
  await t.test('new OAuth profile uses shared sanitized metadata/avatar/locale and matches the original helper',async()=>{
   await reset();const user={id:id(11),email:'viewer@example.test',user_metadata:{preferred_username:'Été 猫',full_name:'猫'.repeat(220),avatar_url:'https://tracking.invalid/pixel',role:'admin'}};
   const expected=await source(()=>r.sourceCreateProfile(sourceDb,user,'ja')),actual=await r.getOrCreateProfile(store,user,'ja');assert.equal(actual.existing,expected.existing);assert.equal(actual.profile.onboardedAt,null);
   const nr=(await store.load(id(11)))[0],pr=await source(()=>r.createPostgresProfileStore(sourceDb).load(id(11)));assert.deepEqual({...nr.profile,id:pr[0].profile.id},pr[0].profile);assert.equal(nr.role,null);assert.equal(nr.profile.avatarUrl,null);assert.equal(nr.profile.displayName.length,200);assert.equal(nr.profile.username,'ete');assert.equal(nr.profile.uiLanguage,'ja');
  });
  await t.test('metadata cut at a UTF16 boundary preserves PostgreSQL UTF8 wire replacement',async()=>{
   await reset();const user={id:id(11),email:'unicode@example.test',user_metadata:{full_name:'a'.repeat(199)+'🐻'}};
   const expected=await source(()=>r.sourceCreateProfile(sourceDb,user,'en'));assert.ok(expected.profile);
   await r.getOrCreateProfile(store,user,'en');const n=(await store.load(id(11)))[0].profile,p=(await source(()=>r.createPostgresProfileStore(sourceDb).load(id(11))))[0].profile;
   assert.equal(n.displayName,p.displayName);assert.equal(n.displayName,'a'.repeat(199)+'�');
  });
  await t.test('existing profile callback leaves curated metadata and roles intact',async()=>{
   await reset();await profile(1,11,{onboarded_at:NOW,display_name:'Curated',ui_language:'ja'});await put('user_role_assignment',{user_id:id(1),role:'moderator'});
   const user={id:id(11),email:'new@example.test',user_metadata:{full_name:'Replacement',picture:'https://lh3.googleusercontent.com/avatar'}};
   assert.deepEqual(await r.getOrCreateProfile(store,user,'en'),await source(()=>r.sourceCreateProfile(sourceDb,user,'en')));assert.equal(writes,0);assert.equal((await store.load(id(11)))[0].profile.displayName,'Curated');
  });
  await t.test('same-identity callback races preserve one winner while different identities survive username collisions',async()=>{
   await reset();const user={id:id(11),email:'viewer@example.test'};
   const rows=await Promise.all([r.getOrCreateProfile(store,user,'ja'),r.getOrCreateProfile(store,user,'en')]);assert.equal(rows[0].profile.id,rows[1].profile.id);assert.equal((await d1.prepare('SELECT count(*) n FROM public__user_profile').first()).n,1);assert.ok(['ja','en'].includes((await store.load(id(11)))[0].profile.uiLanguage));
   const second=await r.getOrCreateProfile(store,{...user,id:id(12)},'en');assert.notEqual(second.profile.id,rows[0].profile.id);const other=(await store.load(id(12)))[0];assert.match(other.profile.username,/^viewer_[0-9a-f]{8}$/);assert.equal(other.role,null);
  });
  await t.test('five definite username conflicts stop at the original eleven statements',async()=>{
   await reset();await profile(1,12,{username:'viewer'});await profile(2,13,{username:'viewer_00000000'});
   const original=Object.getOwnPropertyDescriptor(globalThis,'crypto');Object.defineProperty(globalThis,'crypto',{configurable:true,value:{randomUUID:()=>id(99)}});
   try{await assert.rejects(r.getOrCreateProfile(store,{id:id(11),email:'viewer@example.test'},'en'),/username/);assert.equal(calls,11);assert.equal((await d1.prepare('SELECT count(*) n FROM public__user_profile').first()).n,2);}finally{Object.defineProperty(globalThis,'crypto',original);}
  });
  await t.test('locale refresh and dev insert preserve original conflict target and never add roles',async()=>{
   await reset();await profile(1,11);await store.refreshLocale(id(1),'ja');await source(()=>r.createPostgresProfileStore(sourceDb).refreshLocale(id(1),'ja'));const a=await store.load(id(11)),b=await source(()=>r.createPostgresProfileStore(sourceDb).load(id(11)));assert.deepEqual(a,b);
   await store.insert({supabaseUserId:id(11),username:'dev_viewer',displayName:'Dev',onboardedAt:new Date(NOW)},'auth');assert.equal((await store.load(id(11)))[0].profile.username,'viewer_1');
   await assert.rejects(store.insert({supabaseUserId:id(12),username:'viewer_1',displayName:'Collision'},'auth'));assert.equal((await d1.prepare('SELECT count(*) n FROM public__user_role_assignment').first()).n,0);
  });
  await t.test('missing admitted identity rejects signup and deleting the local identity reference cascades only that account',async()=>{
   await reset();await profile(1,11);await profile(2,12);await put('user_role_assignment',{user_id:id(1),role:'admin'});
   await d1.prepare('DELETE FROM app_auth_identity WHERE id=?').bind(id(11)).run();await pg.query('DELETE FROM auth.users WHERE id=$1',[id(11)]);
   assert.deepEqual(await store.load(id(11)),await source(()=>r.createPostgresProfileStore(sourceDb).load(id(11))));assert.deepEqual(await store.load(id(11)),[]);assert.equal((await store.load(id(12)))[0].profile.id,id(2));
   await assert.rejects(r.getOrCreateProfile(store,{id:id(11),email:'deleted@example.test'},'en'));await assert.rejects(source(()=>r.sourceCreateProfile(sourceDb,{id:id(11),email:'deleted@example.test'},'en')));
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__user_role_assignment').first()).n,0);
  });
  await t.test('native invalid inputs and expired action reject before dispatch; oversized profiles are errors',async()=>{
   await reset();for(const value of ['bad','',null])await assert.rejects(store.load(value));await assert.rejects(store.insert({supabaseUserId:id(11),username:'viewer',displayName:'Viewer',role:'admin'}));await assert.rejects(store.refreshLocale(id(1),'bad'));await assert.rejects(r.withQueryAbort(AbortSignal.abort(),()=>store.find(id(11))));assert.equal(calls,0);
   await profile(1,11,{bio:'x'.repeat(70000)});await assert.rejects(session(),/bound|limit|receipt/i);assert.equal(calls,1);assertNoNativeFallback();
  });
  await t.test('unknown committed insert, malformed response and lost read never replay or silently fall back',async()=>{
   await reset();after=text=>{if(/insert into/i.test(text))throw Error('lost insertion reply')};await assert.rejects(r.getOrCreateProfile(store,{id:id(11),email:'viewer@example.test'},'ja'));assert.equal(calls,2);assert.equal((await d1.prepare('SELECT count(*) n FROM public__user_profile').first()).n,1);assertNoNativeFallback();
   for(const mode of ['failure','missing','unknown']){await reset();await profile(1,11);mutate=rows=>{if(mode==='failure')rows[0].success=false;else if(mode==='missing')rows[0].results=null;else delete rows[0].meta.rows_read;return rows;};await assert.rejects(session());assert.equal(calls,1);assertNoNativeFallback();}
  });
 }finally{await mf?.dispose();await pg?.close();globalThis.fetch=originalFetch;if(originalEnv===undefined)delete process.env.TSUBAKI_DEV_AUTH;else process.env.TSUBAKI_DEV_AUTH=originalEnv;for(const k of ['__profilePg','__profilePgCalls','__profileAuth'])delete globalThis[k];rmSync(dir,{recursive:true,force:true});}
});
