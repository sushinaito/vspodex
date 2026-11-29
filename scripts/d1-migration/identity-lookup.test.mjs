import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

// The instant reviewer's identity lookup (Oct 13). D1 refuses a LIKE pattern over 50 bytes (about 16 Japanese
// characters), so a long name failed the lookup and, uncaught, the whole review. It now matches with instr() on a
// term folded like LIKE folded it (ASCII case only), with no pattern limit and nothing to escape.
const root=new URL('../../',import.meta.url).pathname;
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
async function load(){
 const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export * from './packages/db/src/d1/identity-lookup.ts';",loader:'ts'},bundle:true,format:'esm',platform:'node',write:false,logLevel:'silent'});
 const dir=mkdtempSync(tmpdir()+'/d1-identity-');writeFileSync(dir+'/identity.mjs',code.outputFiles[0].text);
 return {dir,module:await import(pathToFileURL(dir+'/identity.mjs'))};
}
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
const long='とても長い名前のメンバーさんですよね';

test('identity lookup: long names, ASCII case, literal wildcards, approved rows only, blank terms',async()=>{
 const {dir,module:m}=await load();const mf=local('identity-lookup');
 try{
  const d1=await mf.getD1Database('DB');
  // Only the columns the lookup reads.
  await d1.prepare('CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,x_handle TEXT,aliases TEXT,slug TEXT,is_active INTEGER,review_status TEXT)').run();
  await d1.prepare('CREATE TABLE public__channel_platform_link(channel_id TEXT,platform TEXT,platform_handle TEXT)').run();
  await d1.prepare('CREATE TABLE public__external_streamer(id TEXT PRIMARY KEY,display_name TEXT,raw_name TEXT,platform TEXT,platform_handle TEXT,secondary_handle TEXT,aliases TEXT,review_status TEXT)').run();
  const ch=(id,name,handle,aliases,slug,active=1,status='approved')=>d1.prepare('INSERT INTO public__channel VALUES(?1,?2,?3,?4,?5,?6,?7)').bind(id,name,handle,aliases,slug,active,status).run();
  const ex=(id,name,raw,handle,aliases,status='approved',second=null)=>d1.prepare("INSERT INTO public__external_streamer VALUES(?1,?2,?3,'twitch',?4,?5,?6,?7)").bind(id,name,raw,handle,second,aliases,status).run();
  await ch('c1','空澄セナ','sumisena','["セナ"]','sumi-sena');
  await ch('c2','Inactive','gone',null,'gone',0);
  await d1.prepare("INSERT INTO public__channel_platform_link VALUES('c1','youtube','@SenaOnYouTube'),('c1','twitch','senaontwitch'),('c2','youtube','@gonechannel')").run();
  await ex('e1',long,long,'longname',null);
  await ex('e2','Shirayuki Reid','Shirayuki Reid','Shirayuki_Reid','["れいど"]');
  await ex('e3','Élise','Élise','elise',null);
  await ex('e4','100%_real','100%_real','pct',null);
  await ex('e5','Pending Person','Pending Person','pending',null,'pending');
  const find=async term=>(await d1.prepare(m.IDENTITY_LOOKUP_SQL).bind(m.identitySearchTerm(term)).all()).results.map(r=>r.id).sort();
  // Over the 50-byte LIKE limit: found, no error.
  assert.deepEqual(await find(long),['e1']);
  // ASCII case-insensitive, as LIKE was; by name, handle, alias or slug.
  assert.deepEqual(await find('SHIRAYUKI'),['e2']);
  assert.deepEqual(await find('shirayuki_reid'),['e2']);
  assert.deepEqual(await find('れいど'),['e2']);
  assert.deepEqual(await find('sumi-sena'),['c1']);
  assert.deepEqual(await find('セナ'),['c1']);
  // A roster member's platform handles, as descriptions tag them (Oct 31: @totokogara found nobody), with or without @.
  assert.deepEqual(await find('@senaonyoutube'),['c1']);
  assert.deepEqual(await find('SenaOnYouTube'),['c1']);
  assert.deepEqual(await find('@senaontwitch'),['c1']);
  assert.deepEqual(await find('@gonechannel'),[]);
  assert.deepEqual(await find('@'),[]);
  // Non-ASCII compared exactly, as LIKE did.
  assert.deepEqual(await find('Élise'),['e3']);
  assert.deepEqual(await find('éLISE'),[]);
  // % and _ are plain characters.
  assert.deepEqual(await find('%_'),['e4']);
  assert.deepEqual(await find('_'),['e2','e4']);
  // Only approved, active identities; a blank term matches nothing.
  assert.deepEqual(await find('Inactive'),[]);
  assert.deepEqual(await find('Pending'),[]);
  assert.deepEqual(await find('   '),[]);
  // Bounded: at most 10 rows.
  for(let i=0;i<12;i++)await ex('m'+i,'Many '+i,'Many '+i,'many'+i,null);
  assert.equal((await d1.prepare(m.IDENTITY_LOOKUP_SQL).bind(m.identitySearchTerm('many')).all()).results.length,10);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});
