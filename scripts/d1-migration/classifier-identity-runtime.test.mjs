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
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=dr('@electric-sql/pglite');
const {arrayParser}=dr(dr.resolve('postgres').replace(/index\.js$/,'types.js'));
const NOW='2026-09-28T14:30:00.000000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const q=s=>'"'+s.replaceAll('"','""')+'"';
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const tables=['channel','channel_platform_link','stream','external_streamer','stream_collaborator'];
const ext=(name,over={})=>({rawName:name,platform:'youtube',platformHandle:name,platformChannelId:null,channelUrl:'https://www.youtube.com/@'+name,...over});

test('actual classifier identity boundary preserves source routing, transactions and prompt inputs',async t=>{
  const f={now:Date.parse(NOW),calls:0,bytes:0,reads:0,writes:0,loss:false,malformed:false,before:null};
  globalThis.__identity=f;
  const dir=mkdtempSync(tmpdir()+'/d1-classifier-identity-');
  let pg,mf,r,store,serial=0;
  try {
    const contents=[
      "export {loadRoster,loadHostHandles,discoverExternalCollaborator} from './apps/worker/src/lib/classify/external.ts';",
      "export {createD1ClassifierIdentityStore} from './apps/worker/src/lib/classify/d1-identity.ts';",
      "export {loadRoster as sourceRoster,upsertExternalStreamer as sourceUpsert} from './scripts/d1-migration/fixtures/classifier-external-source.ts';",
      "export {POSTGRES_TEXT_PROFILE,POSTGRES_LOWER_PAIRS} from './packages/db/src/d1/postgres-text-profile.ts';",
      "export {postgresLower} from './packages/db/src/d1/postgres-trigram.ts';",
      "export {drizzle} from 'drizzle-orm/pglite';",
      "export {sql,streamCollaborator} from './packages/db/src/index.ts';"
    ].join('\n');
    const code=await tools('esbuild').build({stdin:{resolveDir:root,contents},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__identity.now]));}static now(){return globalThis.__identity.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};"},plugins:[{name:'no-provider',setup(b){
      b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:db|log)$/},a=>a.importer.includes('/apps/worker/')?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
      b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){throw Error('PostgreSQL fallback forbidden')}":"export const log={info(){},warn(){},error(){},debug(){}};"}));
    }}]});
    writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);
    r=await import(pathToFileURL(dir+'/runtime.mjs').href);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
    mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'identity',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'identity-local'}}]}),telemetry:{enabled:false}});
    const d1=await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE fixture_clock(stamp TEXT,ms INTEGER)').run();
    await d1.prepare('INSERT INTO fixture_clock VALUES(?,?)').bind(NOW,f.now).run();
    const replaceClock=sql=>sql.replaceAll(INGEST_CLOCK_SQL,"(SELECT stamp FROM fixture_clock)").replaceAll(YOUTUBE_CLOCK_MS,"(SELECT ms FROM fixture_clock)");
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){
      const sql=s.sql.startsWith('CREATE TABLE')?s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW+"'").replaceAll(YOUTUBE_CLOCK_MS,String(f.now)):replaceClock(s.sql);
      await d1.prepare(sql).run();
    }
    pg=new PGlite({parsers:{1009:value=>arrayParser(value,v=>v,1009)}});
    for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
    const guard=readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql',import.meta.url),'utf8');
    const begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');
    await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
    for(const table of catalog.tables.filter(t=>t.schema==='public'&&tables.includes(t.name))){
      const defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'"):''));
      for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
      await pg.exec('CREATE TABLE '+q(table.name)+'('+defs.join(',')+')');
      for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
    }
    await pg.exec('ALTER TABLE external_streamer ADD FOREIGN KEY(first_seen_stream_id) REFERENCES stream(id);ALTER TABLE stream_collaborator ADD FOREIGN KEY(stream_id) REFERENCES stream(id);ALTER TABLE stream_collaborator ADD FOREIGN KEY(external_streamer_id) REFERENCES external_streamer(id)');
    const originalQuery=pg.query.bind(pg);
    pg.query=(sql,params,...rest)=>originalQuery(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stamp(f.now)+"'"),params,...rest);
    const originalTransaction=pg.transaction.bind(pg);
    pg.transaction=(fn,...options)=>originalTransaction(async tx=>{
      const query=tx.query.bind(tx);
      tx.query=(sql,params,...rest)=>query(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stamp(f.now)+"'"),params,...rest);
      return fn(tx);
    },...options);

    const wrapPg=db=>new Proxy(db,{get(target,key){if(key==='execute')return async(...a)=>(await target.execute(...a)).rows;if(key==='transaction')return fn=>target.transaction(tx=>fn(wrapPg(tx)));const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
    const pgdb=wrapPg(r.drizzle(pg));
    const record=result=>{f.bytes+=Buffer.byteLength(JSON.stringify(result));for(const row of Array.isArray(result)?result:[result]){f.reads+=row.meta?.rows_read??0;f.writes+=row.meta?.rows_written??0;}};
    const binding={prepare:sql=>{
      const wrap=s=>({__raw:s,bind:(...a)=>{assert.ok(a.length<=100);return wrap(s.bind(...a));},all:async()=>{f.calls++;const out=await s.all();record(out);if(f.loss)throw Error('lost identity read');return f.malformed?{...out,results:[]}:out;}});
      return wrap(d1.prepare(replaceClock(sql)));
    },batch:async items=>{f.calls++;if(f.before){const fn=f.before;f.before=null;await fn();}const out=await d1.batch(items.map(s=>s.__raw));record(out);if(f.loss)throw Error('lost identity command');return f.malformed?out.map(v=>({...v,results:[]})):out;}};
    const insert=async(table,values)=>{
      const keys=Object.keys(values),vs=Object.values(values),source=catalog.tables.find(t=>t.schema==='public'&&t.name===table);
      const array=key=>source.columns.find(c=>c.name===key).type.endsWith('[]');
      await pg.query('INSERT INTO '+q(table)+'('+keys.map(q)+')VALUES('+keys.map((key,i)=>array(key)?'ARRAY(SELECT jsonb_array_elements_text($'+(i+1)+'::jsonb))':'$'+(i+1))+')',vs.map((v,i)=>array(keys[i])&&v!==null?JSON.stringify(v):v));
      await d1.prepare('INSERT INTO public__'+table+'('+keys.map(q)+')VALUES('+keys.map(()=>'?')+')').bind(...vs.map((v,i)=>{const type=source.columns.find(c=>c.name===keys[i]).type;return typeof v==='boolean'?Number(v):v!==null&&(type.endsWith('[]')||type==='jsonb')?JSON.stringify(v):v;})).run();
    };
    const channel=(n,over={})=>insert('channel',{id:id(n),slug:'host'+n,display_name:'Host '+n,primary_platform:'youtube',...over});
    const external=(n,over={})=>insert('external_streamer',{id:id(n),raw_name:'External '+n,platform:'youtube',platform_handle:'external'+n,...over});
    const tickClock=async ms=>{f.now=ms;await d1.prepare('UPDATE fixture_clock SET stamp=?,ms=?').bind(stamp(ms),ms).run();};
    const reset=async()=>{
      f.loss=f.malformed=false;f.before=null;await tickClock(Date.parse(NOW));
      await d1.prepare('DROP TRIGGER IF EXISTS fixture_identity_delay').run();
      await pg.exec('TRUNCATE '+tables.join(','));
      for(const table of ['stream_collaborator','external_streamer','stream','channel_platform_link','channel'])await d1.prepare('DELETE FROM public__'+table).run();
      await channel(1);await insert('stream',{id:id(10),channel_id:id(1),platform:'youtube',platform_video_id:'host_video1',title:'Host stream',status:'live'});
      r=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);
      store=r.createD1ClassifierIdentityStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
      f.calls=f.bytes=f.reads=f.writes=0;
    };
    const sourceDiscover=(value,host=id(10))=>pgdb.transaction(async tx=>{
      const e=await r.sourceUpsert(tx,value,host);
      const stub=await tx.insert(r.streamCollaborator).values({streamId:host,rawName:value.rawName,matchedChannelId:null,externalStreamerId:e.id,matchScore:null,confidence:1,reviewStatus:'pending',source:'regex'}).onConflictDoNothing({target:[r.streamCollaborator.streamId,r.streamCollaborator.rawName]}).returning({id:r.streamCollaborator.id});
      const status=await tx.execute(r.sql`SELECT review_status FROM external_streamer WHERE id=${e.id}::uuid`);
      return {id:e.id,firstSeenStreamId:e.firstSeenStreamId,linked:stub.length>0,approved:status[0]?.review_status==='approved'};
    });
    const state=async native=>{
      const read=async sql=>native?(await d1.prepare(sql.replaceAll(/\b(external_streamer|stream_collaborator)\b/g,'public__$1')).all()).results:(await pg.query(sql)).rows;
      const identities=await read('SELECT raw_name,display_name,platform,channel_url,platform_handle,platform_channel_id,secondary_platform,secondary_handle,secondary_channel_id,review_status,first_seen_stream_id,updated_at FROM external_streamer ORDER BY raw_name');
      for(const row of identities)row.updated_at=stamp(Date.parse(row.updated_at));
      const links=await read('SELECT c.stream_id,c.raw_name,e.raw_name AS owner,c.matched_channel_id,c.match_score,c.confidence,c.review_status,c.source FROM stream_collaborator c LEFT JOIN external_streamer e ON e.id=c.external_streamer_id ORDER BY c.stream_id,c.raw_name');
      return {identities,links};
    };
    const same=async value=>{
      const expected=await sourceDiscover(value),actual=await r.discoverExternalCollaborator(store,value,id(10));
      assert.deepEqual({...actual,id:null},{...expected,id:null});assert.deepEqual(await state(true),await state(false));return actual;
    };

    await t.test('native construction is inert and requires the exact text profile',async()=>{
      await reset();assert.equal(f.calls,0);assert.throws(()=>r.createD1ClassifierIdentityStore(binding,{textProfile:'unknown'}),/profile/i);assert.equal(f.calls,0);
    });
    await t.test('secondary identities win before primary insertion, scoped to platform and case',async()=>{
      await reset();await external(20,{platform:'twitch',platform_handle:'primary',secondary_platform:'youtube',secondary_handle:'K4SEN_yt',secondary_channel_id:'UCknown',review_status:'approved',display_name:'Curated'});
      assert.equal((await same(ext('k4sen_yt'))).id,id(20));
      await same(ext('channel-mentioned',{platformHandle:null,platformChannelId:'ucknown'}));
      await same(ext('K4SEN_yt',{platform:'twitch'}));
      assert.equal((await state(true)).identities.length,2);
    });
    await t.test('source handle/channel/raw lanes and scalar Unicode deduplicate without overwriting curated fields',async()=>{
      await reset();await external(20,{raw_name:'Curated Name',platform:'twitch',platform_handle:'ÄİΣΟΣ𐐀',display_name:'日本語',review_status:'rejected'});
      const row=await same(ext('different label',{platformHandle:'äiσοσ𐐨'}));assert.equal(row.id,id(20));assert.equal(row.approved,false);
      await same(ext('ByChannel',{platformHandle:null,platformChannelId:'UCFirst'}));
      await same(ext('other label',{platformHandle:null,platformChannelId:'ucfirst'}));
      await same(ext('ÉNAME',{platformHandle:null}));await same(ext('éname',{platformHandle:null}));
      assert.equal((await state(true)).identities.length,3);
    });
    await t.test('each row is atomic across independent unique lanes, invalid account and missing host',async()=>{
      await reset();await external(20,{raw_name:'Taken',platform_handle:'old-handle'});
      await assert.rejects(sourceDiscover(ext('Taken',{platformHandle:'new-handle'})),e=>/unique/i.test(String(e.cause??e)));
      await assert.rejects(r.discoverExternalCollaborator(store,ext('Taken',{platformHandle:'new-handle'}),id(10)),/unique/i);
      await same(ext('FollowingValid'));
      const before=await state(true);
      await assert.rejects(sourceDiscover(ext('bad',{platformHandle:'KamitoChannel'})),e=>/check/i.test(String(e.cause??e)));
      await assert.rejects(r.discoverExternalCollaborator(store,ext('bad',{platformHandle:'KamitoChannel'}),id(10)),/check/i);
      await assert.rejects(sourceDiscover(ext('no-host'),id(404)),e=>/foreign key/i.test(String(e.cause??e)));
      await assert.rejects(r.discoverExternalCollaborator(store,ext('no-host'),id(404)),/foreign key/i);
      assert.deepEqual(await state(true),before);
    });


    await t.test('source CHECK runs before primary conflict updates but secondary routing ignores unused input fields',async()=>{
      await reset();await external(20,{platform_handle:'existing'});
      const bad=ext('KamitoChannel',{platformHandle:'existing',channelUrl:'https://example.com/safe'});
      await assert.rejects(sourceDiscover(bad),e=>/check/i.test(String(e.cause??e)));
      await assert.rejects(r.discoverExternalCollaborator(store,bad,id(10)),/check/i);
      await external(21,{platform:'twitch',platform_handle:'other',secondary_platform:'youtube',secondary_handle:'secondary'});
      await same(ext('KamitoChannel',{platformHandle:'secondary',channelUrl:'https://www.youtube.com/@KamitoChannel'}));
    });
    await t.test('both empty platform keys preserve the source raw-name fallback',async()=>{
      await reset();await external(20,{secondary_platform:'twitch',secondary_handle:''});
      const result=await same(ext('empty-keys',{platform:'twitch',platformHandle:'',platformChannelId:''}));
      assert.notEqual(result.id,id(20));
    });
    await t.test('blocked-account CHECK matches source browser recovery and all identifier slots for every writer',async()=>{
      await reset();await external(20,{platform:'twitch',raw_name:'Canonical',platform_handle:'kamito_jp',secondary_platform:'youtube',secondary_handle:'-kamitochannel-2486'});
      const guardTests=readFileSync(new URL('../../packages/db/src/blocked-kamito-account.test.ts',import.meta.url),'utf8');
      const declarations=guardTests.slice(guardTests.indexOf('const browserEquivalentUrls'),guardTests.indexOf('const db = new PGlite'));
      const {equivalentBlockedUrls}=Function(declarations+';return {equivalentBlockedUrls};')();
      const urls=[...equivalentBlockedUrls,'https://www.youtube.com/@-kamitochannel-2486','https://www.youtube.com/@KamitoChannelOther','https://www.youtube.com/?ref=/@KamitoChannel','https://www.youtube.com/#/@KamitoChannel','https://www.youtube.com.evil.example/@KamitoChannel','https://www.%65xample.com/@KamitoChannel','https://example.com/%00','https://example.com/%GG','https://example.com/%ff','https://example.com/'+ 'a'.repeat(8192),'https://www.youtube.com/@Kami\u0085toChannel','https://www.youtube.com/@Kami\u200BtoChannel','https://www.youtube.com/@KamitoChannel','',null];
      for(const column of ['channel_url','secondary_channel_url']){
        for(const url of urls){
          const expected=(await pg.query('SELECT public.is_blocked_kamito_account_url($1) AS blocked',[url])).rows[0].blocked;
          const op=()=>d1.prepare('UPDATE public__external_streamer SET '+column+'=? WHERE id=?').bind(url,id(20)).run();
          if(expected)await assert.rejects(op(),/check/i,JSON.stringify({column,url}));else await op();
        }
        await d1.prepare('UPDATE public__external_streamer SET '+column+'=NULL WHERE id=?').bind(id(20)).run();
      }
      for(const fields of [
        {platform:'youtube',platform_handle:' @KAMITOCHANNEL '},{platform_channel_id:'UCupdgQGFa4Rw7mklVk7wwYg'},
        {secondary_channel_id:'UCupdgQGFa4Rw7mklVk7wwYg'},{secondary_handle:'KamitoChannel'},
        {secondary_handle:'@UCupdgQGFa4Rw7mklVk7wwYg'},{platform:'youtube',secondary_platform:'twitch',raw_name:' @KamitoChannel '},
      ]){
        const entries=Object.entries(fields),sql='UPDATE public__external_streamer SET '+entries.map(([k])=>k+'=?')+' WHERE id=?';
        await assert.rejects(d1.prepare(sql).bind(...entries.map(([,v])=>v),id(20)).run(),/check/i);
      }
      assert.equal((await d1.prepare('SELECT secondary_handle FROM public__external_streamer WHERE id=?').bind(id(20)).first()).secondary_handle,'-kamitochannel-2486');
    });
    await t.test('repeat and concurrent discovery preserve one identity, one chip and existing review',async()=>{
      await reset();await same(ext('Repeat'));const again=await same(ext('Repeat'));assert.equal(again.linked,false);assert.equal(again.firstSeenStreamId,id(10));
      const result=await Promise.all(Array.from({length:6},()=>r.discoverExternalCollaborator(store,ext('Race'),id(10))));
      assert.equal(new Set(result.map(v=>v.id)).size,1);assert.equal(result.filter(v=>v.linked).length,1);
      await d1.prepare("UPDATE public__stream_collaborator SET review_status='rejected' WHERE raw_name='Race'").run();
      assert.equal((await r.discoverExternalCollaborator(store,ext('Race'),id(10))).linked,false);
      assert.equal((await d1.prepare("SELECT review_status FROM public__stream_collaborator WHERE raw_name='Race'").first()).review_status,'rejected');
    });
    await t.test('all writers enforce five Unicode identity indexes; updates and deletions keep keys correct',async()=>{
      await reset();await external(20,{raw_name:'RAWÄ',platform_handle:'HANDLEÄ',platform_channel_id:'CHANNELÄ',secondary_platform:'twitch',secondary_handle:'SECONDÄ',secondary_channel_id:'SECONDIDÄ'});
      const fields={raw_name:'rawä',platform_handle:'handleä',platform_channel_id:'channelä',secondary_handle:'secondä',secondary_channel_id:'secondidä'};
      for(const [field,value] of Object.entries(fields)){
        await assert.rejects(d1.prepare('INSERT INTO public__external_streamer(id,raw_name,'+(field==='raw_name'?'platform_handle':field)+')VALUES(?,?,?)').bind(id(21),field==='raw_name'?value:'Other '+field,field==='raw_name'?'unique':value).run(),/unique/i);
      }
      await d1.prepare("UPDATE public__external_streamer SET platform_handle='replacement' WHERE id=?").bind(id(20)).run();
      await d1.prepare("INSERT INTO public__external_streamer(id,raw_name,platform_handle)VALUES(?,'new owner','handleä')").bind(id(21)).run();
      await assert.rejects(d1.prepare("UPDATE public__external_streamer SET platform_handle='HANDLEÄ' WHERE id=?").bind(id(20)).run(),/unique/i);
      assert.equal((await d1.prepare('SELECT platform_handle FROM public__external_streamer WHERE id=?').bind(id(20)).first()).platform_handle,'replacement');
      await d1.prepare('DELETE FROM public__external_streamer WHERE id=?').bind(id(21)).run();
      await d1.prepare("UPDATE public__external_streamer SET platform_handle='HANDLEÄ' WHERE id=?").bind(id(20)).run();
      assert.equal((await d1.prepare('SELECT count(*) n FROM app_external_identity_key').first()).n,5);
    });
    await t.test('database folded keys equal the pinned PostgreSQL scalar map including every uppercase codepoint',async()=>{
      await reset();
      for(let from=0;from<r.POSTGRES_LOWER_PAIRS.length;from+=80){
        const text=r.POSTGRES_LOWER_PAIRS.slice(from,from+80).map(([n])=>String.fromCodePoint(n)).join('')+'𠮷ßΣΟΣİ';
        await d1.prepare('INSERT INTO public__external_streamer(id,raw_name)VALUES(?,?)').bind(id(20),text).run();
        const actual=(await d1.prepare("SELECT value FROM app_external_identity_key WHERE owner_id=? AND lane='raw_name'").bind(id(20)).first()).value;
        assert.equal(actual,(await pg.query('SELECT lower($1) AS value',[text])).rows[0].value);
        await d1.prepare('DELETE FROM public__external_streamer WHERE id=?').bind(id(20)).run();
      }
    });
    await t.test('lost and malformed acknowledgements retain committed state and never retry',async()=>{
      for(const kind of ['loss','malformed']){
        await reset();f[kind]=true;await assert.rejects(r.discoverExternalCollaborator(store,ext('Uncertain'),id(10)));assert.equal(f.calls,1);
        assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_streamer').first()).n,1);
        assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,1);
      }
    });
    await t.test('late command finalization rolls back identity, chip and derived keys',async()=>{
      await reset();await d1.prepare('CREATE TRIGGER fixture_identity_delay AFTER INSERT ON public__stream_collaborator BEGIN UPDATE fixture_clock SET ms=ms+1500;END').run();
      await assert.rejects(r.discoverExternalCollaborator(store,ext('Expired'),id(10)),/expired/i);
      assert.equal((await d1.prepare('SELECT count(*) n FROM public__external_streamer').first()).n,0);
      assert.equal((await d1.prepare('SELECT count(*) n FROM app_external_identity_key').first()).n,0);
      assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,0);
    });
    await t.test('prompt roster matches active/approval/alias rules and C-collation Unicode ordering',async()=>{
      await reset();await channel(2,{display_name:'日本語',aliases:['JP',null],review_status:'rejected'});await channel(3,{is_active:false});
      await insert('channel_platform_link',{id:id(40),channel_id:id(2),platform:'youtube',platform_channel_id:'UCsecond',platform_handle:'@ÄİΣΟΣ'});
      await insert('channel_platform_link',{id:id(41),channel_id:id(3),platform:'twitch',platform_channel_id:'ignored-id',platform_handle:'ignored'});
      for(const [n,name,status] of [[20,'ÉName','approved'],[21,'𠮷','approved'],[22,'\uE000','approved'],[23,'ÄName','approved'],[24,'  ','approved'],[25,'hidden','pending'],[26,'\t','approved']])await external(n,{display_name:name,aliases:['alias',null],review_status:status});
      const expected=await r.sourceRoster(pgdb),actual=await r.loadRoster(store);
      expected.roster.sort((a,b)=>a.channelId.localeCompare(b.channelId));actual.roster.sort((a,b)=>a.channelId.localeCompare(b.channelId));
      assert.deepEqual(actual,expected);
      assert.deepEqual([...await r.loadHostHandles(store,id(2))],['äiσοσ']);
      assert.deepEqual([...await r.loadHostHandles(pgdb,id(2))],['äiσοσ']);
      t.diagnostic(JSON.stringify({case:'prompt-small',calls:f.calls,bytes:f.bytes,rowsRead:f.reads,rowsWritten:f.writes}));
    });
    await t.test('five-minute roster cache coalesces, respects store boundaries and retries failed loads',async()=>{
      await reset();await Promise.all([r.loadRoster(store),r.loadRoster(store),r.loadRoster(store)]);assert.equal(f.calls,1);
      await r.loadRoster(store);assert.equal(f.calls,1);
      const another=r.createD1ClassifierIdentityStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});await r.loadRoster(another);assert.equal(f.calls,2);
      await tickClock(f.now+299999);await r.loadRoster(store);assert.equal(f.calls,2);
      await tickClock(f.now+1);await r.loadRoster(store);assert.equal(f.calls,3);
      await tickClock(f.now+300000);f.loss=true;await assert.rejects(r.loadRoster(store));const calls=f.calls;f.loss=false;await r.loadRoster(store);assert.equal(f.calls,calls+1);
    });
    await t.test('oversized prompt catalog is withheld; invalid or oversized discovery never starts I/O',async()=>{
      await reset();await assert.rejects(d1.prepare('INSERT INTO public__channel(id,slug,display_name,primary_platform)VALUES(?,?,?,?)').bind(id(2),'host2','x'.repeat(600000),'youtube').run(),/search source text\/profile bound/);
      await external(2,{display_name:'x'.repeat(600000),review_status:'approved'});await external(3,{display_name:'y'.repeat(600000),review_status:'approved'});
      await assert.rejects(r.loadRoster(store),/bound/i);assert.ok(f.bytes<4096,'oversized prompt stays in database');
      const before=f.calls;
      await assert.rejects(r.discoverExternalCollaborator(store,ext('bad\0name'),id(10)),/NUL/i);
      await assert.rejects(r.discoverExternalCollaborator(store,ext('bad\ud800'),id(10)),/Unicode/i);
      await assert.rejects(r.discoverExternalCollaborator(store,ext('x'.repeat(20000)),id(10)),/bound/i);
      assert.equal(f.calls,before);
    });
    await t.test('representative discovery is one finite batch; indexed lookup ignores unrelated names',async()=>{
      await reset();const payload=JSON.stringify(Array.from({length:300},(_,i)=>({id:id(100+i),raw:'Unrelated '+i,handle:'unrelated'+i})));
      await d1.prepare("INSERT INTO public__external_streamer(id,raw_name,platform_handle) SELECT json_extract(value,'$.id'),json_extract(value,'$.raw'),json_extract(value,'$.handle') FROM json_each(?)").bind(payload).run();
      f.calls=f.bytes=f.reads=f.writes=0;await r.discoverExternalCollaborator(store,ext('Representative'),id(10));
      assert.equal(f.calls,1);assert.ok(f.bytes<4096);assert.ok(f.reads<300);assert.ok(f.writes<100);
      t.diagnostic(JSON.stringify({case:'discovery-with300-unrelated',calls:f.calls,bytes:f.bytes,rowsRead:f.reads,rowsWritten:f.writes}));
    });
  } finally {await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__identity;}
});
