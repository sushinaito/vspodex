import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json')),{build}=tools('esbuild');
const NOW='2026-09-28T14:30:00.000Z',NOW6=NOW.replace('.000Z','.000000Z'),clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');

test('actual renewal worker with an explicit native D1 store and synthetic hub',async t=>{
  const fixture={postgresCalls:0,hubCalls:[],hub:async()=>new Response(null,{status:204})};globalThis.__d1RenewalRuntimeFixture=fixture;
  const dir=mkdtempSync(join(tmpdir(),'d1-renewal-runtime-'));let mf;
  try{
    const code=await build({stdin:{resolveDir:root,contents:`export {runWebsubRenew,websubRenewalStatus} from './apps/worker/src/cli/websub-renew.ts';export {createD1WebsubRenewalStore} from './apps/worker/src/lib/websub-renewal-store.ts';`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],define:{'process.env.PUBLIC_APP_URL':JSON.stringify('https://offline.example.invalid/'),'process.env.WEBSUB_SECRET':JSON.stringify('fixture-only'),'process.env.WEBSUB_RENEW_WINDOW_MS':JSON.stringify('28800000')},banner:{js:`const fetch=(...args)=>globalThis.__d1RenewalRuntimeFixture.hub(...args);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[${JSON.stringify(NOW)}]));}static now(){return ${Date.parse(NOW)};}};`},plugins:[{name:'offline-runtime',setup(b){
      b.onResolve({filter:/^\.\.\/lib\/db$/},()=>({path:'forbid-postgres',namespace:'fixture'}));b.onResolve({filter:/^\.\.\/lib\/log$/},()=>({path:'log',namespace:'fixture'}));
      b.onResolve({filter:/^@tsukimi\/db$/},()=>({path:'pure-db',namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:a.path==='forbid-postgres'?`export function db(){globalThis.__d1RenewalRuntimeFixture.postgresCalls++;throw Error('PostgreSQL fallback forbidden in native runtime test');}`:a.path==='log'?`export const log={info(){},warn(){},error(){}};`:`export {sql,eq} from 'drizzle-orm';export * from './packages/db/src/schema.ts';export * from './packages/db/src/websub.ts';export {withQueryDeadline} from './packages/db/src/query-deadline.ts';`,resolveDir:root}));
    }}]});writeFileSync(join(dir,'runtime.mjs'),code.outputFiles[0].text);const runtime=await import(pathToFileURL(join(dir,'runtime.mjs')).href);
    const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'renewal-runtime',modules:true,script:'export default {fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'renewal-runtime-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
    let calls=0,lostAck=false;const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),all:async()=>{calls++;const r=await s.all();if(lostAck&&r.meta.changes>0)throw Error('fixture committed attempt acknowledgement lost');return r;}});
    const binding={prepare:q=>wrap(d1.prepare(q.replaceAll(clock,"'"+NOW6+"'")))};
    const store=runtime.createD1WebsubRenewalStore(binding);
    const setup=async(n=3)=>{calls=0;lostAck=false;fixture.postgresCalls=0;fixture.hubCalls=[];for(const table of ['websub_subscription','clip_channel','channel_platform_link','channel'])await d1.prepare('DELETE FROM public__'+table).run();await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform)VALUES(?,'fixture','fixture','youtube')").bind(id(1)).run();for(let k=1;k<=n;k++)await d1.prepare("INSERT INTO public__clip_channel(id,platform,platform_channel_id,review_status)VALUES(?,'youtube',?,'approved')").bind(id(100+k),'UC'+String(k).padStart(22,'0')).run();};
    const pass=signal=>runtime.runWebsubRenew({signal:signal??new AbortController().signal,store});
    await t.test('real caller stamps native storage before each POST and preserves verification-owned fields',async()=>{
      await setup();fixture.hub=async(url,init)=>{assert.equal(url,'https://pubsubhubbub.appspot.com/subscribe');const key=new URL(init.body.get('hub.topic')).searchParams.get('channel_id');const row=await d1.prepare('SELECT websub_subscribe_attempted_at,websub_expires_at FROM public__clip_channel WHERE platform_channel_id=?').bind(key).first();assert.equal(row.websub_subscribe_attempted_at,NOW6);assert.equal(row.websub_expires_at,null);const callback=new URL(init.body.get('hub.callback'));assert.equal(callback.origin+callback.pathname,'https://offline.example.invalid/api/websub/clips/'+key);assert.equal(callback.searchParams.get('verify'),createHmac('sha256','fixture-only').update(JSON.stringify(['websub-callback-v1',callback.origin,'clips',init.body.get('hub.topic')])).digest('hex'));assert.equal(init.body.get('hub.lease_seconds'),'432000');fixture.hubCalls.push(key);return new Response(null,{status:204});};
      const r=await pass();assert.deepEqual({state:r.state,selected:r.selected,attempted:r.attempted,accepted:r.accepted,failed:r.failed},{state:'ok',selected:3,attempted:3,accepted:3,failed:0});assert.equal(fixture.postgresCalls,0);assert.equal(fixture.hubCalls.length,3);assert.equal(calls,4);assert.equal((await d1.prepare('SELECT count(*) n FROM public__websub_subscription').first()).n,0);assert.deepEqual(runtime.websubRenewalStatus(),r);
    });
    await t.test('the existing fifty-selection and three-failure circuit bound the real native pass',async()=>{
      await setup(60);fixture.hub=async()=>{fixture.hubCalls.push('503');return new Response('fixture',{status:503});};const r=await pass();assert.equal(r.selected,50);assert.equal(r.attempted,3);assert.equal(r.reason,'hub_circuit_open');assert.equal(fixture.hubCalls.length,3);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_channel WHERE websub_subscribe_attempted_at IS NOT NULL').first()).n,3);assert.equal(fixture.postgresCalls,0);
    });
    await t.test('concurrent real passes do not send duplicate subscriptions',async()=>{
      await setup();fixture.hub=async(_url,init)=>{fixture.hubCalls.push(init.body.get('hub.topic'));return new Response(null,{status:202});};const results=await Promise.all([pass(),pass()]);assert.equal(results.reduce((n,r)=>n+r.attempted,0),3);assert.equal(fixture.hubCalls.length,3);assert.equal(new Set(fixture.hubCalls).size,3);assert.equal(fixture.postgresCalls,0);
    });
    await t.test('a committed but lost stamp acknowledgement sends nothing and a subsequent pass respects its cooldown',async()=>{
      await setup(1);lostAck=true;fixture.hub=async()=>{fixture.hubCalls.push('unexpected');return new Response(null,{status:204});};const r=await pass();assert.equal(r.state,'degraded');assert.equal(r.attempted,0);assert.equal(fixture.hubCalls.length,0);assert.equal((await d1.prepare('SELECT websub_subscribe_attempted_at FROM public__clip_channel').first()).websub_subscribe_attempted_at,NOW6);lostAck=false;assert.equal((await pass()).selected,0);assert.equal(fixture.hubCalls.length,0);assert.equal(fixture.postgresCalls,0);
    });
    await t.test('already-aborted shutdown cannot query either database or contact the hub',async()=>{
      await setup(1);const ctl=new AbortController();ctl.abort(Error('fixture shutdown'));const r=await pass(ctl.signal);assert.equal(r.state,'aborted');assert.equal(r.attempted,0);assert.equal(calls,0);assert.equal(fixture.hubCalls.length,0);assert.equal(fixture.postgresCalls,0);
    });
  }finally{await mf?.dispose();delete globalThis.__d1RenewalRuntimeFixture;rmSync(dir,{recursive:true,force:true});}
});
