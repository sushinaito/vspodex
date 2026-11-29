import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-27T14:30:00.000Z';
const NOWMS=Date.parse(NOW),FRAME=NOWMS/30000;
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const names=['channel','channel_platform_link','stream','youtube_status_control','youtube_status_frame','youtube_admission_day'];
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner='UC'+'a'.repeat(22);
const quote=s=>'"'+s.replaceAll('"','""')+'"';
async function oracle(){const pg=new PGlite();try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
    const defs=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
    for(const c of t.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
    await pg.exec(`CREATE TABLE ${quote(t.name)} (${defs.join(',')})`);
  }
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  await pg.exec('ALTER TABLE youtube_admission_day ADD COLUMN IF NOT EXISTS comments integer NOT NULL DEFAULT 0 CHECK(comments BETWEEN 0 AND 300 AND comments<=ordinary)');
  const migration=readFileSync(root+'packages/db/migrations/0097_youtube_status_admission.sql','utf8');
  const reserve=readFileSync(root+'packages/db/migrations/0103_youtube_comments_reserve.sql','utf8');
  for(const name of ['youtube_charge_dates','admit_youtube_request','youtube_dispatch_receipt','youtube_status_receipt']){
    const body=(name==='admit_youtube_request'?reserve:migration).match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$\\$;'))?.[0];
    assert.ok(body,name);await pg.exec(body.replaceAll('clock_timestamp()','test_now()'));
  }
  return pg;
}catch(e){await pg.close();throw e;}}

test('native committed YouTube admission against PostgreSQL contracts',async t=>{
  const native=await build({stdin:{resolveDir:root,contents:`
    import {requestYouTubeAdmission,createYouTubeAdmission,claimYouTubeStatusFrame,youtubeAdmissionCalendar} from './packages/db/src/d1/youtube-admission.ts';
    export default {async fetch(request,env){const d=await request.json();wall=Date.parse(d.wallAt??d.at);let calls=0,metrics=[],dispatches=0;
      const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),rawStatement:s});
      const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clockSQL)},q.includes('SET final_ms=')&&d.finalAt?String(Date.parse(d.finalAt)):'(SELECT t FROM test_clock)'))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(x=>x.meta);if(d.delayAck)await new Promise(resolve=>setTimeout(resolve,d.delayAck));if(d.lostAck)throw Error('lost admission acknowledgement');if(d.missingAck)r[1].results=[];return r;}};
      try{let result;const ctl=new AbortController();if(d.aborted)ctl.abort(Error('fixture aborted'));
        if(d.action==='calendar')result=youtubeAdmissionCalendar(new Date(d.at));
        else if(d.action==='dispatch'){const permit=await createYouTubeAdmission(db,d.input.dailyLimit)({bucket:d.input.bucket,keySuffix:d.input.keySuffix,attempts:d.attempts??1},ctl.signal);permit.consume(d.input.bucket,d.input.keySuffix);dispatches++;if(d.consumeTwice)permit.consume(d.input.bucket,d.input.keySuffix);result={legacy:permit.receipt.legacy};}
        else if(d.action==='status')result=await claimYouTubeStatusFrame(db,d.input.expectedFrame,d.input.keySuffix,d.input.dailyLimit,ctl.signal,d.input.reconcile);
        else result=await requestYouTubeAdmission(db,d.input,ctl.signal);
        return Response.json({result,calls,metrics,dispatches});
      }catch(error){return Response.json({error:error.message,calls,metrics,dispatches});}
    }};`},banner:{js:`let wall=${NOWMS};const NativeDate=globalThis.Date;const Date=class extends NativeDate {constructor(...args){super(...(args.length?args:[wall]));}static now(){return wall;}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true});
  assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'youtube-admission',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',d1Databases:{DB:'youtube-admission-local'}}]}),telemetry:{enabled:false}});
  let pg;
  try{
    pg=await oracle();const d1=await mf.getD1Database('DB');
    await d1.prepare('CREATE TABLE test_clock(t INTEGER)').run();await d1.prepare('INSERT INTO test_clock VALUES(?)').bind(NOWMS).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll('DEFAULT ('+clockSQL+')','DEFAULT ('+NOWMS+')').replaceAll(clockSQL,'(SELECT t FROM test_clock)')).run();
    let at=NOW;
    const input={lane:'background',bucket:'ordinary',keySuffix:'key123',dailyLimit:60000,expectedFrame:null,reconcile:false};
    const call=async(over={},options={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({at,input:{...input,...over},...options})})).json();
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,()=>'?').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setTime=async value=>{at=value;await pg.query('UPDATE test_clock SET t=$1',[at]);await d1.prepare('UPDATE test_clock SET t=?').bind(Date.parse(at)).run();};
    const setup=async()=>{await setTime(NOW);await pg.exec('TRUNCATE '+names.join(','));for(const n of ['stream','channel_platform_link','channel','youtube_admission_day','youtube_status_frame','youtube_status_control'])await d1.prepare('DELETE FROM public__'+n).run();await both("INSERT INTO youtube_status_control(id,mode,generation,strict_since,entered_at)VALUES(true,'fast',6,'2026-09-01',$1)",[NOW]);await both('INSERT INTO youtube_status_frame(id)VALUES(true)');};
    const source=async(over={})=>{const a={...input,...over};return (await pg.query(`SELECT youtube_${a.lane==='status'?'status':'dispatch'}_receipt(admit_youtube_request($1,$2,$3,$4,$5,$6)) AS wire`,[a.bucket,a.lane,a.keySuffix,a.dailyLimit,a.expectedFrame,a.reconcile])).rows[0].wire;};
    const same=async(over={})=>{const expected=await source(over),actual=await call(over);assert.equal(actual.error,undefined);const norm=w=>Array.isArray(w)&&w.length===9&&w[4]?w.map((v,i)=>i===4?new Date(v).toISOString():v):w;assert.deepEqual(norm(actual.result.wire),norm(expected));assert.equal(actual.result.serverNowMs,Date.parse(at));return actual;};
    const ledger=async()=>{const actual=(await d1.prepare('SELECT usage_date,ordinary,comments,status,search,last_key_suffix FROM public__youtube_admission_day ORDER BY usage_date').all()).results;const expected=(await pg.query('SELECT usage_date::text,ordinary,comments,status,search,last_key_suffix FROM youtube_admission_day ORDER BY usage_date')).rows;assert.deepEqual(actual,expected);return actual;};
    const roster=async count=>{await both(`INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,'fixture','fixture','youtube',true,'approved')`,[id(1)]);await both('INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,\'youtube\',$3)',[id(2),id(1),owner]);for(let n=1;n<=count;n++)await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube',$3,'fixture','scheduled')",[id(100+n),id(1),String(n).padStart(11,'0')]);};

    await t.test('committed ordinary/search permits match source and do not spend the protected status reserve',async()=>{
      await setup();const ordinary=await same();t.diagnostic(JSON.stringify({lane:'background',metrics:ordinary.metrics,wireBytes:Buffer.byteLength(JSON.stringify(ordinary.result))}));await same({bucket:'search'});assert.deepEqual((await ledger())[0],{usage_date:'2026-09-27',ordinary:1,comments:0,status:0,search:1,last_key_suffix:'key123'});
      await both('UPDATE youtube_admission_day SET ordinary=50679,search=99');await same();await same();await same({bucket:'search'});await same({bucket:'search'});await ledger();
      const r=await d1.prepare('SELECT count(*) AS n FROM app_youtube_admission').first();assert.equal(r.n,0);
    });
    await t.test('concurrent contenders and daemon restarts cannot exceed the daily cap or reclaim a frame',async()=>{
      await setup();await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('2026-09-27',50678)");
      const results=await Promise.all(Array.from({length:12},()=>call()));assert.equal(results.filter(r=>r.result?.wire).length,2);
      assert.equal((await d1.prepare("SELECT ordinary FROM public__youtube_admission_day WHERE usage_date='2026-09-27'").first()).ordinary,50680);
      await roster(51);const frames=await Promise.all(Array.from({length:6},()=>call({lane:'status',expectedFrame:FRAME})));
      assert.equal(frames.filter(r=>r.result?.wire).length,1);assert.equal((await d1.prepare("SELECT status FROM public__youtube_admission_day WHERE usage_date='2026-09-27'").first()).status,2);
      await d1.prepare('UPDATE public__youtube_status_control SET generation=generation+1').run();assert.equal((await call({lane:'status',expectedFrame:FRAME})).result.wire,null);
    });
    await t.test('0103 reserves comments inside ordinary in both arrival orders and retains other ceilings',async()=>{
      await setup();await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('2026-09-27',50679)");
      assert.ok((await same()).result.wire);assert.equal((await same()).result.wire,null);
      assert.ok((await same({lane:'comments'})).result.wire);assert.equal((await same()).result.wire,null);
      await both('UPDATE youtube_admission_day SET ordinary=50979,comments=299');assert.ok((await same({lane:'comments'})).result.wire);assert.equal((await same({lane:'comments'})).result.wire,null);
      await roster(1);assert.ok((await same({lane:'status',expectedFrame:FRAME})).result.wire);assert.ok((await same({bucket:'search'})).result.wire);await ledger();
      await setup();await both("INSERT INTO youtube_admission_day(usage_date,ordinary,comments)VALUES('2026-09-27',299,299)");assert.ok((await same({lane:'comments'})).result.wire);
      await both('UPDATE youtube_admission_day SET ordinary=50979');assert.ok((await same()).result.wire);assert.equal((await same()).result.wire,null);assert.equal((await same({lane:'comments'})).result.wire,null);await ledger();
      await setup();await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('2026-09-27',3179)");assert.ok((await same({dailyLimit:10000})).result.wire);assert.equal((await same({dailyLimit:10000})).result.wire,null);assert.ok((await same({lane:'comments',dailyLimit:10000})).result.wire);await ledger();
      await setup();assert.equal((await same({lane:'comments',dailyLimit:5000})).result.wire,null);
      await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");assert.equal((await same({lane:'comments'})).result.wire,null);
    });
    await t.test('0103 comment final-unit claims are atomic and charge both overlap dates',async()=>{
      await setup();await both("INSERT INTO youtube_admission_day(usage_date,ordinary,comments)VALUES('2026-09-27',50979,299)");
      const r=await Promise.all(Array.from({length:12},()=>call({lane:'comments'})));assert.equal(r.filter(x=>x.result?.wire).length,1);
      assert.deepEqual(await d1.prepare("SELECT ordinary,comments FROM public__youtube_admission_day WHERE usage_date='2026-09-27'").first(),{ordinary:50980,comments:300});
      await setup();await setTime('2026-09-27T07:00:01.000Z');assert.ok((await same({lane:'comments'})).result.wire);const days=await ledger();assert.equal(days.length,2);assert.ok(days.every(d=>d.ordinary===1&&d.comments===1));
      await both("UPDATE youtube_admission_day SET ordinary=300,comments=300 WHERE usage_date='2026-09-26'");assert.equal((await same({lane:'comments'})).result.wire,null);await ledger();
      await setup();const lost=await call({lane:'comments'},{lostAck:true});assert.ok(lost.error);assert.deepEqual(await d1.prepare('SELECT ordinary,comments FROM public__youtube_admission_day').first(),{ordinary:1,comments:1});
    });

    await t.test('Pacific 23/24/25-hour days and both two-minute overlap boundaries match PostgreSQL',async()=>{
      for(const day of ['2026-03-08','2026-09-27','2026-11-01']){
        await setup();await both("UPDATE youtube_status_control SET strict_since='2026-01-01'");
        const bounds=(await pg.query(`SELECT (extract(epoch FROM ($1::date::timestamp AT TIME ZONE 'America/Los_Angeles'))*1000)::float8 AS lo,(extract(epoch FROM (($1::date+1)::timestamp AT TIME ZONE 'America/Los_Angeles'))*1000)::float8 AS hi`,[day])).rows[0];
        const c=await call({}, {action:'calendar',at:new Date(bounds.lo+3600000).toISOString()});assert.equal(c.result.lo,bounds.lo);assert.equal(c.result.hi,bounds.hi);
        for(const time of [bounds.lo,bounds.lo+119999,bounds.lo+120000,bounds.hi-120001,bounds.hi-120000,bounds.hi-1,bounds.hi,bounds.hi+120000]){await setTime(new Date(time).toISOString());await same();await ledger();}
      }
      await setup();await setTime('2026-09-27T07:00:01.000Z');await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('2026-09-26',50980)");assert.equal((await same()).result.wire,null);await ledger();
    });
    await t.test('idle, paused, missing, strict-since and maintenance controls retain their source semantics',async()=>{
      for(const mode of ['legacy','maintenance','fallback']){await setup();await both('UPDATE youtube_status_control SET mode=$1',[mode]);await same({lane:'status',expectedFrame:FRAME+1});await ledger();}
      await setup();await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");await same();await same({lane:'status',expectedFrame:FRAME});await ledger();
      await both('UPDATE youtube_status_control SET dispatch_paused=true');assert.equal((await same()).result.wire,null);await same({lane:'status',expectedFrame:FRAME});
      await setup();await both("UPDATE youtube_status_control SET mode='maintenance'");await same({lane:'status',expectedFrame:FRAME,reconcile:true});await ledger();
      await setup();await both("UPDATE youtube_status_control SET strict_since='2026-09-28'");assert.equal((await same()).result.wire,null);
      await both('DELETE FROM youtube_status_control');assert.equal((await same()).result.wire,null);
    });
    await t.test('bounded rotating status selection, owner dictionary and zero work match the original wire',async()=>{
      for(const count of [0,1,50,51,100,101]){await setup();if(count)await roster(count);const r=await same({lane:'status',expectedFrame:FRAME});assert.equal(r.result.wire[8].length,Math.min(count,100));assert.equal(r.result.wire[3],count>100);await ledger();assert.ok(r.metrics.reduce((n,m)=>n+m.rows_read,0)<2500,'bounded status work must not repeatedly rebuild its owner dictionary');
        if(count>100){await setTime('2026-09-27T14:30:30.000Z');const rotated=await same({lane:'status',expectedFrame:FRAME+1});assert.equal(rotated.result.wire[8][0][0],'00000000101');}
        t.diagnostic(JSON.stringify({count,metrics:r.metrics,wireBytes:Buffer.byteLength(JSON.stringify(r.result))}));
      }
      await setup();await roster(5);await both("UPDATE stream SET is_hidden=true WHERE platform_video_id='00000000001'");await both("UPDATE stream SET status='ended' WHERE platform_video_id='00000000002'");await both("UPDATE stream SET platform_video_id='invalid' WHERE platform_video_id='00000000003'");assert.equal((await same({lane:'status',expectedFrame:FRAME})).result.wire[8].length,2);
      await both("UPDATE channel SET review_status='pending'");await setTime('2026-09-27T14:30:30.000Z');assert.equal((await same({lane:'status',expectedFrame:FRAME+1})).result.wire[8].length,0);
    });
    await t.test('owner dictionary is sorted and reuses indices across multiple channel identities',async()=>{
      await setup();await roster(100);
      for(let n=1;n<=4;n++){
        const otherOwner='UC'+String.fromCharCode(110-n).repeat(22);
        await both('INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,$2,\'fixture\',\'youtube\',true,\'approved\')',[id(1000+n),'owner-'+n]);
        await both('INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,\'youtube\',$3)',[id(2000+n),id(1000+n),otherOwner]);
        for(let v=n;v<=100;v+=5)await both('UPDATE stream SET channel_id=$1 WHERE platform_video_id=$2',[id(1000+n),String(v).padStart(11,'0')]);
      }
      const r=await same({lane:'status',expectedFrame:FRAME});assert.equal(r.result.wire[7].length,5);assert.ok(r.metrics.reduce((n,m)=>n+m.rows_read,0)<3000);await ledger();
    });
    await t.test('first-second frame gate, fallback cadence, total ceiling and protected reserve reject excess work',async()=>{
      await setup();await roster(51);await setTime('2026-09-27T14:30:01.000Z');assert.equal((await same({lane:'status',expectedFrame:FRAME})).result.wire,null);
      await setTime(NOW);await both("INSERT INTO youtube_admission_day(usage_date,status)VALUES('2026-09-27',6019)");assert.equal((await same({lane:'status',expectedFrame:FRAME})).result.wire,null);
      await both('UPDATE youtube_admission_day SET status=0,ordinary=50979');assert.equal((await same({lane:'status',expectedFrame:FRAME,dailyLimit:53000})).result.wire,null);await ledger();
      await setup();await roster(1);await both("UPDATE youtube_status_control SET mode='fallback'");await same({lane:'status',expectedFrame:FRAME});await setTime('2026-09-27T14:30:30.000Z');const idle=await same({lane:'status',expectedFrame:FRAME+1});assert.equal(idle.result.wire[2],null);await ledger();
    });
    await t.test('final frame/reset/overlap fences roll back debits and frame ownership before batch acknowledgement',async()=>{
      for(const [start,finish,lane,frame] of [[NOW,'2026-09-27T14:30:10.000Z','status',FRAME],['2026-09-27T06:57:59.999Z','2026-09-27T06:58:00.000Z','background',null],['2026-09-27T07:01:59.999Z','2026-09-27T07:02:00.000Z','background',null],['2026-09-27T06:59:59.999Z','2026-09-27T07:00:00.000Z','background',null]]){await setup();await roster(1);await setTime(start);const r=await call({lane,expectedFrame:frame},{finalAt:finish});assert.match(r.error,/expired|window/i);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__youtube_admission_day').first()).n,0);assert.equal((await d1.prepare('SELECT last_frame FROM public__youtube_status_frame').first()).last_frame,-1);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_youtube_admission').first()).n,0);}
    });
    await t.test('known database failure rolls everything back; unknown, late and missing acknowledgements never dispatch or refund',async()=>{
      await setup();await d1.prepare("CREATE TRIGGER reject_admission BEFORE UPDATE ON public__youtube_admission_day BEGIN SELECT RAISE(ABORT,'fixture failed commit');END").run();let r=await call({}, {action:'dispatch'});assert.match(r.error,/fixture failed commit/);assert.equal(r.dispatches,0);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__youtube_admission_day').first()).n,0);await d1.prepare('DROP TRIGGER reject_admission').run();
      for(const failure of [{lostAck:true},{missingAck:true},{delayAck:1100}]){r=await call({}, {action:'dispatch',...failure});assert.ok(r.error);assert.equal(r.calls,1);assert.equal(r.dispatches,0);}
      assert.equal((await d1.prepare("SELECT ordinary FROM public__youtube_admission_day WHERE usage_date='2026-09-27'").first()).ordinary,3);
      r=await call({}, {action:'dispatch',consumeTwice:true});assert.equal(r.dispatches,1);assert.match(r.error,/spent or mismatched/);
    });
    await t.test('invalid inputs and aborted requests do not dispatch SQL; skewed calendar cannot charge the wrong day',async()=>{
      await setup();for(const over of [{dailyLimit:0},{dailyLimit:60001},{keySuffix:'short'},{lane:'other'},{bucket:'other'},{lane:'status',bucket:'search'},{lane:'comments',bucket:'search'},{expectedFrame:1.1}]){const r=await call(over);assert.ok(r.error);assert.equal(r.calls,0);}
      for(const options of [{action:'dispatch',attempts:2},{aborted:true}]){const r=await call({},options);assert.ok(r.error);assert.equal(r.calls,0);}
      const r=await call({}, {wallAt:'2026-09-26T14:30:00.000Z'});assert.ok(r.error||r.result.wire===null);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__youtube_admission_day').first()).n,0);
    });
    await t.test('status adapter reconstructs the existing DTO and import leaves source control and counters untouched',async()=>{
      await setup();await roster(51);const r=await call({lane:'status',expectedFrame:FRAME},{action:'status'});assert.equal(r.error,undefined);assert.equal(r.result.receipt.work.length,51);assert.deepEqual(r.result.receipt.work[0],['00000000001',owner,0]);assert.equal(r.result.receipt.attempts,2);assert.equal(r.result.receipt.generation,6);
      const ctl=await d1.prepare('SELECT mode,generation,strict_since FROM public__youtube_status_control').first();assert.deepEqual(ctl,{mode:'fast',generation:6,strict_since:'2026-09-01'});
    });
  }finally{await pg?.close();await mf.dispose();}
});
