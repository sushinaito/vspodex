import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const root=fileURLToPath(new URL('../../',import.meta.url));

test('native D1 Drizzle client: real typed reads/writes and atomic batches, without PostgreSQL',async t=>{
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const tools=createRequire(require.resolve('wrangler/package.json'));
  const {build}=tools('esbuild'),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const bundle=await build({stdin:{resolveDir:root,contents:`
    import {createD1Db,channel,stream,eq,sql,asc,desc} from './packages/db/src/d1/index.ts';
    import * as schema from './packages/db/src/d1/schema.ts';
    import {encodeJsonb} from './packages/db/src/d1/values.ts';
    import {getTableConfig} from 'drizzle-orm/sqlite-core';
    import {is,Table} from 'drizzle-orm';
    const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
    export default {async fetch(request,env) {
      let prepares=0,batches=0,callbackRan=false;
      const client={prepare(query){prepares++;return env.DB.prepare(query)},batch(queries){batches++;return env.DB.batch(queries)}};
      const db=createD1Db(client);
      const action=new URL(request.url).pathname;
      if(action==='/json') return Response.json((await request.json()).map(encodeJsonb));
      if(action==='/json-invalid') {
        let rejected=0;for(const value of [{n:NaN},{n:Infinity},{s:'\\ud800'},undefined]) {try{encodeJsonb(value);}catch{rejected++;}}
        return Response.json({rejected,prepares,batches});
      }
      if(action==='/shape') {
        const tables=Object.values(schema).filter(v=>is(v,Table)).map(v=>getTableConfig(v));
        return Response.json({tables:tables.length,columns:tables.reduce((n,t)=>n+t.columns.length,0)});
      }
      if(action==='/insert') {
        const [c]=await db.insert(channel).values({id:id(1),slug:'akari',displayName:'夢野あかり',primaryPlatform:'youtube',reviewStatus:'approved',aliases:['Akari','あかり'],createdAt:new Date('2026-09-27T12:00:00.123Z')}).returning();
        const [s]=await db.insert(stream).values({id:id(2),channelId:c.id,platform:'youtube',platformVideoId:'abcdefghijk',title:'配信',status:'live',concurrentViewers:42}).returning();
        return Response.json({channel:c,stream:s,dateObject:c.createdAt instanceof Date});
      }
      if(action==='/join') {
        const rows=await db.select({channel:channel.displayName,title:stream.title,active:channel.isActive,aliases:channel.aliases}).from(stream).innerJoin(channel,eq(channel.id,stream.channelId)).where(eq(stream.status,'live')).limit(10);
        return Response.json(rows);
      }
      if(action==='/order') {
        await db.insert(stream).values({channelId:id(1),platform:'youtube',platformVideoId:'nullviewers',title:'unknown viewers',status:'live',concurrentViewers:null});
        const ascending=await db.select({n:stream.concurrentViewers}).from(stream).orderBy(asc(stream.concurrentViewers));
        const descending=await db.select({n:stream.concurrentViewers}).from(stream).orderBy(desc(stream.concurrentViewers));
        return Response.json({asc:ascending.map(r=>r.n),desc:descending.map(r=>r.n)});
      }
      if(action==='/batch') {
        try {await db.batch([
          db.insert(channel).values({id:id(3),slug:'rollback',displayName:'rollback',primaryPlatform:'youtube'}),
          db.insert(stream).values({channelId:id(404),platform:'youtube',platformVideoId:'badid',title:'bad',status:'live'})
        ]);return new Response('unexpected success',{status:500});}catch {
          const rows=await db.select({id:channel.id}).from(channel).where(eq(channel.id,id(3)));
          return Response.json({rows,batches});
        }
      }
      if(action==='/transaction') {
        try {await db.transaction(async()=>{callbackRan=true;});return new Response('unexpected success',{status:500});}
        catch(error){return Response.json({message:error.message,callbackRan,prepares,batches});}
      }
      if(action==='/invalid-date') {
        try {await db.update(channel).set({updatedAt:new Date('bad')}).where(eq(channel.id,id(1)));return new Response('unexpected success',{status:500});}
        catch(error){return Response.json({rejected:true,message:error.message,prepares,batches});}
      }
      return new Response('unknown',{status:404});
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,format:'esm',platform:'browser',target:'es2022',metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
  // pnpm directory names include peer names such as postgres@ even when the
  // driver is absent. Drizzle also shares pure column helpers across dialects.
  const bundled=Object.keys(bundle.metafile.inputs);
  assert.ok(!bundled.some(p=>/\/node_modules\/(postgres|pg)\/|\/node_modules\/drizzle-orm\/postgres-js\//.test(p)),'D1 bundle must contain no PostgreSQL network driver');
  assert.ok(!bundled.includes('packages/db/src/schema.ts'),'D1 bundle must not import the application PostgreSQL schema');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'typed-d1',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'typed-d1-local'}}]}),telemetry:{enabled:false}});
  try {
    const native=await mf.getD1Database('DB');const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
    for(const s of plan.statements) await native.prepare(s.sql).run();
    const call=async action=>{const r=await mf.dispatchFetch('https://offline.test'+action);assert.equal(r.status,200,await r.clone().text());return r.json();};
    await t.test('JSON text matches PostgreSQL numeric/key/spacing rules for byte-based guards',async()=>{
      const values=[{z:1,aa:2,a:3,'猫':'日本語','ä':'é','🎵':'音'},{n:1e21,tiny:1e-7},[1.5,null,true,{b:'\n\t',a:'"\\'}],{},[]];
      const req=createRequire(new URL('../../packages/db/package.json',import.meta.url));const {PGlite}=req('@electric-sql/pglite');const pg=new PGlite();
      try {
        const expected=[];for(const value of values) expected.push((await pg.query('SELECT $1::jsonb::text AS value',[JSON.stringify(value)])).rows[0].value);
        const response=await mf.dispatchFetch('https://offline.test/json',{method:'POST',body:JSON.stringify(values)});
        assert.deepEqual(await response.json(),expected);
        assert.deepEqual(await call('/json-invalid'),{rejected:4,prepares:0,batches:0});
      } finally {await pg.close();}
    });
    await t.test('all application tables have typed SQLite bindings',async()=>{assert.deepEqual(await call('/shape'),{tables:82,columns:667});});
    await t.test('dates, booleans, aliases and enum values retain the existing JS shape',async()=>{
      const r=await call('/insert');assert.equal(r.dateObject,true);assert.equal(r.channel.createdAt,'2026-09-27T12:00:00.123Z');
      assert.equal(r.channel.isActive,true);assert.deepEqual(r.channel.aliases,['Akari','あかり']);assert.equal(r.stream.concurrentViewers,42);
      assert.equal(await native.prepare('SELECT created_at FROM public__channel').first('created_at'),'2026-09-27T12:00:00.123000Z');
    });
    await t.test('native join runs through D1 with the current DTO types',async()=>{assert.deepEqual(await call('/join'),[{channel:'夢野あかり',title:'配信',active:true,aliases:['Akari','あかり']}]);});
    await t.test('nullable sorting preserves PostgreSQL defaults',async()=>{assert.deepEqual(await call('/order'),{asc:[42,null],desc:[null,42]});});
    await t.test('one atomic native batch rolls back every write on constraint failure',async()=>{assert.deepEqual(await call('/batch'),{rows:[],batches:1});});
    await t.test('interactive PostgreSQL-style transactions fail before dispatch or callback',async()=>{const r=await call('/transaction');assert.equal(r.callbackRan,false);assert.equal(r.prepares,0);assert.equal(r.batches,0);assert.match(r.message,/batch|interactive/i);});
    await t.test('invalid Date is rejected before a database request',async()=>{const r=await call('/invalid-date');assert.equal(r.rejected,true);assert.equal(r.prepares,0);assert.equal(r.batches,0);});
  } finally {await mf.dispose();}
});
