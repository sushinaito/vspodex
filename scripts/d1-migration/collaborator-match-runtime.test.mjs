import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {PGlite}=dr('@electric-sql/pglite');
const {pg_trgm}=dr('@electric-sql/pglite/contrib/pg_trgm');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const wordCases=['','a','ab','HAL','a a a','a-b','abc_def','胡桃','胡桃のあ','のあ','鈴木ノリアキ (Suzuki Noriaki)','ÄÉİΣΟΣẞ','𠮷野','a\u0301b','²½①Ⅷ','カ\u3099','\u0345','𞤀','𐐀','猫🦊鳥','La+ Darknesss','@dtto.','Asume Sena','Asumi Sena'];
const hex=values=>values.map(v=>v.startsWith('0x')?v.slice(2):Buffer.from(v).toString('hex')).sort();

test('prepared native collaborator matching executes the real helper with PostgreSQL semantics',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-collaborator-match-');let pg;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:`
   export * from './packages/db/src/d1/postgres-trigram.ts';
   export {createPreparedD1CollaboratorMatchStore} from './apps/worker/src/lib/d1-collaborator-match-store.ts';
   export {verifyCollaboratorMatch} from './apps/worker/src/lib/link-collaborators.ts';
   import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();
  `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs').href);
  pg=new PGlite({extensions:{pg_trgm}});await pg.exec('CREATE EXTENSION pg_trgm');
  await pg.exec(`CREATE TABLE channel(id uuid PRIMARY KEY,display_name text NOT NULL,slug text NOT NULL,is_active boolean NOT NULL,aliases text[],x_handle text,sub_x_handle text);
   CREATE TABLE channel_platform_link(channel_id uuid,platform_handle text);
   CREATE TABLE external_streamer(id uuid PRIMARY KEY,display_name text,raw_name text,aliases text[],platform_handle text,review_status text);`);
  const source={execute:async q=>{const v=r.dialect.sqlToQuery(q);return(await pg.query(v.sql,v.params)).rows;}};
  let catalog,prepared;
  const reset=async()=>{await pg.exec('TRUNCATE channel,channel_platform_link,external_streamer');catalog={channels:[],links:[],externals:[]};};
  const channel=async(n,extra={})=>{const row={id:id(n),display_name:'Person '+n,slug:'person-'+n,is_active:true,aliases:[],x_handle:null,sub_x_handle:null,...extra};catalog.channels.push(row);await pg.query('INSERT INTO channel VALUES($1,$2,$3,$4,$5,$6,$7)',Object.values(row));return row;};
  const link=async(n,handle)=>{const row={channel_id:id(n),platform_handle:handle};catalog.links.push(row);await pg.query('INSERT INTO channel_platform_link VALUES($1,$2)',Object.values(row));};
  const external=async(n,extra={})=>{const row={id:id(n),display_name:'External '+n,raw_name:'External '+n,aliases:[],platform_handle:null,review_status:'approved',...extra};catalog.externals.push(row);await pg.query('INSERT INTO external_streamer VALUES($1,$2,$3,$4,$5,$6)',Object.values(row));return row;};
  const prepare=()=>prepared=r.createPreparedD1CollaboratorMatchStore(catalog,r.POSTGRES_TEXT_PROFILE.id);
  const compare=async(name,suggested=null,host=null)=>{prepare();const expected=await r.verifyCollaboratorMatch(source,name,suggested,host);const actual=await r.verifyCollaboratorMatch(prepared,name,suggested,host);assert.deepEqual(actual,expected,JSON.stringify({name,suggested,host}));return actual;};
  await t.test('padding, word boundaries, scalar casing, multibyte CRC and float4 scores match real pg_trgm',async()=>{
   for(const value of wordCases){const row=(await pg.query('SELECT lower($1) AS lowered,show_trgm($1) AS trigrams',[value])).rows[0];assert.equal(r.postgresLower(value),row.lowered,value);assert.deepEqual(r.postgresTrigrams(value),hex(row.trigrams),value);}
   for(const a of wordCases)for(const b of wordCases){const v=(await pg.query('SELECT similarity($1,$2)::float8 AS score',[a,b])).rows[0].score;assert.equal(r.postgresSimilarity(a,b),v,JSON.stringify([a,b]));}
   assert.equal(r.postgresSimilarity('a','ab'),Math.fround(1/4));
  });
  await t.test('all Unicode scalar lower mappings and word ranges match the pinned local oracle',async()=>{
   // One bounded local query per Unicode plane. No provider data or remote DB.
   for(let plane=0;plane<17;plane++){
    const lo=Math.max(1,plane*65536),hi=Math.min(0x10ffff,(plane+1)*65536-1);
    const rows=(await pg.query(`SELECT n,ascii(lower(chr(n))) AS lowered,cardinality(show_trgm(chr(n)))>0 AS word
     FROM generate_series($1::integer,$2::integer)n WHERE n NOT BETWEEN 55296 AND 57343`,[lo,hi])).rows;
    for(const row of rows){const s=String.fromCodePoint(row.n);assert.equal(r.postgresLower(s),String.fromCodePoint(row.lowered),'case U+'+row.n.toString(16));assert.equal(r.postgresIsAlnum(row.n),row.word,'word U+'+row.n.toString(16));}
   }
  });
  await t.test('suggested CJK shortcut, short ASCII floor, honorifics and exact confidence boundary',async()=>{
   await reset();await channel(1,{display_name:'胡桃のあ',aliases:['胡桃のあ','Noah Kurumi']});await channel(2,{display_name:'Halloween',aliases:['ab']});
   assert.equal((await compare('胡桃さん',id(1)))?.channelId,id(1));assert.equal(await compare('胡桃'),null);assert.equal(await compare('Hal',id(2)),null);assert.equal((await compare('@Noah Kurumiちゃん',id(1)))?.score,1);
   await reset();await channel(1,{display_name:'abc',slug:'irrelevant'});const score=(await compare('ab'))?.score;assert.equal(score,Math.fround(2/5));assert.ok(score>=0.4);
  });
  await t.test('host/org exclusion and active filtering preserve each lane; handles and aliases are included',async()=>{
   await reset();await channel(1,{display_name:'Asumi Sena',slug:'asumi-sena'});await channel(2,{display_name:'inactive',is_active:false,aliases:['Dreaming Star'],x_handle:'@NeedleHandle'});await channel(3,{display_name:'Vspo official',slug:'vspo-official',aliases:['Organization']});await channel(4,{display_name:'Different',sub_x_handle:'@SecondaryMatch'});await link(4,'@PlatformMatch');
   assert.equal(await compare('Asume Sena',id(1),id(1)),null);assert.equal(await compare('Organization',id(3)),null);assert.equal(await compare('Dreaming Star'),null);assert.equal((await compare('Dreaming Star',id(2)))?.channelId,id(2));assert.equal((await compare('@NeedleHandle',id(2)))?.channelId,id(2));assert.equal((await compare('@SecondaryMatch'))?.channelId,id(4));assert.equal((await compare('@PlatformMatch'))?.channelId,id(4));
  });
  await t.test('external matches require approval and exclude every registered host handle',async()=>{
   await reset();await channel(1,{display_name:'Host'});await link(1,'@HostYouTube');await link(1,'HOSTTWITCH');await link(1,null);
   await external(10,{display_name:'Approved Alias',raw_name:'Appropriate',aliases:['かみと'],platform_handle:'@legitimate'});await external(11,{display_name:'Pending Match',review_status:'pending'});await external(12,{display_name:'Rejected Match',review_status:'rejected'});await external(13,{display_name:'Host Copy',platform_handle:'@hostyoutube'});await external(14,{display_name:'Other Host Copy',platform_handle:'@hosttwitch'});
   assert.equal((await compare('かみと',null,id(1)))?.externalStreamerId,id(10));assert.equal((await compare('@legitimate',null,id(1)))?.externalStreamerId,id(10));assert.equal(await compare('Pending Match',null,id(1)),null);assert.equal(await compare('Rejected Match',null,id(1)),null);assert.equal(await compare('Host Copy',null,id(1)),null);
   await link(1,'');await external(15,{display_name:'Empty Handle Match',platform_handle:null});assert.equal(await compare('Empty Handle Match',null,id(1)),null);
  });
  await t.test('exact-first twenty-row substring shortlist and JS anchoring reject phantom infixes',async()=>{
   await reset();for(let n=1;n<=24;n++)await external(n,{display_name:'KamitoCh'+n,raw_name:'KamitoCh'+n});await external(99,{display_name:'  KAMITO  ',raw_name:null});assert.equal((await compare('Kamito'))?.externalStreamerId,id(99));
   await reset();for(const [n,name]of [[1,'eliaSTELlaria'],[2,'sakaKINEss'],[3,'aKIRAdayooooo'],[4,'miuaKUMIya'],[5,'roboCOSAn']])await external(n,{display_name:name,raw_name:name});for(const name of ['Astel','Kine','Kira','kumi','cosa'])assert.equal(await compare(name),null);
   await reset();await external(1,{display_name:'鈴木ノリアキ (Suzuki Noriaki)',raw_name:null});assert.equal((await compare('ノリアキ'))?.externalStreamerId,id(1));
   await reset();await external(1,{display_name:'\tKamito\t',raw_name:null});await external(2,{display_name:'KamitoCh',raw_name:null});assert.equal((await compare('Kamito'))?.externalStreamerId,id(1));
  });
  await t.test('roster outranks external and noise never reaches any store method',async()=>{
   await reset();await channel(1,{display_name:'Kamito',slug:'different'});await external(2,{display_name:'Kamito',raw_name:'Kamito'});assert.equal((await compare('Kamito'))?.kind,'roster');
   const noisy=new Proxy({collaboratorStorage:'prepared-d1'},{get(target,key){if(key==='collaboratorStorage')return target[key];throw Error('noise reached store');}});assert.equal(await r.verifyCollaboratorMatch(noisy,'',null),null);assert.equal(await r.verifyCollaboratorMatch(noisy,'ふるぱ',null),null);
  });
  await t.test('SQL UUID argument normalization and malformed UUID refusal are preserved',async()=>{
   await reset();const canonical='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';await channel(1,{id:canonical,display_name:'Alpha Host',slug:'alpha-host'});prepare();
   for(const formatted of [canonical.toUpperCase(),canonical.replaceAll('-',''),'{'+canonical+'}',canonical.replaceAll('-','').match(/.{4}/g).join('-')]) {assert.equal((await compare('Alpha',formatted))?.score,1);assert.equal(await compare('Alpha Host',null,formatted),null);}
   assert.equal(await compare('Alpha Host',null,canonical.toUpperCase()),null);
   for(const [suggested,host] of [['not-a-uuid',null],[null,'not-a-uuid']]){
    await assert.rejects(()=>r.verifyCollaboratorMatch(source,'Alpha Host',suggested,host));
    await assert.rejects(()=>r.verifyCollaboratorMatch(prepared,'Alpha Host',suggested,host));
   }
  });
  await t.test('prepared context is immutable and rejects wrong profile, malformed Unicode and finite bounds',async()=>{
   await reset();const row=await external(1,{display_name:'Unique Name',raw_name:'Unique Name'});prepare();row.display_name='Changed';row.raw_name='Changed';row.review_status='rejected';assert.equal((await r.verifyCollaboratorMatch(prepared,'Unique Name',null))?.externalStreamerId,id(1));
   assert.throws(()=>r.createPreparedD1CollaboratorMatchStore(catalog,'unknown'),/profile/i);
   for(const invalid of ['\u0000','\ud800','\udc00','𠮷'.repeat(16385)]){assert.throws(()=>r.postgresTrigrams(invalid),/Unicode|NUL|bound/i);}
   assert.throws(()=>r.createPreparedD1CollaboratorMatchStore({...catalog,channels:Array.from({length:513},(_,n)=>({id:id(n),display_name:'x',slug:'x',is_active:true,aliases:[],x_handle:null,sub_x_handle:null}))},r.POSTGRES_TEXT_PROFILE.id),/bound/i);
   assert.throws(()=>r.createPreparedD1CollaboratorMatchStore({...catalog,externals:[{...row,aliases:Array(129).fill('x')}]},r.POSTGRES_TEXT_PROFILE.id),/bound/i);
   assert.throws(()=>r.createPreparedD1CollaboratorMatchStore({...catalog,externals:[row,row]},r.POSTGRES_TEXT_PROFILE.id),/duplicate/i);
   assert.throws(()=>r.createPreparedD1CollaboratorMatchStore({...catalog,externals:[{...row,aliases:Array(128).fill('a'.repeat(8192))}]},r.POSTGRES_TEXT_PROFILE.id),/bound/i);
  });
  t.diagnostic(JSON.stringify({hostedCalls:0,providerCalls:0,unicodeScalarsCompared:1112063,wordPairs:wordCases.length**2,profile:r.POSTGRES_TEXT_PROFILE}));
 }finally{await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
