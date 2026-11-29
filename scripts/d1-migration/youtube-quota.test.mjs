import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(require.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=dbRequire('@electric-sql/pglite');
const expectedFunction=catalog.functions.find(f=>f.schema==='public'&&f.name==='youtube_accounted_units');

// Compare the new native implementation to the actual existing shared helper
// and SQL function, not a second hand-written version of the expected query.
const oracleBundle=await build({stdin:{resolveDir:root,contents:`
  import * as quota from './packages/db/src/youtube-quota.ts';
  import {PgDialect} from 'drizzle-orm/pg-core';
  const dialect=new PgDialect();
  export async function invoke(action, execute, day, suffix, units) {
    const db={execute:async sql=>{const q=dialect.sqlToQuery(sql);return execute(q.sql,q.params);}};
    if(action==='add') return quota.addYouTubeQuotaUsage(db,day,suffix,units);
    if(action==='total') return quota.readYouTubeQuotaUnitsUsed(db,day);
    return quota.readYouTubeQuotaBudget(db,day);
  }`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,format:'esm',platform:'node',target:'node22'});
const {invoke}=await import('data:text/javascript;base64,'+Buffer.from(oracleBundle.outputFiles[0].text).toString('base64'));
const clean=value=>JSON.parse(JSON.stringify(value,(_key,item)=>item===Infinity?'deny':item));
const day='2026-09-27';

// The unavailable module is intentional for the first red run.
test('shared YouTube accounting: PostgreSQL oracle versus real native D1',async t=>{
  const bundle=await build({stdin:{resolveDir:root,contents:`
    import {createD1Db} from './packages/db/src/d1/index.ts';
    import * as quota from './packages/db/src/d1/youtube-quota.ts';
    export default {async fetch(request,env) {
      const input=await request.json();let calls=0,maxParameters=0,maxSqlBytes=0;
      const db=createD1Db(env.DB);
      const counted={all(query){calls++;if(input.fail)throw Error('fixture read failure');const q=db.dialect.sqlToQuery(query);maxParameters=Math.max(maxParameters,q.params.length);maxSqlBytes=Math.max(maxSqlBytes,new TextEncoder().encode(q.sql).length);return db.all(query)},
        run(query){calls++;if(input.fail)throw Error('fixture ambiguous write');const q=db.dialect.sqlToQuery(query);maxParameters=Math.max(maxParameters,q.params.length);return db.run(query)}};
      try {
        let value;
        if(input.action==='add') value=await quota.addYouTubeQuotaUsage(counted,input.day,input.suffix,input.units);
        else if(input.action==='total') value=await quota.readYouTubeQuotaUnitsUsed(counted,input.day);
        else value=await quota.readYouTubeQuotaBudget(counted,input.day);
        return new Response(JSON.stringify({value,calls,maxParameters,maxSqlBytes},(_k,v)=>v===Infinity?'deny':v));
      } catch(error) {return Response.json({error:error.message,calls,maxParameters});}
    }};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,format:'esm',platform:'browser',target:'es2022',metafile:true,
    // Node builtins (packages/db/src/websub.ts uses node:crypto) stay external: the web Worker runs with nodejs_compat.
    external:['node:*']});
  assert.ok(!Object.keys(bundle.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|\/node_modules\/drizzle-orm\/postgres-js\//.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'d1-quota',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-09-01',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'quota-local'}}]}),telemetry:{enabled:false}});
  const pg=new PGlite();
  try {
    const native=await mf.getD1Database('DB');
    const schema=buildSchema(catalog,{allowIncompleteForLocalTests:true});
    for(const statement of schema.statements) await native.prepare(statement.sql).run();
    await pg.exec(`CREATE TABLE youtube_status_control(id boolean PRIMARY KEY,strict_since date,mode text);
      CREATE TABLE youtube_admission_day(usage_date date PRIMARY KEY,ordinary int NOT NULL,status int NOT NULL,search int NOT NULL DEFAULT 0,comments int NOT NULL DEFAULT 0 CHECK(comments BETWEEN 0 AND 300 AND comments<=ordinary));
      CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used int NOT NULL,calls_count int NOT NULL,updated_at timestamptz,PRIMARY KEY(usage_date,api_key_suffix));`);
    const migration=readFileSync(new URL('../../packages/db/migrations/0097_youtube_status_admission.sql',import.meta.url),'utf8');
    const functionSQL=migration.match(/CREATE OR REPLACE FUNCTION public\.youtube_accounted_units\(p_day date\)[\s\S]*?\$\$;/)?.[0];
    assert.ok(functionSQL,'actual source function is required');await pg.exec(functionSQL);
    const oracle=async(action,date=day,suffix,units)=>invoke(action,async(q,p)=>(await pg.query(q,p)).rows,date,suffix,units);
    const call=async(action,date=day,extra={})=>{
      const response=await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({action,day:date,...extra})});
      assert.equal(response.status,200);return response.json();
    };
    const setControl=async(strictSince,mode='legacy')=>{
      await pg.query('INSERT INTO youtube_status_control VALUES(true,$1,$2) ON CONFLICT(id) DO UPDATE SET strict_since=excluded.strict_since,mode=excluded.mode',[strictSince,mode]);
      await native.prepare('INSERT INTO public__youtube_status_control(id,strict_since,mode) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET strict_since=excluded.strict_since,mode=excluded.mode').bind(strictSince,mode).run();
    };
    const setUsage=async(date,suffix,units)=>{
      await pg.query('INSERT INTO youtube_quota_usage VALUES($1,$2,$3,1,now()) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET units_used=excluded.units_used',[date,suffix,units]);
      await native.prepare('INSERT INTO public__youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count) VALUES(?,?,?,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET units_used=excluded.units_used').bind(date,suffix,units).run();
    };
    const setAdmission=async(date,ordinary,status,search,comments=0)=>{
      await pg.query('INSERT INTO youtube_admission_day VALUES($1,$2,$3,$4,$5) ON CONFLICT(usage_date) DO UPDATE SET ordinary=excluded.ordinary,status=excluded.status,search=excluded.search,comments=excluded.comments',[date,ordinary,status,search,comments]);
      await native.prepare('INSERT INTO public__youtube_admission_day(usage_date,ordinary,status,search,comments) VALUES(?,?,?,?,?) ON CONFLICT(usage_date) DO UPDATE SET ordinary=excluded.ordinary,status=excluded.status,search=excluded.search,comments=excluded.comments').bind(date,ordinary,status,search,comments).run();
    };
    const sameRead=async(date=day)=>{
      for(const action of ['total','budget']) {
        const actual=await call(action,date);assert.equal(actual.error,undefined);assert.deepEqual(actual.value,clean(await oracle(action,date)));
        assert.equal(actual.calls,1,'one SQL snapshot, no fallback or retry');assert.ok(actual.maxParameters<=6);assert.ok(actual.maxSqlBytes<5000);
      }
    };
    await t.test('the PostgreSQL oracle matches the captured live function fingerprint',async()=>{
      const row=(await pg.query("SELECT md5(pg_get_functiondef('youtube_accounted_units(date)'::regprocedure)) AS digest")).rows[0];
      assert.equal(row.digest,expectedFunction.definitionMd5,'source function drift requires fresh inspection before porting');
    });
    await t.test('missing control denies; an actual empty legacy day is zero',async()=>{
      await sameRead();assert.equal((await call('total')).value,'deny');await setControl(null);await sameRead();assert.equal((await call('total')).value,0);
    });
    await t.test('0103 comments remain inside total ordinary but are excluded from worker pacing',async()=>{
      await setControl(day,'fallback');await setAdmission(day,50690,100,17,10);await sameRead();assert.deepEqual((await call('budget')).value,{unitsUsed:50790,backgroundUnitsUsed:50680});
      await setAdmission(day,50980,6020,100,300);await sameRead();assert.deepEqual((await call('budget')).value,{unitsUsed:57000,backgroundUnitsUsed:50680});
    });
    await t.test('strict accounting follows the cutover date and ignores successful-response counters',async()=>{
      for(const date of ['2026-09-26',day,'2026-09-28']) {await setUsage(date,'AAAA',111);await setUsage(date,'BBBB',222);await setAdmission(date,1000,500,17);}
      await setControl(null);await sameRead();assert.equal((await call('total')).value,333);
      for(const mode of ['fast','fallback','maintenance','legacy']) {
        await setControl(day,mode);
        for(const date of ['2026-09-26',day,'2026-09-28','2026-09-29']) await sameRead(date);
        assert.deepEqual((await call('budget')).value,{unitsUsed:1500,backgroundUnitsUsed:1000});
      }
      // Search is already an ordinary-lane subset; adding it again double-counts.
      await setAdmission(day,50980,6020,100);await sameRead();assert.equal((await call('total')).value,57000);
    });
    await t.test('concurrent increments never lose units or calls and touch only the explicit day/key',async()=>{
      const date='2026-11-01';await setControl(null);
      const writes=Array.from({length:24},(_,i)=>({suffix:i%2?'LEFT':'RIGHT',units:i%3+1}));
      const results=await Promise.all(writes.map(value=>call('add',date,value)));
      for(const result of results){assert.equal(result.error,undefined);assert.equal(result.calls,1);assert.ok(result.maxParameters<=6);}
      for(const value of writes)await oracle('add',date,value.suffix,value.units);
      const actual=(await native.prepare('SELECT api_key_suffix,units_used,calls_count FROM public__youtube_quota_usage WHERE usage_date=? ORDER BY api_key_suffix').bind(date).all()).results;
      const expected=(await pg.query('SELECT api_key_suffix,units_used,calls_count FROM youtube_quota_usage WHERE usage_date=$1 ORDER BY api_key_suffix',[date])).rows;
      assert.deepEqual(actual,expected);assert.equal(actual.reduce((n,r)=>n+r.calls_count,0),24);await sameRead(date);
      assert.equal((await call('total','2026-11-02')).value,0);
    });
    await t.test('zero/negative or empty-key observations do not issue any request',async()=>{
      for(const data of [{suffix:'ABCD',units:0},{suffix:'ABCD',units:-1},{suffix:'',units:10}])assert.equal((await call('add',day,data)).calls,0);
    });
    await t.test('invalid arguments and overflow fail without silently wrapping a counter',async()=>{
      for(const data of [{suffix:'ABCD',units:1.5},{suffix:'ABCD',units:2147483648},{suffix:'ABCD',units:null}]){
        const r=await call('add',day,data);assert.ok(r.error);assert.equal(r.calls,0);
      }
      for(const invalidDay of ['2026-02-30','2026-13-01','0000-01-01','invalid']) {
        const r=await call('add',invalidDay,{suffix:'ABCD',units:1});assert.ok(r.error);assert.equal(r.calls,0);
        assert.deepEqual((await call('budget',invalidDay)).value,{unitsUsed:'deny',backgroundUnitsUsed:'deny'});
      }
      await setUsage('2026-10-01','OVER',2147483647);
      const result=await call('add','2026-10-01',{suffix:'OVER',units:1});assert.ok(result.error);assert.equal(result.calls,1);
      assert.equal(await native.prepare("SELECT units_used FROM public__youtube_quota_usage WHERE usage_date='2026-10-01' AND api_key_suffix='OVER'").first('units_used'),2147483647);
      await setUsage('2026-10-01','EXTRA',1);await sameRead('2026-10-01');assert.equal((await call('total','2026-10-01')).value,'deny');
    });
    await t.test('unknown reads deny and ambiguous writes propagate without any automatic retry',async()=>{
      for(const action of ['total','budget']) {const r=await call(action,day,{fail:true});assert.equal(r.calls,1);assert.deepEqual(r.value,action==='total'?'deny':{unitsUsed:'deny',backgroundUnitsUsed:'deny'});}
      const r=await call('add',day,{suffix:'ABCD',units:1,fail:true});assert.equal(r.calls,1);assert.match(r.error,/ambiguous/);
    });
  } finally {await pg.close();await mf.dispose();}
});
