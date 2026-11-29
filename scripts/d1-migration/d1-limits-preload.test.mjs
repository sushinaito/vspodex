import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {d1LimitsPreloadState} from './d1-limits-preload.mjs';

// Failure mode: hosted D1 rejects a statement at prepare time (function with
// >32 arguments, >100 bound parameters, >100,000-byte statement) while local
// Miniflare runs it. Expected: with the preload, local D1 rejects the same
// statement with a message naming the function and count, whether the SQL is
// sent from Node (getD1Database) or from code running inside workerd, and a
// rejected batch commits nothing. Statements at the limits still run.
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const script='export default{async fetch(request,env){const {sql,params=[],batch}=await request.json();try{const out=batch?await env.DB.batch(batch.map(s=>env.DB.prepare(s))):await env.DB.prepare(sql).bind(...params).all();return Response.json({ok:true,results:batch?out.map(r=>r.results):out.results});}catch(error){return Response.json({ok:false,error:String(error?.message??error)});}}}';
const pairs=n=>Array.from({length:n},(_,i)=>"'k"+i+"',"+i).join(',');
const marks=n=>Array(n).fill('?').join(',');
const pad=n=>"SELECT '"+'x'.repeat(n-11)+"' v";

test('the preload checks every statement that reaches local D1, from Node and from inside workerd',{skip:d1LimitsPreloadState().mode==='report'&&'enforce assertions do not apply under D1_HOSTED_LIMITS_MODE=report'},async()=>{
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const before=d1LimitsPreloadState().guardedServices;
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-limits',modules:true,script,compatibilityDate:'2026-09-01',d1Databases:{DB:'d1-limits-local'}}]}),telemetry:{enabled:false}});
  try{
    const d1=await mf.getD1Database('DB');
    assert.ok(d1LimitsPreloadState().guardedServices>before,'the Miniflare D1 object service was not wrapped');
    const worker=async body=>(await mf.dispatchFetch('http://local/',{method:'POST',body:JSON.stringify(body)})).json();
    // At the limits, and wide non-function lists, run normally.
    const columns=Array.from({length:40},(_,i)=>'"c'+i+'" INTEGER').join(',');
    await d1.prepare('CREATE TABLE wide('+columns+')').run();
    await d1.prepare('INSERT INTO wide VALUES('+marks(40)+')').bind(...Array(40).fill(1)).run();
    assert.equal(JSON.parse((await d1.prepare(`SELECT json_object(${pairs(16)}) v`).first()).v).k15,15);
    assert.deepEqual((await worker({sql:`SELECT json_object(${pairs(16)}) v`})).ok,true);
    assert.equal((await d1.prepare(`SELECT count(*) n FROM wide WHERE c0 IN (${marks(100)})`).bind(...Array(100).fill(1)).first()).n,1);
    assert.equal((await d1.prepare(pad(100000)).first()).v.length,99989);
    // One argument, parameter or byte over: rejected on both paths.
    await assert.rejects(d1.prepare(`SELECT json_object(${pairs(16)},'extra',1) v`).first(),/D1 hosted limit exceeded.*json_object\(\) has 34 arguments \(max 32\)/);
    assert.match((await worker({sql:`SELECT json_object(${pairs(17)}) v`})).error,/json_object\(\) has 34 arguments \(max 32\)/);
    assert.match((await worker({sql:`SELECT coalesce(${marks(33)}) v`,params:Array(33).fill(1)})).error,/coalesce\(\) has 33 arguments/);
    await assert.rejects(d1.prepare(`SELECT count(*) n FROM wide WHERE c0 IN (${marks(101)})`).bind(...Array(101).fill(1)).first(),/statement declares 101 bound parameters \(max 100\); 101 parameter values bound \(max 100\)/);
    await assert.rejects(d1.prepare(pad(100001)).first(),/statement is 100001 bytes \(max 100000\)/);
    await assert.rejects(d1.exec(`SELECT json_object(${pairs(17)})`),/json_object\(\) has 34 arguments/);
    // A batch containing one over-limit statement commits nothing.
    await assert.rejects(d1.batch([d1.prepare('INSERT INTO wide(c0) VALUES(2)'),d1.prepare(`SELECT json_object(${pairs(17)})`)]),/json_object/);
    assert.match((await worker({batch:['INSERT INTO wide(c0) VALUES(3)',`SELECT json_object(${pairs(17)})`]})).error,/json_object/);
    assert.equal((await d1.prepare('SELECT count(*) n FROM wide').first()).n,1);
  }finally{await mf.dispose();}
});

test('report mode logs every violation without failing it and records attachment per process',()=>{
  const dir=mkdtempSync(tmpdir()+'/d1-limits-report-');
  try{
    const child=`import {createRequire} from 'node:module';
const tools=createRequire(createRequire(${JSON.stringify(new URL('../../apps/web/package.json',import.meta.url).href)}).resolve('wrangler/package.json'));
const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'r',modules:true,script:'export default{fetch(){return new Response("x")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'r'}}]}),telemetry:{enabled:false}});
const d1=await mf.getD1Database('DB');
const row=await d1.prepare(${JSON.stringify(`SELECT json_object(${pairs(17)}) v`)}).first();
console.log('RESULT '+JSON.parse(row.v).k16);await mf.dispose();`;
    // A file, not `node -e`: Miniflare never becomes ready in eval mode.
    writeFileSync(dir+'/child.mjs',child);
    const out=spawnSync(process.execPath,['--import',new URL('./d1-limits-preload.mjs',import.meta.url).href,dir+'/child.mjs'],{encoding:'utf8',env:Object.fromEntries(Object.entries({...process.env,D1_HOSTED_LIMITS_MODE:'report',D1_HOSTED_LIMITS_REPORT:dir+'/report.jsonl'}).filter(([k])=>k!=='NODE_TEST_CONTEXT')),timeout:120000});
    assert.equal(out.status,0,out.stderr);
    assert.match(out.stdout,/RESULT 16/);
    assert.match(out.stdout+out.stderr,/D1_HOSTED_LIMIT_VIOLATION .*json_object\(\) has 34 arguments/);
    const [line]=readFileSync(dir+'/report.jsonl','utf8').trim().split('\n').map(JSON.parse);
    assert.equal(line.mode,'report');assert.equal(line.patchedPlugins,1);assert.equal(line.guardedServices,1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
