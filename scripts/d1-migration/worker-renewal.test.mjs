import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild'),{PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',NOW6=NOW.replace('.000Z','.000000Z'),clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const names=['channel','channel_platform_link','clip_channel','websub_subscription'];
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');const q=s=>'"'+s.replaceAll('"','""')+'"';
const prefix='https://www.youtube.com/xml/feeds/videos.xml?channel_id=';
const opts={now:NOW,renewWindowMs:8*3600000,implausibleMs:5*86400000+3600000};
async function oracle(){const pg=new PGlite();try{for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=t.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);for(const c of t.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);await pg.exec(`CREATE TABLE ${q(t.name)} (${defs.join(',')})`);for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}return pg;
}catch(e){await pg.close();throw e;}}

test('native WebSub renewal queue and admitted attempt',async t=>{
  const source=await build({stdin:{resolveDir:root,contents:`import {PgDialect} from 'drizzle-orm/pg-core';import {renewalCandidates} from './apps/worker/src/lib/websub-renewal-policy.ts';export function query(o){return new PgDialect().sqlToQuery(renewalCandidates(new Date(o.now),o.renewWindowMs,o.implausibleMs));}`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],plugins:[{name:'pure-db',setup(b){b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'pure-db',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`export {sql} from 'drizzle-orm';export * from './packages/db/src/websub.ts';`,resolveDir:root}));}}]});
  const dir=mkdtempSync(join(tmpdir(),'d1-renewal-oracle-'));const module=join(dir,'oracle.mjs');writeFileSync(module,source.outputFiles[0].text);const sourceModule=await import(pathToFileURL(module).href);
  let mf,pg;try{
    const native=await build({stdin:{resolveDir:root,contents:`import {selectWebsubRenewals,claimWebsubRenewal} from './packages/db/src/d1/worker-renewal.ts';import {postgresUuidHashSql} from './packages/db/src/d1/postgres-uuid-hash.ts';
      export default {async fetch(request,env){const d=await request.json();let calls=0,metrics=[];
        const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);if(d.lostAck)throw Error('lost renewal acknowledgement');if(d.missingAck)r.results=[];return r;}});
        const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clock)},${JSON.stringify("'"+NOW6+"'")})))};
        try{const a=new AbortController();if(d.aborted)a.abort(Error('fixture aborted'));const options={...d.options,now:new Date(d.options.now)};let result;
          if(d.action==='hash'){result=[];for(const id of d.ids)result.push({id,...await env.DB.prepare('SELECT '+postgresUuidHashSql('e.id')+' AS hash FROM (SELECT ? AS id)e').bind(id).first()});}
          else if(d.action==='select')result=await selectWebsubRenewals(db,options,a.signal);
          else result=await claimWebsubRenewal(db,d.candidate,options,a.signal);
          return Response.json({result,calls,metrics});
        }catch(error){return Response.json({error:error.message,calls,metrics});}}};`},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',nodePaths:[root+'packages/db/node_modules'],metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
    assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'renewal',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'renewal-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');pg=await oracle();for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['websub_subscription','clip_channel','channel_platform_link','channel'])await d1.prepare('DELETE FROM public__'+n).run();await both("INSERT INTO channel(id,slug,display_name,primary_platform)VALUES($1,'fixture','fixture','youtube')",[id(1)]);};
    const seed=async(n,over={})=>{const kind=over.kind??'clips',key='UC'+String(n).padStart(22,'0'),row={kind,id:id(100+n),platformChannelId:key};
      if(kind==='youtube')await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,websub_expires_at,websub_subscribe_attempted_at)VALUES($1,$2,$3,$4,$5,$6)",[row.id,id(1),over.platform??'youtube',key,over.expires??null,over.attempt??null]);
      else await both("INSERT INTO clip_channel(id,platform,platform_channel_id,review_status,websub_expires_at,websub_subscribe_attempted_at)VALUES($1,$2,$3,$4,$5,$6)",[row.id,over.platform??'youtube',key,over.review??'approved',over.expires??null,over.attempt??null]);
      if(over.topic!==false)await both("INSERT INTO websub_subscription(callback_kind,platform_channel_id,topic,verified_at)VALUES($1,$2,$3,$4)",[kind,key,typeof over.topic==='string'?over.topic:prefix+key,NOW]);return row;};
    const call=async(action='select',extras={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({action,options:opts,...extras})})).json();
    const expected=async(o=opts)=>{const q=sourceModule.query(o);return(await pg.query(q.sql,q.params)).rows;};
    const same=async(o=opts)=>{const r=await call('select',{options:o});assert.equal(r.error,undefined);assert.deepEqual(r.result,await expected(o));assert.equal(r.calls,1);return r;};
    await t.test('fixed-width UUID hash equals PostgreSQL for varied canonical UUIDs',async()=>{
      const ids=['00000000-0000-0000-0000-000000000000','ffffffff-ffff-ffff-ffff-ffffffffffff',...Array.from({length:64},(_,n)=>{const h=createHash('sha256').update('renewal-'+n).digest('hex');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20,32);})];
      const r=await call('hash',{ids});assert.equal(r.error,undefined);const p=await pg.query('SELECT id,hashtext(id) AS hash FROM (VALUES '+ids.map(x=>"('"+x+"')").join(',')+')v(id)');assert.deepEqual(r.result,p.rows);
    });
    await t.test('source queue ordering preserves expiring leases, never-attempted fairness, topic repair and both owners',async()=>{
      await setup();await seed(1,{expires:'2026-09-28T16:00:00.000Z',attempt:'2026-09-28T10:00:00.000Z'});await seed(2,{kind:'youtube',expires:'2026-09-28T15:00:00.000Z'});await seed(3);await seed(4,{attempt:'2026-09-28T09:00:00.000Z'});await seed(5,{expires:'2026-09-29T14:30:00.000Z',topic:false});await seed(6,{expires:'2026-09-29T14:30:00.000Z'});await seed(7,{review:'pending'});await seed(8,{platform:'twitch'});await seed(9,{expires:'2026-10-10T00:00:00.000Z'});
      const r=await same();assert.deepEqual(r.result.map(x=>x.id),[102,101,103,105,109,104].map(id));
      await both('UPDATE channel SET is_active=false,review_status=\'rejected\'');await same(); // Renewal source intentionally includes all stream links.
    });
    await t.test('jitter and lease predicates retain strict microsecond boundaries',async()=>{
      await setup();const row=await seed(1);const jitter=(await pg.query('SELECT (hashtext($1)::bigint &2147483647)%600001 AS j',[row.id])).rows[0].j;const boundary=Date.parse(NOW)-3600000-Number(jitter);
      await both('UPDATE clip_channel SET websub_subscribe_attempted_at=$1',[new Date(boundary).toISOString()]);assert.deepEqual((await same()).result,[]);
      await both('UPDATE clip_channel SET websub_subscribe_attempted_at=$1',[new Date(boundary-1).toISOString().replace(/\.(\d{3})Z$/,'.$1999Z')]);assert.equal((await same()).result.length,1);
      await both('UPDATE clip_channel SET websub_subscribe_attempted_at=NULL,websub_expires_at=$1',['2026-09-28T22:30:00.000000Z']);assert.deepEqual((await same()).result,[]);
      await both('UPDATE clip_channel SET websub_expires_at=$1',['2026-09-28T22:29:59.999999Z']);assert.equal((await same()).result.length,1);
      await both('UPDATE clip_channel SET websub_expires_at=$1',['2026-10-03T15:30:00.000000Z']);assert.deepEqual((await same()).result,[]);
      await both('UPDATE clip_channel SET websub_expires_at=$1',['2026-10-03T15:30:00.000001Z']);assert.equal((await same()).result.length,1);
    });
    await t.test('one query returns at most fifty narrow rows from a representative500-channel catalog',async()=>{
      await setup();for(let n=1;n<=500;n++)await seed(n,{attempt:'2026-09-28T12:00:00.000Z',kind:n%10===0?'youtube':'clips'});const r=await same();assert.equal(r.result.length,50);const reads=r.metrics.reduce((a,m)=>a+m.rows_read,0);assert.ok(reads<50000);assert.ok(Buffer.byteLength(JSON.stringify(r.result))<10000);t.diagnostic(JSON.stringify({case:'500-renewal-candidates',reads,metrics:r.metrics,bytes:Buffer.byteLength(JSON.stringify(r.result))}));
    });
    await t.test('an admitted stamp commits before dispatch, rechecks identity/approval and cannot duplicate a concurrent attempt',async()=>{
      await setup();const candidate=await seed(1);const before=await d1.prepare('SELECT * FROM public__clip_channel').first();const r=await Promise.all(Array.from({length:8},()=>call('claim',{candidate})));assert.equal(r.filter(x=>x.result===true).length,1);assert.ok(r.every(x=>!x.error));const after=await d1.prepare('SELECT * FROM public__clip_channel').first();assert.deepEqual(after,{...before,websub_subscribe_attempted_at:NOW6});
      await setup();const rejected=await seed(1);await both("UPDATE clip_channel SET review_status='rejected'");assert.equal((await call('claim',{candidate:rejected})).result,false);
      await setup();const replaced=await seed(1);await both("UPDATE clip_channel SET platform_channel_id='replacement'");assert.equal((await call('claim',{candidate:replaced})).result,false);
      await setup();const healthy=await seed(1,{expires:'2026-09-29T14:30:00.000Z'});assert.equal((await call('claim',{candidate:healthy})).result,false);
    });
    await t.test('lost/missing acknowledgement retains the attempt and never retries; invalid and aborted commands make zero calls',async()=>{
      await setup();let candidate=await seed(1);let r=await call('claim',{candidate,lostAck:true});assert.match(r.error,/lost renewal/);assert.equal(r.calls,1);assert.equal((await call('claim',{candidate})).result,false);
      await setup();candidate=await seed(1);r=await call('claim',{candidate,missingAck:true});assert.match(r.error,/Unknown/);assert.equal((await d1.prepare('SELECT websub_subscribe_attempted_at FROM public__clip_channel').first()).websub_subscribe_attempted_at,NOW6);
      for(const extras of [{aborted:true,candidate},{candidate:{...candidate,kind:'invalid'}},{candidate:{...candidate,id:'bad'}},{candidate,options:{...opts,renewWindowMs:-1}}]){r=await call('claim',extras);assert.ok(r.error);assert.equal(r.calls,0);}
    });
  }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
