import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {youtubeFeatureSourceFingerprints} from './youtube-features-schema.mjs';
import {RESOLUTIONS} from './readiness-ledger.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',MS=Date.parse(NOW),DAY='2026-09-28';
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner='UC'+'a'.repeat(22),video='abcdefghijk',externalVideo='lmnopqrstuv';
const names=['channel','channel_platform_link','stream','external_streamer','external_stream','stream_collaborator','clip_channel','clip_video','youtube_status_control','youtube_status_frame','youtube_admission_day','youtube_quota_usage','youtube_comments_budget','watch_youtube_status_budget','youtube_live_refresh_budget','external_refresh_viewer_budget','reverse_collaborator_budget','external_live_control'];
const q=s=>'"'+s.replaceAll('"','""')+'"';
const functions=['youtube_charge_dates','admit_youtube_request','youtube_accounted_units','youtube_legacy_dispatch_allowed','lock_youtube_admission','claim_watch_youtube_status_feature','claim_watch_youtube_status_v2','claim_watch_youtube_video_status_feature','claim_watch_youtube_video_status_v2','reserve_youtube_comments_feature','reserve_youtube_comments_v2','reserve_reverse_collaborator','reserve_reverse_collaborator_feature','reserve_reverse_collaborator_v2'];
// One clock by default: now() and clock_timestamp() both read test_now(). With
// twoClocks, now() and current_date read test_txn_now() (transaction start; it
// follows test_now() until test_clock.txn is set) while clock_timestamp() stays
// on test_now(), as in a PostgreSQL transaction that began before the statement ran.
async function oracle({twoClocks=false}={}){const pg=new PGlite();const txnNow=twoClocks?'test_txn_now()':'test_now()';try{
  for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
    const defs=table.columns.map(c=>`${q(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default:''}`);
    for(const c of table.constraints.filter(c=>['p','u'].includes(c.kind)))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(q).join(',')})`);
    await pg.exec(`CREATE TABLE ${q(table.name)} (${defs.join(',')})`);
    for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  await pg.exec(`CREATE TABLE test_clock(t timestamptz);INSERT INTO test_clock VALUES('${NOW}');CREATE FUNCTION test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM test_clock'`);
  if(twoClocks)await pg.exec("ALTER TABLE test_clock ADD COLUMN txn timestamptz;CREATE FUNCTION test_txn_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT coalesce(txn,t) FROM test_clock'");
  const install=async(file,name)=>{const migration=readFileSync(root+'packages/db/migrations/'+file,'utf8');const body=migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;'))?.[0];assert.ok(body,name);await pg.exec(body.replaceAll('clock_timestamp()','test_now()').replaceAll(/\bnow\(\)/g,txnNow).replaceAll(/\bcurrent_date\b/gi,`(${txnNow} AT TIME ZONE 'UTC')::date`));};
  await pg.exec('ALTER TABLE youtube_admission_day ADD COLUMN IF NOT EXISTS comments integer NOT NULL DEFAULT 0 CHECK(comments BETWEEN 0 AND 300 AND comments<=ordinary)');
  await install('0084_external_refresh_viewer_budget.sql','reserve_external_refresh');for(const name of functions)await install(['admit_youtube_request','reserve_youtube_comments_feature','reserve_youtube_comments_v2'].includes(name)?'0103_youtube_comments_reserve.sql':'0097_youtube_status_admission.sql',name);
  // Production order: 0116 replaces the 0097 host claim (rejected mentions are skipped).
  await install('0116_status_claim_rejected_mentions.sql','claim_watch_youtube_status_feature');
  return pg;
}catch(e){await pg.close();throw e;}}

// The host claim's source is 0097 then 0116, as production has them. The exact
// definitions the oracle runs must be the ones the catalog, the port's
// fingerprints and the readiness ledger are pinned to.
test('host claim source definitions after 0116 match the catalog, port fingerprints and ledger pins',async()=>{
  const pg=new PGlite();
  try{
    const source=(file,name)=>{const body=readFileSync(root+'packages/db/migrations/'+file,'utf8').match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;'))?.[0];assert.ok(body,file+' '+name);return body;};
    const names=['claim_watch_youtube_status','claim_watch_youtube_status_feature','claim_watch_youtube_status_v2'];
    for(const name of names)await pg.exec(source('0097_youtube_status_admission.sql',name));
    for(const name of names.slice(0,2))await pg.exec(source('0116_status_claim_rejected_mentions.sql',name));
    assert.doesNotMatch(readFileSync(root+'packages/db/migrations/0116_status_claim_rejected_mentions.sql','utf8'),/FUNCTION public\.claim_watch_youtube_status_v2\(/,'0116 leaves the _v2 wrapper alone');
    for(const name of names){
      const hash=(await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(uuid,text,integer)'::regprocedure)) hash`)).rows[0].hash;
      const item=catalog.functions.find(f=>f.schema==='public'&&f.name===name);
      assert.equal(item.definitionMd5,hash,'catalog '+name);
      if(name!=='claim_watch_youtube_status')assert.equal(youtubeFeatureSourceFingerprints[name],hash,'port fingerprint '+name);
      assert.equal(RESOLUTIONS.find(r=>r.key===`function:public.${name}(${item.arguments})`)?.pin,hash,'ledger pin '+name);
    }
  }finally{await pg.close();}
});

test('native feature claims preserve atomic budgets, leases and shared admission',async t=>{
  const native=await build({stdin:{resolveDir:root,contents:`
    import {reserveYouTubeComments,claimWatchYouTubeStatus,claimWatchYouTubeVideoStatus,reserveReverseLookup,reserveReverseYouTube,reserveExternalRefresh} from './packages/db/src/d1/youtube-features.ts';
    export default {async fetch(request,env){const d=await request.json();wall=Date.parse(d.at);let calls=0,metrics=[];
      const wrap=s=>({bind:(...v)=>wrap(s.bind(...v)),rawStatement:s});
      const db={prepare:q=>wrap(env.DB.prepare(q.replaceAll(${JSON.stringify(clockSQL)},q.includes('SET final_ms=')&&d.finalAt?String(Date.parse(d.finalAt)):'(SELECT t FROM test_clock)'))),batch:async qs=>{calls++;const r=await env.DB.batch(qs.map(s=>s.rawStatement));metrics=r.map(x=>x.meta);if(d.lostAck)throw Error('lost feature acknowledgement');if(d.missingAck)r[1].results=[];return r;}};
      try{const ctl=new AbortController();if(d.aborted)ctl.abort(Error('fixture aborted'));let result;const a=d.args;
        if(d.action==='comments')result=await reserveYouTubeComments(db,a.video,a.key,a.limit,ctl.signal);
        else if(d.action==='host')result=await claimWatchYouTubeStatus(db,a.host,a.key,a.limit,ctl.signal);
        else if(d.action==='video')result=await claimWatchYouTubeVideoStatus(db,a.video,a.key,a.limit,ctl.signal);
        else if(d.action==='lookup')result=await reserveReverseLookup(db,ctl.signal);
        else if(d.action==='reverse')result=await reserveReverseYouTube(db,a.kind,a.key,a.limit,ctl.signal);
        else result=await reserveExternalRefresh(db,a.platform,a.units,a.viewer,ctl.signal);
        return Response.json({result,calls,metrics});
      }catch(error){return Response.json({error:error.message,calls,metrics});}
    }};`},banner:{js:`let wall=${MS};const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[wall]));}static now(){return wall;}};`},bundle:true,nodePaths:[root+'packages/db/node_modules'],write:false,platform:'browser',format:'esm',target:'es2022',metafile:true});
  assert.ok(!Object.keys(native.metafile.inputs).some(p=>/\/node_modules\/(postgres|pg)\/|drizzle-orm\/postgres-js/.test(p)));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'youtube-features',modules:true,script:native.outputFiles[0].text,compatibilityDate:'2026-09-01',d1Databases:{DB:'youtube-features-local'}}]}),telemetry:{enabled:false}});
  let pg;
  try{
    pg=await oracle();const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE test_clock(t INTEGER)').run();await d1.prepare('INSERT INTO test_clock VALUES(?)').bind(MS).run();
    for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll('DEFAULT ('+clockSQL+')','DEFAULT ('+MS+')').replaceAll(clockSQL,'(SELECT t FROM test_clock)')).run();
    let at=NOW;const base={video,key:'key123',limit:60000,host:id(3),kind:'ordinary',platform:'youtube',units:1,viewer:false};
    const call=async(action,args={},options={})=>(await mf.dispatchFetch('https://offline.test/',{method:'POST',body:JSON.stringify({at,action,args:{...base,...args},...options})})).json();
    const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
    const setTime=async time=>{at=time;await pg.query('UPDATE test_clock SET t=$1',[time]);await d1.prepare('UPDATE test_clock SET t=?').bind(Date.parse(time)).run();};
    const setup=async()=>{await pg.exec('TRUNCATE '+names.join(','));for(const n of ['clip_video','clip_channel','stream_collaborator','external_stream','external_streamer','stream','channel_platform_link','channel',...names.slice(8).filter(n=>!['clip_channel','clip_video'].includes(n))])await d1.prepare('DELETE FROM public__'+n).run();await setTime(NOW);await both("INSERT INTO youtube_status_control(id,mode,generation,strict_since)VALUES(true,'fallback',9,'2026-09-01')");await both("INSERT INTO reverse_collaborator_budget(id,usage_date)VALUES(true,$1)",[DAY]);await both("INSERT INTO channel(id,slug,display_name,primary_platform,is_active,review_status)VALUES($1,'fixture','fixture','youtube',true,'approved')",[id(1)]);await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube',$3)",[id(2),id(1),owner]);await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube',$3,'host','live')",[id(3),id(1),video]);};
    const external=async(n=1,over={})=>{const v=over.video??(n===1?externalVideo:String(n).padStart(11,'0'));await both("INSERT INTO external_streamer(id,raw_name,platform,platform_channel_id,review_status)VALUES($1,$3,'youtube',$2,'approved')",[id(100+n),'UC'+String(n).padStart(22,'0'),'guest-'+n]);await both("INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,status,expires_at,watch_status_checked_at)VALUES($1,$2,'youtube',$3,$4,$5,$6)",[id(200+n),id(100+n),v,over.status??'scheduled',over.expires??'2026-09-28T15:00:00.000Z',over.checked??null]);if(over.link!==false)await both("INSERT INTO stream_collaborator(id,stream_id,external_streamer_id,raw_name,confidence,review_status)VALUES($1,$2,$3,$5,1,$4)",[id(300+n),id(3),id(100+n),over.review??'pending','guest-'+n]);return v;};
    const source=async(action,args={})=>{const a={...base,...args};let sql,values;
      if(action==='comments'){sql='reserve_youtube_comments_v2($1,$2,$3)';values=[a.video,a.key,a.limit];}
      else if(action==='host'){sql='claim_watch_youtube_status_v2($1,$2,$3)';values=[a.host,a.key,a.limit];}
      else if(action==='video'){sql='claim_watch_youtube_video_status_v2($1,$2,$3)';values=[a.video,a.key,a.limit];}
      else if(action==='lookup'){sql="reserve_reverse_collaborator('lookup','',60000)";values=[];}
      else if(action==='reverse'){sql='reserve_reverse_collaborator_v2($1,$2,$3)';values=[a.kind,a.key,a.limit];}
      else {sql='reserve_external_refresh($1,$2,$3)';values=[a.platform,a.units,a.viewer];}
      return (await pg.query('SELECT '+sql+' AS result',values)).rows[0].result;
    };
    const tables={youtube_admission_day:['usage_date','ordinary','comments','status','search','last_key_suffix'],youtube_quota_usage:['usage_date','api_key_suffix','units_used','calls_count'],youtube_comments_budget:['id','usage_date','units_reserved'],watch_youtube_status_budget:['id','usage_date','units_reserved'],youtube_live_refresh_budget:['id','usage_date','units_reserved'],external_refresh_viewer_budget:['platform','usage_date','units_reserved'],reverse_collaborator_budget:['id','usage_date','lookups','searches','ordinary'],external_live_control:['id','enabled','twitch_day','twitch_requests'],external_stream:['id','watch_status_checked_at']};
    const compare=async()=>{for(const [table,cols] of Object.entries(tables)){const meta=catalog.tables.find(t=>t.schema==='public'&&t.name===table);const projection=cols.map(n=>{const type=meta.columns.find(c=>c.name===n).type;return type==='boolean'?n+'::int AS '+n:type==='date'?n+'::text AS '+n:type==='timestamp with time zone'?`to_char(${n} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${n}`:n;}).join(',');const actual=(await d1.prepare(`SELECT ${cols.join(',')} FROM public__${table} ORDER BY ${cols.slice(0,2).join(',')}`).all()).results;const expected=(await pg.query(`SELECT ${projection} FROM ${table} ORDER BY ${cols.slice(0,2).join(',')}`)).rows;assert.deepEqual(actual,expected,table);}for(const name of ['app_youtube_feature','app_youtube_admission'])assert.equal((await d1.prepare('SELECT count(*) AS n FROM '+name).first()).n,0);};
    const norm=r=>{if(r?.work)r={...r,work:r.work.map(w=>({...w,checked_at:new Date(w.checked_at).toISOString()})).sort((a,b)=>a.id.localeCompare(b.id))};return r;};
    const same=async(action,args={})=>{const p=await source(action,args),r=await call(action,args);assert.equal(r.error,undefined);assert.deepEqual(norm(r.result),norm(p));await compare();return r;};

    await t.test('comments accept visible roster/clip videos, reserve once before dispatch and preserve unavailable/limited states',async()=>{
      await setup();assert.equal((await same('comments')).result.state,'ok');await both('UPDATE stream SET is_hidden=true');assert.equal((await same('comments')).result.state,'unavailable');
      await both("INSERT INTO clip_channel(id,platform_channel_id,review_status)VALUES($1,'UCclip','approved')",[id(4)]);await both("INSERT INTO clip_video(id,clip_channel_id,platform_video_id,title,status)VALUES($1,$2,$3,'clip','visible')",[id(5),id(4),externalVideo]);assert.equal((await same('comments',{video:externalVideo})).result.state,'ok');await both("UPDATE clip_channel SET review_status='rejected'");assert.equal((await same('comments',{video:externalVideo})).result.state,'unavailable');
      await both('UPDATE stream SET is_hidden=false');await both('UPDATE youtube_comments_budget SET units_reserved=300');assert.equal((await same('comments')).result.state,'limited');await both('UPDATE youtube_comments_budget SET units_reserved=0');await both('UPDATE youtube_admission_day SET ordinary=44999');assert.equal((await same('comments')).result.state,'ok');
    });
    await t.test('0103 strict comment reserve survives high usage while legacy keeps its percentage gate',async()=>{
      await setup();await both('INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES($1,50680)',[DAY]);const r=await same('comments');assert.equal(r.result.state,'ok');assert.equal(r.calls,1);assert.equal((await d1.prepare('SELECT comments FROM public__youtube_admission_day').first()).comments,1);
      t.diagnostic(JSON.stringify({case:'reserved-comment',bytes:Buffer.byteLength(JSON.stringify(r.result)),metrics:r.metrics}));
      await setup();await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");await both("INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)VALUES($1,'key123',44999,1)",[DAY]);assert.equal((await same('comments')).result.state,'limited');await both('UPDATE youtube_quota_usage SET units_used=44998');assert.equal((await same('comments')).result.state,'ok');
    });
    await t.test('0103 feature and shared comment debits are atomic across concurrency, midnight and lost receipts',async()=>{
      await setup();await both('INSERT INTO youtube_admission_day(usage_date,ordinary,comments)VALUES($1,50979,299)',[DAY]);await both('INSERT INTO youtube_comments_budget(id,usage_date,units_reserved)VALUES(true,$1,299)',[DAY]);
      const r=await Promise.all(Array.from({length:10},()=>call('comments')));assert.equal(r.filter(x=>x.result?.state==='ok').length,1);assert.deepEqual(await d1.prepare('SELECT ordinary,comments FROM public__youtube_admission_day').first(),{ordinary:50980,comments:300});assert.equal((await d1.prepare('SELECT units_reserved FROM public__youtube_comments_budget').first()).units_reserved,300);
      await setup();await setTime('2026-09-28T07:00:01.000Z');assert.equal((await same('comments')).result.state,'ok');assert.equal((await d1.prepare('SELECT count(*) n FROM public__youtube_admission_day WHERE ordinary=1 AND comments=1').first()).n,2);
      await both("UPDATE youtube_admission_day SET ordinary=300,comments=300 WHERE usage_date='2026-09-27'");assert.equal((await same('comments')).result,null);assert.equal((await d1.prepare('SELECT units_reserved FROM public__youtube_comments_budget').first()).units_reserved,1);
      await setup();const lost=await call('comments',{}, {lostAck:true});assert.ok(lost.error);assert.deepEqual(await d1.prepare('SELECT ordinary,comments FROM public__youtube_admission_day').first(),{ordinary:1,comments:1});assert.equal((await d1.prepare('SELECT units_reserved FROM public__youtube_comments_budget').first()).units_reserved,1);
      await setup();const late=await call('comments',{}, {finalAt:'2026-09-28T14:30:05.000Z'});assert.ok(late.error);assert.equal((await d1.prepare('SELECT count(*) n FROM public__youtube_admission_day').first()).n,0);assert.equal((await d1.prepare('SELECT count(*) n FROM public__youtube_comments_budget').first()).n,0);
    });

    await t.test('legacy prepayment is recorded once and strict accounting never changes the legacy observation ledger',async()=>{
      for(const action of ['comments','reverse','host','video']){await setup();await external();await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");const r=await same(action,{video:action==='video'?externalVideo:video});assert.ok(r.result);assert.equal((await d1.prepare('SELECT units_used FROM public__youtube_quota_usage').first()).units_used,1);assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__youtube_admission_day').first()).n,0);}
    });
    await t.test('shared quota denial rolls back feature budgets and watch cooldown rather than retaining a partial claim',async()=>{
      for(const action of ['comments','reverse','host','video']){await setup();await external();await setTime('2026-09-28T07:00:01.000Z');await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES('2026-09-27',50980)");assert.equal((await same(action,{video:action==='video'?externalVideo:video})).result,null);}
      await setup();await external();await both("INSERT INTO youtube_admission_day(usage_date,ordinary)VALUES($1,50980)",[DAY]);assert.equal((await same('host')).result,null);
    });
    await t.test('watch feature denials retain cooldowns while nested refresh failure does not spend feature counters',async()=>{
      await setup();await external();await both("INSERT INTO youtube_live_refresh_budget(id,usage_date,units_reserved)VALUES(true,$1,5000)",[DAY]);assert.equal((await same('host')).result,null);assert.equal((await d1.prepare('SELECT watch_status_checked_at FROM public__external_stream').first()).watch_status_checked_at,'2026-09-28T14:30:00.000000Z');assert.equal((await d1.prepare('SELECT units_reserved FROM public__watch_youtube_status_budget').first()).units_reserved,0);
      await setup();await external();await both("INSERT INTO youtube_admission_day(usage_date,ordinary,status)VALUES($1,50980,3020)",[DAY]);assert.equal((await same('host')).result,null);assert.ok((await d1.prepare('SELECT watch_status_checked_at FROM public__external_stream').first()).watch_status_checked_at);
    });
    await t.test('0116: a rejected-only mention neither claims nor spends, while pending, approved and mixed mentions of one guest claim once',async()=>{
      const mention=(n,review,k=1,host=id(3))=>both("INSERT INTO stream_collaborator(id,stream_id,external_streamer_id,raw_name,confidence,review_status)VALUES($1,$2,$3,$5,1,$4)",[id(400+10*n+k),host,id(100+n),review,'guest-'+n+'-alt-'+k]);
      const d1Value=async sql=>Object.values(await d1.prepare(sql).first()??{n:null})[0];
      const unspent=async()=>{
        assert.equal(await d1Value('SELECT count(*) FROM public__external_stream WHERE watch_status_checked_at IS NOT NULL'),0,'no cooldown stamp');
        assert.equal(await d1Value('SELECT coalesce(sum(units_reserved),0) FROM public__watch_youtube_status_budget'),0,'no feature budget');
        assert.equal(await d1Value('SELECT coalesce(sum(units_reserved),0) FROM public__youtube_live_refresh_budget'),0,'no refresh budget');
        assert.equal(await d1Value('SELECT coalesce(sum(units_reserved),0) FROM public__external_refresh_viewer_budget'),0,'no viewer budget');
        assert.equal(await d1Value('SELECT count(*) FROM public__youtube_admission_day'),0,'no shared admission');
        assert.equal(await d1Value('SELECT count(*) FROM public__youtube_quota_usage'),0,'no legacy ledger');
      };
      const once=async r=>{
        assert.deepEqual(r.result.work.map(w=>w.id),[id(201)]);
        assert.equal(await d1Value('SELECT units_reserved FROM public__watch_youtube_status_budget'),1);
        assert.equal(await d1Value('SELECT units_reserved FROM public__youtube_live_refresh_budget'),1);
        assert.equal(await d1Value('SELECT coalesce(sum(ordinary+status),0) FROM public__youtube_admission_day'),1);
      };
      // The only mention of an approved guest is rejected: nothing to check, nothing spent.
      await setup();await external(1,{review:'rejected'});let r=await same('host');assert.equal(r.result,null);await unspent();
      t.diagnostic(JSON.stringify({case:'rejected-only-host',reads:r.metrics.reduce((n,m)=>n+m.rows_read,0),metrics:r.metrics}));
      // The same holds on the legacy observation ledger.
      await setup();await external(1,{review:'rejected'});await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");assert.equal((await same('host')).result,null);await unspent();
      // A rejected mention on this host is not rescued by a pending mention on another live host.
      await setup();await external(1,{review:'rejected'});await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube','otherhost01','other','live')",[id(4),id(1)]);await mention(1,'pending',1,id(4));
      assert.equal((await same('host')).result,null);await unspent();await once(await same('host',{host:id(4)}));
      // A rejected mention beside a pending or approved mention of the same guest: one claim, one unit.
      for(const review of ['pending','approved']){await setup();await external(1,{review:'rejected'});await mention(1,review);await once(await same('host'));}
      for(const review of ['pending','approved']){await setup();await external(1,{review});await mention(1,'rejected');await mention(1,'rejected',2);await once(await same('host'));}
      // Unchanged: a pending mention inherits the account's approval; an approved one claims.
      for(const review of ['pending','approved']){await setup();await external(1,{review});await once(await same('host'));}
      // Rejected guests are skipped before the 24 cap, not after it.
      await setup();for(let n=1;n<=32;n++)await external(n,{review:n%5===0?'rejected':'pending'});r=await same('host');
      assert.deepEqual(r.result.work.map(w=>w.id).sort(),Array.from({length:32},(_,i)=>i+1).filter(n=>n%5).slice(0,24).map(n=>id(200+n)));
      assert.equal(await d1Value("SELECT count(*) FROM public__external_stream WHERE watch_status_checked_at IS NOT NULL"),24);
      t.diagnostic(JSON.stringify({case:'24host-claims-6rejected',reads:r.metrics.reduce((n,m)=>n+m.rows_read,0),metrics:r.metrics,bytes:Buffer.byteLength(JSON.stringify(r.result))}));
    });
    await t.test('host claims cap24 over visible mentions, retain secondary identities and reject noneligible or roster-duplicate videos',async()=>{
      await setup();for(let n=1;n<=26;n++)await external(n,{review:n%2?'pending':'approved'});const r=await same('host');assert.equal(r.result.work.length,24);t.diagnostic(JSON.stringify({case:'24host-claims',reads:r.metrics.reduce((n,m)=>n+m.rows_read,0),metrics:r.metrics,bytes:Buffer.byteLength(JSON.stringify(r.result))}));
      await setup();for(let n=1;n<=26;n++)await external(n,{review:'rejected'});const none=await same('host');assert.equal(none.result,null);t.diagnostic(JSON.stringify({case:'26rejected-host-mentions',reads:none.metrics.reduce((n,m)=>n+m.rows_read,0),metrics:none.metrics}));
      await setup();await external();await both("UPDATE external_streamer SET platform='twitch',platform_channel_id='twitchid',secondary_platform='youtube',secondary_channel_id=$1",[owner]);assert.equal((await same('host')).result.work[0].channel_id,owner);
      for(const mutation of ["UPDATE stream SET status='ended'","UPDATE external_streamer SET review_status='pending'","UPDATE external_stream SET status='live'","UPDATE external_stream SET expires_at='2026-09-28T14:30:00.000000Z'","UPDATE external_stream SET platform_video_id='invalid'","UPDATE external_streamer SET platform_channel_id='invalid'"]){await setup();await external();await both(mutation);assert.equal((await same('host')).result,null);}
      await setup();await external();await both('UPDATE external_stream SET platform_video_id=$1',[video]);assert.equal((await same('host')).result,null);
    });
    await t.test('host selection avoids repeated relationship scans with a representative unrelated catalog',async()=>{
      await setup();for(let n=1;n<=24;n++)await external(n);
      await both("INSERT INTO external_streamer(id,raw_name,platform,platform_channel_id,review_status)VALUES($1,'unrelated','youtube',$2,'approved')",[id(999),'UC'+'z'.repeat(22)]);
      for(let n=0;n<300;n++)await both("INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,status,expires_at)VALUES($1,$2,'youtube',$3,'scheduled','2026-09-28T15:00:00.000000Z')",[id(2000+n),id(999),'Z'+String(n).padStart(10,'0')]);
      const selection=buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements.find(s=>s.id==='youtube-feature-apply').sql.split(';').find(s=>s.includes("SET state=json_set(state,'$.work'"));
      t.diagnostic(JSON.stringify({case:'host-selection-plan',plan:(await d1.prepare('EXPLAIN QUERY PLAN '+selection).all()).results}));
      const r=await same('host');assert.equal(r.result.work.length,24);const reads=r.metrics.reduce((n,m)=>n+m.rows_read,0);t.diagnostic(JSON.stringify({case:'24host-300unrelated',reads,metrics:r.metrics}));assert.ok(reads<5000,'host relationships must not be rebuilt for each unrelated video');
    });
    await t.test('watched-video twenty-minute lease and event-derived viewer subset preserve exact boundary and priority',async()=>{
      await setup();await external(1,{status:'live',link:false,checked:'2026-09-28T14:10:00.000001Z'});assert.equal((await same('video',{video:externalVideo})).result,null);await both("UPDATE external_stream SET watch_status_checked_at='2026-09-28T14:10:00.000000Z'");assert.ok((await same('video',{video:externalVideo})).result);assert.equal((await d1.prepare('SELECT units_reserved FROM public__external_refresh_viewer_budget').first()).units_reserved,1);
      await setup();await external(1,{status:'live'});assert.ok((await same('video',{video:externalVideo})).result);assert.equal((await d1.prepare('SELECT units_reserved FROM public__external_refresh_viewer_budget').first()).units_reserved,0);
      await setup();await external(1,{status:'live',review:'rejected'});assert.ok((await same('video',{video:externalVideo})).result);assert.equal((await d1.prepare('SELECT units_reserved FROM public__external_refresh_viewer_budget').first()).units_reserved,1);
      await setup();await external(1,{checked:'2026-09-28T14:28:00.000001Z'});assert.equal((await same('host')).result,null);await both("UPDATE external_stream SET watch_status_checked_at='2026-09-28T14:28:00.000000Z'");assert.ok((await same('host')).result);
    });
    await t.test('cache-only reverse lookup stays available while dispatch is paused; provider modes and ceilings stay separate',async()=>{
      await setup();await both('UPDATE youtube_status_control SET dispatch_paused=true');assert.equal((await same('lookup')).result,true);assert.equal((await same('reverse')).result,null);assert.equal((await same('comments')).result,null);await both('UPDATE youtube_status_control SET dispatch_paused=false');
      await same('reverse',{kind:'search'});await same('reverse',{kind:'ordinary'});await both('UPDATE reverse_collaborator_budget SET lookups=20,searches=20,ordinary=60');assert.equal((await same('lookup')).result,false);assert.equal((await same('reverse',{kind:'search'})).result,null);assert.equal((await same('reverse')).result,null);
      await both("UPDATE reverse_collaborator_budget SET usage_date='2026-09-27'");assert.equal((await same('lookup')).result,true);await both("UPDATE reverse_collaborator_budget SET usage_date='2026-09-29'");assert.equal((await same('lookup')).result,false);
    });
    await t.test('standalone refresh shares5000/500 and512/48 limits, resets only past days and undoes viewer debit on denial',async()=>{
      await setup();await same('refresh',{viewer:true,units:4});await both('UPDATE youtube_live_refresh_budget SET units_reserved=5000');assert.equal((await same('refresh',{viewer:true})).result,false);await both('UPDATE youtube_live_refresh_budget SET units_reserved=0');await both('UPDATE external_refresh_viewer_budget SET units_reserved=500');assert.equal((await same('refresh',{viewer:true})).result,false);assert.equal((await same('refresh')).result,true);
      await both("INSERT INTO external_live_control(id,enabled,twitch_day,twitch_requests)VALUES(true,true,$1,508)",[DAY]);assert.equal((await same('refresh',{platform:'twitch',units:4,viewer:true})).result,true);assert.equal((await same('refresh',{platform:'twitch',units:4,viewer:true})).result,false);
      await both("UPDATE youtube_live_refresh_budget SET usage_date='2026-09-29'");assert.equal((await same('refresh')).result,false);await both("UPDATE youtube_live_refresh_budget SET usage_date='2026-09-27'");assert.equal((await same('refresh')).result,true);
    });
    await t.test('independent callers cannot exceed feature caps or duplicate watch leases',async()=>{
      await setup();await both('INSERT INTO youtube_comments_budget VALUES(true,$1,299)',[DAY]);const c=await Promise.all(Array.from({length:8},()=>call('comments')));assert.equal(c.filter(r=>r.result?.state==='ok').length,1);assert.equal((await d1.prepare('SELECT ordinary FROM public__youtube_admission_day').first()).ordinary,1);
      await setup();await external();const w=await Promise.all(Array.from({length:8},()=>call('host')));assert.equal(w.filter(r=>r.result?.work?.length).length,1);assert.equal((await d1.prepare('SELECT units_reserved FROM public__watch_youtube_status_budget').first()).units_reserved,1);
      await setup();await both('UPDATE reverse_collaborator_budget SET lookups=19');assert.equal((await Promise.all(Array.from({length:8},()=>call('lookup')))).filter(r=>r.result).length,1);
    });
    await t.test('the final deadline rolls back cache-only and refresh budgets and declined watch cooldowns',async()=>{
      for(const action of ['lookup','refresh','host']){
        await setup();if(action==='host'){await external();await both('INSERT INTO watch_youtube_status_budget VALUES(true,$1,1500,$2)',[DAY,NOW]);}
        const r=await call(action,{}, {finalAt:'2026-09-28T14:30:01.000Z'});assert.match(r.error??'',/expired/);assert.equal(r.calls,1);await compare();
      }
    });
    await t.test('late, failed and ambiguous acknowledgements preserve atomicity without retry or refund',async()=>{
      await setup();let r=await call('comments',{}, {finalAt:'2026-09-28T14:30:05.000Z'});assert.match(r.error,/expired/);await compare();
      await d1.prepare("CREATE TRIGGER reject_feature BEFORE UPDATE ON public__youtube_admission_day BEGIN SELECT RAISE(ABORT,'fixture feature write failed');END").run();r=await call('comments');assert.match(r.error,/fixture feature write failed/);await compare();await d1.prepare('DROP TRIGGER reject_feature').run();
      r=await call('comments',{}, {lostAck:true});assert.match(r.error,/lost feature/);assert.equal(r.calls,1);assert.equal((await d1.prepare('SELECT units_reserved FROM public__youtube_comments_budget').first()).units_reserved,1);assert.equal((await d1.prepare('SELECT ordinary FROM public__youtube_admission_day').first()).ordinary,1);
      r=await call('comments',{}, {missingAck:true});assert.ok(r.error);assert.equal((await d1.prepare('SELECT ordinary FROM public__youtube_admission_day').first()).ordinary,2);
      r=await call('comments',{}, {aborted:true});assert.ok(r.error);assert.equal(r.calls,0);
    });
    // Reviews of PR #1352 (rounds 2 and 3): differences that predate the 0116 port
    // and that the native claims keep. They are asserted side by side, not through
    // same(), because the two backends are expected to differ here.
    // Record: docs/d1-migration-attestations.md, "Watch-status claim: accepted deviations".
    await t.test('accepted deviations from PostgreSQL (attested)',async t=>{
      const tableNames=new RegExp('\\b('+names.join('|')+')\\b','g');
      const read=async(side,sql)=>side==='pg'?(await pg.query(sql)).rows:(await d1.prepare(sql.replaceAll(tableNames,'public__$1')).all()).results;
      const cooled={pg:`SELECT to_char(watch_status_checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM external_stream WHERE watch_status_checked_at IS NOT NULL`,d1:'SELECT watch_status_checked_at AS at FROM external_stream WHERE watch_status_checked_at IS NOT NULL'};
      // Every row a watch-status claim can write, in one shape for both backends. Not read:
      // the updated_at columns (and any column default, which reads the real clock).
      const written=async side=>({
        watch:await read(side,'SELECT CAST(usage_date AS text) AS day,units_reserved AS units FROM watch_youtube_status_budget'),
        viewer:await read(side,'SELECT platform,CAST(usage_date AS text) AS day,units_reserved AS units FROM external_refresh_viewer_budget'),
        refresh:await read(side,'SELECT CAST(usage_date AS text) AS day,units_reserved AS units FROM youtube_live_refresh_budget'),
        admission:await read(side,'SELECT CAST(usage_date AS text) AS day,ordinary,status,search,comments,last_key_suffix AS suffix FROM youtube_admission_day ORDER BY usage_date'),
        ledger:await read(side,'SELECT CAST(usage_date AS text) AS day,api_key_suffix AS suffix,units_used AS units,calls_count AS calls FROM youtube_quota_usage ORDER BY usage_date'),
        cooldowns:(await read(side,cooled[side])).map(r=>r.at),
      });
      const nothing={watch:[],viewer:[],refresh:[],admission:[],ledger:[],cooldowns:[]};
      const units=(day,n)=>[{day,units:n}],viewerUnits=(day,n)=>[{platform:'youtube',day,units:n}];
      const admitted=(...days)=>days.map(day=>({day,ordinary:1,status:0,search:0,comments:0,suffix:'key123'})),prepaid=day=>[{day,suffix:'key123',units:1,calls:1}];
      const seed=async rows=>{
        if(rows.watch)await both('INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)VALUES(true,$1,$2)',rows.watch);
        if(rows.refresh)await both('INSERT INTO youtube_live_refresh_budget(id,usage_date,units_reserved)VALUES(true,$1,$2)',rows.refresh);
        if(rows.viewer)await both("INSERT INTO external_refresh_viewer_budget(platform,usage_date,units_reserved)VALUES('youtube',$1,$2)",rows.viewer);
      };
      const idle=async()=>{for(const name of ['app_youtube_feature','app_youtube_admission'])assert.equal((await d1.prepare('SELECT count(*) AS n FROM '+name).first()).n,0,name);};
      const guest=[id(201)],target=action=>action==='video'?{video:externalVideo}:{};
      const stamp=iso=>iso.replace(/\.(\d{3})Z$/,'.$1000Z'),unlinked={status:'live',link:false};// unlinked: no live host mention, so viewer priority
      // The source ceilings the fixtures below sit on (native: youtube-features-schema.mjs).
      const WATCH=1500,REFRESH=5000,VIEWER=500;
      const sql=file=>readFileSync(root+'packages/db/migrations/'+file,'utf8');
      for(const file of ['0116_status_claim_rejected_mentions.sql','0097_youtube_status_admission.sql'])assert.ok(sql(file).includes('b.units_reserved<'+WATCH+'));'),file+' watch ceiling');
      assert.ok(sql('0084_external_refresh_viewer_budget.sql').includes('b.units_reserved+p_units<='+REFRESH+')'),'refresh ceiling');
      assert.ok(sql('0084_external_refresh_viewer_budget.sql').includes("b.units_reserved+p_units<=CASE WHEN p_platform='youtube' THEN "+VIEWER+' ELSE'),'viewer ceiling');

      await t.test('P3 absent youtube_status_control row: PostgreSQL can leave zero budget rows and a cooldown stamp, native writes nothing, neither returns a claim',async()=>{
        // PostgreSQL: _v2 reads no pause flag and continues; _feature creates the day's zero rows
        // before it looks for work. Native: the active gate needs the control row, so nothing runs.
        // What PostgreSQL keeps depends on what _feature returns:
        //  - no eligible work: the two zero rows;
        //  - eligible work refused by a feature budget: the cooldown stamp as well, because
        //    _feature returns no work and _v2 returns before the shared admission;
        //  - work: the shared admission finds no control row and _v2 undoes the whole claim
        //    (YT001), zero rows and cooldown included, so nothing differs from native.
        const zero={watch:units(DAY,0),viewer:viewerUnits(DAY,0)},cooldown={cooldowns:[stamp(NOW)]};
        const seeded=rows=>({...(rows.watch&&{watch:units(...rows.watch)}),...(rows.refresh&&{refresh:units(...rows.refresh)}),...(rows.viewer&&{viewer:viewerUnits(...rows.viewer)})});
        for(const c of [
          {name:'host whose only mention is rejected',action:'host',fixture:{review:'rejected'},pg:zero},
          {name:'watched video that cannot be claimed',action:'video',fixture:{status:'ended'},pg:zero},
          {name:'host, eligible mention, watch budget full',action:'host',fixture:{review:'pending'},seed:{watch:[DAY,WATCH]},pg:{watch:units(DAY,WATCH),viewer:viewerUnits(DAY,0),...cooldown}},
          {name:'watched video, claimable, watch budget full',action:'video',fixture:unlinked,seed:{watch:[DAY,WATCH]},pg:{watch:units(DAY,WATCH),viewer:viewerUnits(DAY,0),...cooldown}},
          {name:'host, eligible mention, refresh budget full',action:'host',fixture:{review:'pending'},seed:{refresh:[DAY,REFRESH]},pg:{...zero,refresh:units(DAY,REFRESH),...cooldown}},
          {name:'watched video, claimable, refresh budget full',action:'video',fixture:unlinked,seed:{refresh:[DAY,REFRESH]},pg:{...zero,refresh:units(DAY,REFRESH),...cooldown}},
          {name:'viewer-priority video, viewer budget full',action:'video',fixture:unlinked,seed:{viewer:[DAY,VIEWER]},pg:{watch:units(DAY,0),viewer:viewerUnits(DAY,VIEWER),...cooldown}},
          {name:'host with an eligible pending mention',action:'host',fixture:{review:'pending'},pg:{}},
          {name:'watched video that can be claimed',action:'video',fixture:unlinked,pg:{}},
          {name:'host, eligible mention, viewer budget full (a host claim spends no viewer unit)',action:'host',fixture:{review:'pending'},seed:{viewer:[DAY,VIEWER]},pg:{viewer:viewerUnits(DAY,VIEWER)}},
        ]){
          await setup();await external(1,c.fixture);await both('DELETE FROM youtube_status_control');await seed(c.seed??{});
          const p=await source(c.action,target(c.action)),r=await call(c.action,target(c.action));
          // No claim means no permit: neither backend authorises a provider request.
          assert.equal(p,null,c.name+': PostgreSQL returns no claim');
          assert.equal(r.error,undefined,c.name);assert.equal(r.result,null,c.name+': native returns no claim');
          assert.deepEqual(await written('pg'),{...nothing,...c.pg},c.name+': PostgreSQL');
          assert.deepEqual(await written('d1'),{...nothing,...seeded(c.seed??{})},c.name+': native changes nothing');await idle();
        }
        // The full rollback is _v2's doing: called on its own, _feature claims without a control row.
        await setup();await external(1,{review:'pending'});await pg.query('DELETE FROM youtube_status_control');
        assert.deepEqual((await pg.query('SELECT id FROM claim_watch_youtube_status_feature($1,$2,$3)',[id(3),'key123',60000])).rows,[{id:guest[0]}]);
      });

      await t.test('P2 claim transaction straddling Pacific midnight: PostgreSQL reserves the refresh unit on the day the transaction began, native on the day the command runs',async()=>{
        // 07:00:00Z is Pacific midnight on this date. PostgreSQL's claim takes its watch-budget day
        // from clock_timestamp(), but reserve_external_refresh() takes the refresh and viewer day
        // from now(), the transaction start. Native has one day for the whole command.
        const BEFORE='2026-09-28T06:59:59.900Z',AFTER='2026-09-28T07:00:00.100Z',OLD='2026-09-27',NEW='2026-09-28';
        const single=pg,split=await oracle({twoClocks:true});pg=split;
        try{
          const clocks=async(txn,wall)=>{await setTime(wall);await pg.query('UPDATE test_clock SET txn=$1',[txn===wall?null:txn]);};
          const arrange=async c=>{
            await setup();await external(1,c.fixture??{});await seed(c);
            if(c.legacy)await both("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL");
          };
          // Strict accounting (the fixture default): within two minutes of the reset a successful
          // shared admission charges both Pacific days. Legacy accounting: the permit charges no
          // day and the claim prepays the legacy observation ledger instead.
          const accounted=legacy=>legacy?{admission:[],ledger:prepaid(NEW)}:{admission:admitted(OLD,NEW),ledger:[]};
          const permit=(claim,legacy)=>assert.deepEqual({legacy:claim.permit.legacy,mode:claim.permit.mode,day:claim.permit.day,chargedDays:claim.permit.chargedDays},
            legacy?{legacy:true,mode:'legacy',day:NEW,chargedDays:[]}:{legacy:false,mode:'fallback',day:NEW,chargedDays:[OLD,NEW]});

          // Control: one clock, as when the transaction starts and runs on the same Pacific day.
          // The backends agree on both sides of midnight.
          await arrange({refresh:[OLD,REFRESH]});await clocks(BEFORE,BEFORE);assert.equal((await same('host')).result,null);
          for(const side of ['pg','d1'])assert.deepEqual((await written(side)).refresh,units(OLD,REFRESH),side);
          await arrange({refresh:[OLD,REFRESH]});await clocks(AFTER,AFTER);assert.deepEqual((await same('host')).result.work.map(w=>w.id),guest);
          for(const side of ['pg','d1'])assert.deepEqual((await written(side)).refresh,units(NEW,1),side);

          // Straddle: the transaction began at 06:59:59.900Z and the claim runs at 07:00:00.100Z.
          // Native always claims and writes the new day. PostgreSQL either adds the unit to the
          // previous day's count or denies, depending on the rows it finds; a denial keeps the
          // cooldown and charges nothing.
          for(const c of [
            {name:'host, previous day full',action:'host',refresh:[OLD,REFRESH],
              pg:{claims:false,refresh:units(OLD,REFRESH),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,0)}},
            {name:'host, previous day has one unit left',action:'host',refresh:[OLD,REFRESH-1],
              pg:{claims:true,refresh:units(OLD,REFRESH),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,0)}},
            {name:'host, refresh row already moved to the new day',action:'host',refresh:[NEW,1],
              pg:{claims:false,refresh:units(NEW,1),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,2),viewer:viewerUnits(NEW,0)}},
            {name:'watched video, previous day full',action:'video',refresh:[OLD,REFRESH],
              pg:{claims:false,refresh:units(OLD,REFRESH),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,0)}},
            {name:'viewer-priority video, viewer row from the previous day',action:'video',fixture:unlinked,refresh:[OLD,10],viewer:[OLD,10],
              pg:{claims:true,refresh:units(OLD,11),viewer:viewerUnits(OLD,11)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,1)}},
            {name:'viewer-priority video, no viewer row yet',action:'video',fixture:unlinked,refresh:[OLD,10],
              pg:{claims:false,refresh:units(OLD,10),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,1)}},
            {name:'legacy accounting, host, previous day has one unit left',action:'host',legacy:true,refresh:[OLD,REFRESH-1],
              pg:{claims:true,refresh:units(OLD,REFRESH),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,0)}},
            {name:'legacy accounting, host, previous day full',action:'host',legacy:true,refresh:[OLD,REFRESH],
              pg:{claims:false,refresh:units(OLD,REFRESH),viewer:viewerUnits(NEW,0)},d1:{refresh:units(NEW,1),viewer:viewerUnits(NEW,0)}},
          ]){
            await arrange(c);await clocks(BEFORE,AFTER);
            const p=await source(c.action,target(c.action)),r=await call(c.action,target(c.action));
            assert.equal(r.error,undefined,c.name);assert.deepEqual(r.result?.work.map(w=>w.id),guest,c.name+': native returns the work');permit(r.result,c.legacy);
            assert.deepEqual(await written('d1'),{watch:units(NEW,1),...accounted(c.legacy),cooldowns:[stamp(AFTER)],...c.d1},c.name+': native books the new day');
            if(c.pg.claims){assert.deepEqual(norm(p),norm(r.result),c.name+': PostgreSQL returns the same work and permit');permit(p,c.legacy);}
            else assert.equal(p,null,c.name+': PostgreSQL denies');
            assert.deepEqual(await written('pg'),{watch:units(NEW,c.pg.claims?1:0),...(c.pg.claims?accounted(c.legacy):{admission:[],ledger:[]}),cooldowns:[stamp(AFTER)],refresh:c.pg.refresh,viewer:c.pg.viewer},c.name+': PostgreSQL');
            await idle();
          }

          // Native has no second clock to drift: a calendar computed before midnight for a command
          // that runs after it is refused whole, never split across two days.
          await arrange({refresh:[OLD,REFRESH-1]});await setTime(AFTER);at=BEFORE;
          const r=await call('host');assert.match(r.error??'',/expired YouTube feature calendar/);
          assert.deepEqual(await written('d1'),{...nothing,refresh:units(OLD,REFRESH-1)});await idle();
        }finally{pg=single;await split.close();await setTime(NOW);}
      });

      await t.test('P4 clock resolution: native decides on one millisecond stamp, PostgreSQL on its microsecond clock, so a boundary inside that millisecond can fall either way and later requests need not converge',async()=>{
        // The same instant, 14:30:00.000500Z: native's command stamp is the clock truncated to the
        // millisecond (14:30:00.000000Z); PostgreSQL compares against the microsecond clock itself.
        const MICRO='2026-09-28T14:30:00.000500Z',zero={watch:units(DAY,0),viewer:viewerUnits(DAY,0)};
        // One millisecond later on both clocks: PostgreSQL at 14:30:00.001500Z, native's stamp 14:30:00.001000Z.
        const NEXT_MS='2026-09-28T14:30:00.001Z',NEXT_MICRO='2026-09-28T14:30:00.001500Z';
        const claimed=viewer=>({watch:units(DAY,1),viewer:viewerUnits(DAY,viewer),refresh:units(DAY,1),admission:admitted(DAY),ledger:[]});
        for(const c of [
          // An expiry 250 µs after native's stamp and 250 µs before PostgreSQL's clock: only native claims.
          {name:'host, guest expiring inside the millisecond',action:'host',fixture:{expires:'2026-09-28T14:30:00.000250Z'},claims:'d1',viewer:0,kept:[]},
          {name:'watched video expiring inside the millisecond',action:'video',fixture:{...unlinked,expires:'2026-09-28T14:30:00.000250Z'},claims:'d1',viewer:1,kept:[]},
          // A cooldown that ends 250 µs after native's stamp and 250 µs before PostgreSQL's clock: only PostgreSQL claims.
          {name:'host, two-minute cooldown ending inside the millisecond',action:'host',fixture:{checked:'2026-09-28T14:28:00.000250Z'},claims:'pg',viewer:0,kept:['2026-09-28T14:28:00.000250Z']},
          {name:'watched video, twenty-minute lease ending inside the millisecond',action:'video',fixture:{...unlinked,checked:'2026-09-28T14:10:00.000250Z'},claims:'pg',viewer:1,kept:['2026-09-28T14:10:00.000250Z']},
        ]){
          await setup();await external(1,c.fixture);await pg.query('UPDATE test_clock SET t=$1',[MICRO]);
          const p=await source(c.action,target(c.action)),r=await call(c.action,target(c.action));assert.equal(r.error,undefined,c.name);
          const [winner,loser]=c.claims==='d1'?[r.result,p]:[p,r.result];
          assert.deepEqual(winner?.work.map(w=>w.id),guest,c.name+': '+c.claims+' claims');assert.equal(loser,null,c.name+': the other backend returns no claim');
          for(const side of ['pg','d1'])assert.deepEqual(await written(side),side===c.claims
            ?{...claimed(c.viewer),cooldowns:[side==='pg'?MICRO:stamp(NOW)]}
            :{...nothing,...zero,cooldowns:c.kept},c.name+': '+side);
          await idle();
          if(c.claims!=='pg')continue;
          // Follow-on for the cooldown cases, without resetting either database: the first decision
          // left different cooldowns behind, so the next request is decided the other way round.
          // The backends do not converge a millisecond later; each has still made exactly one claim
          // and spent one claim's units.
          await setTime(NEXT_MS);await pg.query('UPDATE test_clock SET t=$1',[NEXT_MICRO]);
          const p2=await source(c.action,target(c.action)),r2=await call(c.action,target(c.action));
          assert.equal(p2,null,c.name+', next request: PostgreSQL declines, its new cooldown is active');
          assert.equal(r2.error,undefined,c.name);assert.deepEqual(r2.result?.work.map(w=>w.id),guest,c.name+', next request: native claims, its original cooldown has elapsed');
          assert.deepEqual(await written('pg'),{...claimed(c.viewer),cooldowns:[MICRO]},c.name+', next request: PostgreSQL is unchanged, one claim spent');
          assert.deepEqual(await written('d1'),{...claimed(c.viewer),cooldowns:[stamp(NEXT_MS)]},c.name+', next request: native has spent one claim');
          await idle();
        }
      });
    });
  }finally{await pg?.close();await mf.dispose();}
});
