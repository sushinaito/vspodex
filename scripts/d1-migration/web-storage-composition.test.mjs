import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const domains=[
 ['getNotesStore','notes/store','listMy',[id(43),10]],
 ['getAccountSettingsStore','auth/account-settings-store','eligibleChannels',[[id(50)]]],
 ['getListeningHistoryStore','listening-history/store','list',[id(43),10]],
 ['getWatchHistoryStore','watch-history/store','get',[id(43),id(60)]],
 ['getPlaylistAllocationStore','playlists/allocation-store','findFirstPlaylist',[id(43),'music']],
 ['getPlaylistContentStore','playlists/content-store','musicLists',[id(43)]],
 ['getMusicPreferenceStore','music/preference-store','read',[id(43)]],
 ['getMusicPickerStore','music/picker-store','byId',[id(60)]],
 ['getSongCatalogStore','music/catalog-store','detail',[id(60)]],
 ['getAdminSongStore','music/admin-song-store','detail',[id(60)]],
 ['getPerformanceReviewStore','music/performance-review-store','countPendingPerformances',[]],
 ['getChannelPlaylistReadStore','channel-playlists/read-store','list',[id(50)]],
 ['getEventParticipationReadStore','events/participation-store','rows',[id(60)]],
 ['getOgReadStore','og/read-store','thumbnail',['youtube','video-fixture']],
 ['getReleaseNoteStore','release-notes/store','published',[]],
];
test('trusted inactive web composition isolates actual session/actions and blocks PostgreSQL fallback',async t=>{
 const dir=mkdtempSync(tmpdir()+'/native-web-composition-');let mf;const fetch=globalThis.fetch,env={DATABASE_URL:process.env.DATABASE_URL,TSUBAKI_DEV_AUTH:process.env.TSUBAKI_DEV_AUTH,NEXT_PHASE:process.env.NEXT_PHASE,WEB_QUOTA_SAVINGS_ENABLED:process.env.WEB_QUOTA_SAVINGS_ENABLED,WEB_PUBLIC_READ_CACHE_ENABLED:process.env.WEB_PUBLIC_READ_CACHE_ENABLED};
 try{
  globalThis.fetch=async()=>{throw Error('Forbidden provider request')};process.env.DATABASE_URL='postgresql://offline.invalid/fixture';process.env.TSUBAKI_DEV_AUTH='0';globalThis.__compositionPgCalls=0;globalThis.__compositionAuthCalls=0;globalThis.__compositionEffects=[];
  globalThis.__compositionAuthAnswer={data:{user:{id:id(42),email:'fixture@example.test',user_metadata:{role:'admin'}}},error:null};
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`${domains.map(([name,path])=>`export {${name}} from './apps/web/lib/${path}.ts';`).join('')}export {cachedQuery,cachedQueryWithFill} from './apps/web/lib/cached-query.ts';export {createPickerCatalogCache} from './apps/web/lib/music/picker-catalog.ts';export {readPublicData,invalidatePublicReads} from './apps/web/lib/cache/public-read-cache.ts';export {skipBuildTimeQuery} from './apps/web/lib/db/build-time.ts';export {listSongIndex} from './apps/web/lib/music/catalog-queries.ts';export {listMusicTracksForPicker} from './apps/web/lib/music/queries.ts';export {ANON_MUSIC_PICKER_USER_ID} from './apps/web/lib/music/local-pref.ts';export {getCallbackProfileStore} from './apps/web/lib/auth/callback-profile-store.ts';export * from './apps/web/lib/db/native-web-context.ts';export {getDb,createDb,withQueryAbort} from './packages/db/src/index.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export {getSession,loadSession} from './apps/web/lib/auth/session.ts';export {getFavoriteStore} from './apps/web/lib/favorites/store.ts';export * as favorites from './apps/web/lib/favorites/queries.ts';export {toggleFavoriteAction} from './apps/web/lib/actions/favorites.ts';export {GET as callback} from './apps/web/app/auth/callback/route.ts';`},bundle:true,write:false,format:'esm',platform:'node',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},tsconfig:root+'apps/web/tsconfig.json',plugins:[{name:'offline-external-boundaries',setup(b){
   b.onResolve({filter:/^next\/server$/},()=>({path:web.resolve('next/server'),external:true}));
   b.onResolve({filter:/supabase\/server$/},()=>({path:'auth',namespace:'offline'}));
   const aliases={'postgres':'postgres','server-only':'empty','next/cache':'cache','@/lib/cache/revalidate-public':'effects'};b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({postgres:"export default function(){globalThis.__compositionPgCalls++;throw Error('PostgreSQL constructor trap')}",empty:'',auth:"export async function createSupabaseServerClient(){return {auth:{getUser:async()=>{globalThis.__compositionAuthCalls++;return globalThis.__compositionAuthAnswer},exchangeCodeForSession:async()=>{globalThis.__compositionAuthCalls++;return globalThis.__compositionAuthAnswer}}}}",cache:`const values=new Map(),pending=new Map();globalThis.__compositionCache={values,pending,keys:[],clear(){values.clear();pending.clear()},invalidate(tag){for(const[k,v]of values)if(v.tags?.includes(tag))values.delete(k)}};export function unstable_cache(cb,keyParts,opts){return(...args)=>{const key=JSON.stringify([keyParts,args]);globalThis.__compositionCache.keys.push(keyParts);if(globalThis.__compositionStale){globalThis.__compositionFill=cb(...args);return Promise.resolve('stale')}if(values.has(key))return Promise.resolve(values.get(key).value);if(!pending.has(key)){const value=cb(...args).then(value=>{values.set(key,{value,tags:opts.tags});return value}).finally(()=>pending.delete(key));pending.set(key,value)}return pending.get(key)}}export function revalidatePath(path){globalThis.__compositionEffects.push(path)}export function revalidateTag(tag){globalThis.__compositionCache.invalidate(tag)}`,effects:"export function revalidatePublicPath(path){globalThis.__compositionEffects.push(path)}"})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'native-web',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{A:'native-web-a',B:'native-web-b'}}]}),telemetry:{enabled:false}});
  const databases=await Promise.all(['A','B'].map(name=>mf.getD1Database(name)));
  for(const [n,db]of databases.entries()){
   for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
   await db.prepare('INSERT INTO app_auth_identity(id)VALUES(?)').bind(id(42)).run();
   await db.prepare('INSERT INTO public__user_profile(id,supabase_user_id,username,display_name)VALUES(?,?,?,?)').bind(id(43),id(42),'viewer','Viewer '+n).run();
   await db.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES(?,?,?,'youtube',1,'approved')").bind(id(50),'channel-'+n,'Channel '+n).run();
   await db.prepare("INSERT INTO public__song(id,canonical_title,song_type)VALUES(?,?,'cover')").bind(id(70),'Song '+n).run();
   await db.prepare("INSERT INTO public__performance(id,song_id,primary_channel_id,platform,platform_video_id,title_raw,performance_type,review_status,is_active)VALUES(?,?,?,'youtube','fixture','Raw title','cover_video','approved',1)").bind(id(71),id(70),id(50)).run();
  }
  const options=(n,extra={})=>({binding:databases[n],namespace:'fixture-schema-v1-db-'+n,textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,...extra});
  await t.test('native construction is inert; session and real favorite action use only their owning D1',async()=>{
   assert.equal(await r.withNativeWebStorage(options(0),async()=>{const context=r.currentNativeWebContext();assert.equal(Object.isFrozen(context),true);assert.equal(Object.isFrozen(context.options),true);assert.equal('stores' in context,false);return 17}),17);assert.equal(globalThis.__compositionPgCalls,0);assert.equal(globalThis.__compositionAuthCalls,0);
   const replies=await Promise.all(databases.map((_,n)=>r.withNativeWebStorage(options(n),async()=>{
    const session=await r.getSession();assert.equal(session.profile.displayName,'Viewer '+n);assert.deepEqual(session.roles,[]);
    assert.deepEqual(await r.toggleFavoriteAction(id(50),'follow'),{favorited:true});
    const favorites=await r.favorites.listUserFavorites(id(43));assert.equal(favorites.length,1);assert.equal(favorites[0].channel.displayName,'Channel '+n);return session.profile.displayName;
   })));
   assert.deepEqual(replies,['Viewer 0','Viewer 1']);assert.equal(globalThis.__compositionPgCalls,0);
   assert.throws(()=>r.getDb(),/PostgreSQL constructor trap/);assert.equal(globalThis.__compositionPgCalls,1);
  });
  await t.test('all existing ported selectors use the same native binding and stable request stores',async()=>{
   const before=globalThis.__compositionPgCalls;
   await r.withNativeWebStorage(options(0),async()=>{for(const[name,,method,args]of domains){const store=r[name]();assert.equal(store,r[name](),name);await store[method](...args);}});
   assert.equal(globalThis.__compositionPgCalls,before);
  });
  await t.test('ordinary sessions cannot admit identities; callback admits only the verified exchange UUID',async()=>{
   const {NextRequest}=web('next/server'),db=databases[0],before=globalThis.__compositionPgCalls;
   globalThis.__compositionAuthAnswer={data:{user:{id:id(44),email:'new@example.test',user_metadata:{sub:id(99),role:'admin'}}},error:null};
   await r.withNativeWebStorage(options(0),async()=>{
    assert.equal((await r.loadSession()).profile,null);assert.equal(await db.prepare('SELECT count(*) n FROM app_auth_identity').first('n'),1);
    const response=await r.callback(new NextRequest('https://local.example/auth/callback?code=fixture&user_id='+id(99)+'&storage=postgres'));
    assert.match(response.headers.get('location'),/\/welcome$/);assert.equal(await db.prepare('SELECT count(*) n FROM app_auth_identity WHERE id=?').bind(id(44)).first('n'),1);assert.equal(await db.prepare('SELECT count(*) n FROM app_auth_identity WHERE id=?').bind(id(99)).first('n'),0);
    const session=await r.loadSession();assert.ok(session.profile);assert.deepEqual(session.roles,[]);
    await assert.rejects(r.loadSession({profileStore:r.getCallbackProfileStore({id:id(44)})}),/Injected session/);
    process.env.TSUBAKI_DEV_AUTH='1';try{await assert.rejects(r.loadSession(),/verified Supabase/);}finally{process.env.TSUBAKI_DEV_AUTH='0';}
   });
   globalThis.__compositionAuthAnswer={data:{user:{id:id(45)}},error:{message:'expired'}};
   await r.withNativeWebStorage(options(0),async()=>{const response=await r.callback(new NextRequest('https://local.example/auth/callback?code=expired'));assert.match(response.headers.get('location'),/exchange_failed/);assert.equal(await db.prepare('SELECT count(*) n FROM app_auth_identity WHERE id=?').bind(id(45)).first('n'),0);});
   globalThis.__compositionAuthAnswer={data:{user:{id:id(42)}},error:null};assert.equal(globalThis.__compositionPgCalls,before);
  });

  await t.test('cachedQuery isolates warmed source and both native namespaces with same-namespace reuse and tag invalidation',async()=>{
   let reads=0;const query=r.cachedQuery(async()=>{reads++;return r.currentNativeWebContext()?(await r.favorites.listUserFavorites(id(43)))[0].channel.displayName:'source'},['fixture-namespaced'],{revalidate:300,tags:['songs']});
   assert.equal(await query(),'source');const originalKey=globalThis.__compositionCache.keys.at(-1);assert.equal(originalKey.length,2);
   assert.deepEqual(await Promise.all([0,0,1].map(n=>r.withNativeWebStorage(options(n),query))),['Channel 0','Channel 0','Channel 1']);assert.equal(reads,3);
   assert.equal(await r.withNativeWebStorage(options(0),query),'Channel 0');assert.equal(reads,3);
   globalThis.__compositionCache.invalidate('songs');assert.equal(await r.withNativeWebStorage(options(0),query),'Channel 0');assert.equal(reads,4);
   assert.deepEqual((await r.withNativeWebStorage(options(0),()=>r.listSongIndex())).map(row=>row.title),['Song 0']);
   assert.deepEqual((await r.withNativeWebStorage(options(1),()=>r.listSongIndex())).map(row=>row.title),['Song 1']);
  });
  await t.test('public DTO and picker caches partition source and native identities without changing TTL or coalescing',async()=>{
   process.env.WEB_QUOTA_SAVINGS_ENABLED='1';process.env.WEB_PUBLIC_READ_CACHE_ENABLED='1';let reads=0;
   const load=async()=>{reads++;return {label:r.currentNativeWebContext()?(await r.favorites.listUserFavorites(id(43)))[0].channel.displayName:'source'}};
   const read=()=>r.readPublicData('highlights',['same'],load);
   assert.deepEqual(await read(),{label:'source'});assert.deepEqual(await r.withNativeWebStorage(options(0),read),{label:'Channel 0'});assert.deepEqual(await r.withNativeWebStorage(options(1),read),{label:'Channel 1'});assert.equal(reads,3);
   await r.withNativeWebStorage(options(0),read);assert.equal(reads,3);r.invalidatePublicReads('streams');await r.withNativeWebStorage(options(0),read);assert.equal(reads,4);
  });
  await t.test('picker isolates warmed source, coalesces per native namespace and bounds pending namespace capacity',async()=>{
   const load=async()=>({label:r.currentNativeWebContext()?(await r.favorites.listUserFavorites(id(43)))[0].channel.displayName:'source'});
   let pickerReads=0;const picker=r.createPickerCatalogCache(async()=>{pickerReads++;return [await load()]});assert.deepEqual(await picker(),[{label:'source'}]);
   assert.deepEqual(await Promise.all([0,0,1].map(n=>r.withNativeWebStorage(options(n),picker))),[[{label:'Channel 0'}],[{label:'Channel 0'}],[{label:'Channel 1'}]]);assert.equal(pickerReads,3);
   assert.deepEqual((await r.withNativeWebStorage(options(0),()=>r.listMusicTracksForPicker(r.ANON_MUSIC_PICKER_USER_ID))).map(row=>row.title),['Song 0']);
   assert.deepEqual((await r.withNativeWebStorage(options(1),()=>r.listMusicTracksForPicker(r.ANON_MUSIC_PICKER_USER_ID))).map(row=>row.title),['Song 1']);
   let release;const gate=new Promise(resolve=>{release=resolve});let capacityReads=0;const bounded=r.createPickerCatalogCache(async()=>{capacityReads++;await gate;return []});
   const pending=Array.from({length:4},(_,n)=>r.withNativeWebStorage(options(0,{namespace:'capacity-'+n}),bounded));
   await assert.rejects(r.withNativeWebStorage(options(0,{namespace:'capacity-4'}),bounded),/capacity/);assert.equal(capacityReads,4);release();await Promise.all(pending);
  });
  await t.test('native scope rejects nesting, leaked stores, swallowed PostgreSQL fallback and aborted work before dispatch',async()=>{
   const before=globalThis.__compositionPgCalls;let leaked;
   await r.withNativeWebStorage(options(0),async()=>{leaked=r.getFavoriteStore();await assert.rejects(r.withNativeWebStorage(options(1),async()=>null),/Nested/);assert.equal((await leaked.list(id(43)))[0].channelDisplayName,'Channel 0');});
   await assert.rejects(leaked.list(id(43)),/different or completed/);
   await assert.rejects(r.withNativeWebStorage(options(0),async()=>{try{r.getDb()}catch{}return 'not allowed'}),/PostgreSQL storage is unavailable/);
   await assert.rejects(r.withNativeWebStorage(options(0),async()=>r.createDb('postgresql://offline.invalid')),/PostgreSQL storage is unavailable/);
   await assert.rejects(r.withNativeWebStorage(options(0),async()=>{throw Error('fixture body failure')}),/fixture body failure/);assert.equal(r.currentNativeWebContext(),undefined);
   const abort=new AbortController();abort.abort(Error('viewer left'));
   await assert.rejects(r.withNativeWebStorage(options(0),()=>r.withQueryAbort(abort.signal,()=>r.favorites.listUserFavorites(id(43)))),/viewer left/);
   assert.equal(globalThis.__compositionPgCalls,before);
  });
  await t.test('already started stale native cache fill retains bounded context; completed unretained work cannot escape',async()=>{
   let release;const gate=new Promise(resolve=>{release=resolve});let late;
   const query=r.cachedQuery(async()=>{await gate;late=()=>r.getFavoriteStore().list(id(43));return (await late())[0].channelDisplayName},['fixture-stale'],{revalidate:300});
   let sibling;globalThis.__compositionStale=true;try{assert.equal(await r.withNativeWebStorage(options(0),async()=>{sibling=new Promise(resolve=>setTimeout(()=>{try{r.currentNativeWebContext();resolve('escaped')}catch(error){resolve(error.message)}},1));return query()}),'stale');}finally{globalThis.__compositionStale=false;}assert.match(await sibling,/lifetime has ended/);
   release();assert.equal(await globalThis.__compositionFill,'Channel 0');
   let delayed;await r.withNativeWebStorage(options(0),async()=>{delayed=new Promise(resolve=>setTimeout(()=>{try{r.currentNativeWebContext();resolve('escaped')}catch(error){resolve(error.message)}},1))});assert.match(await delayed,/lifetime has ended/);
   const aborted=new AbortController();aborted.abort(Error('foreground gone'));
   const detached=r.cachedQuery(async()=>r.favorites.listUserFavorites(id(43)),['detached-fill'],{revalidate:300});
   assert.equal((await r.withNativeWebStorage(options(0),()=>r.withQueryAbort(aborted.signal,detached)))[0].channel.displayName,'Channel 0');
  });
  // Staging #1335 split cachedQuery into an invoker that also hands back the
  // invocation's own refresh. Under a native scope the entry stays namespaced,
  // a stale answer's fill() is the cache's own D1 refresh, and a fill can never
  // start outside the scope it was read in.
  await t.test('cachedQueryWithFill keeps native namespaces, shares a stale entry refresh in D1 and never fills outside its scope',async()=>{
   const before=globalThis.__compositionPgCalls;let reads=0;
   const query=r.cachedQueryWithFill(async()=>{reads++;return r.currentNativeWebContext()?(await r.favorites.listUserFavorites(id(43)))[0].channel.displayName:'source'},['fixture-with-fill'],{revalidate:60});
   assert.equal((await query()).value,'source');
   assert.deepEqual(await Promise.all([0,1].map(n=>r.withNativeWebStorage(options(n),async()=>(await query()).value))),['Channel 0','Channel 1']);assert.equal(reads,3);
   assert.equal(await r.withNativeWebStorage(options(0),async()=>(await query()).value),'Channel 0');assert.equal(reads,3,'same-namespace reuse');
   globalThis.__compositionStale=true;let refreshed;
   try{refreshed=await r.withNativeWebStorage(options(1),async()=>{const got=await query();assert.equal(got.value,'stale');return got.fill();});}finally{globalThis.__compositionStale=false;}
   assert.equal(refreshed,'Channel 1');assert.equal(await globalThis.__compositionFill,'Channel 1');assert.equal(reads,4,'fill() is the refresh the cache started, not a second read');
   assert.equal(await r.withNativeWebStorage(options(0),async()=>(await query()).fill()),'Channel 0');assert.equal(reads,5,'a warm answer fills with one direct read in its own scope');
   let escaped;await r.withNativeWebStorage(options(0),async()=>{escaped=(await query()).fill;});
   await assert.rejects(escaped());assert.equal(reads,5,'no read starts after the scope');assert.equal(globalThis.__compositionPgCalls,before);
  });
  await t.test('D1 unknown receipts never cause source fallback or automatic retry',async()=>{
   let calls=0;const broken={prepare:databases[0].prepare.bind(databases[0]),async batch(){calls++;throw Error('unknown write acknowledgement')}};const before=globalThis.__compositionPgCalls;
   await assert.rejects(r.withNativeWebStorage(options(0,{binding:broken}),()=>r.getFavoriteStore().insert({userId:id(43),channelId:id(50),displayOrder:2})),/unknown write acknowledgement/);assert.equal(calls,1);assert.equal(globalThis.__compositionPgCalls,before);
   const wrapped=r.cachedQuery(async()=>{try{r.getDb()}catch{}return []},['unsupported-fallback'],{revalidate:300});
   await assert.rejects(r.withNativeWebStorage(options(0),wrapped),/PostgreSQL storage is unavailable/);
   assert.equal([...globalThis.__compositionCache.values.keys()].some(key=>key.includes('unsupported-fallback')),false);
  });
  await t.test('placeholder build guard is source-only and native configuration validates before dispatch',async()=>{
   const oldUrl=process.env.DATABASE_URL;process.env.DATABASE_URL='postgresql://placeholder';process.env.NEXT_PHASE='phase-production-build';
   try{assert.equal(r.skipBuildTimeQuery(),true);await r.withNativeWebStorage(options(0),async()=>{assert.equal(r.skipBuildTimeQuery(),false);assert.equal((await r.getSongCatalogStore().index()).length,1)});}finally{process.env.DATABASE_URL=oldUrl;delete process.env.NEXT_PHASE;}
   assert.throws(()=>r.withNativeWebStorage(options(0,{namespace:''}),async()=>null),/namespace/);assert.throws(()=>r.withNativeWebStorage(options(0,{textProfile:'unknown'}),async()=>null),/profile/i);
  });
 }finally{await mf?.dispose();globalThis.fetch=fetch;for(const[k,v]of Object.entries(env))if(v===undefined)delete process.env[k];else process.env[k]=v;for(const k of Object.keys(globalThis).filter(k=>k.startsWith('__composition')))delete globalThis[k];delete globalThis.__tsukimiPublicReadCacheV1;rmSync(dir,{recursive:true,force:true});}
});
