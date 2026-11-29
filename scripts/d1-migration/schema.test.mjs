import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSchema } from './schema.mjs';
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
const uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stamp='2026-09-27T12:00:00.000000Z';

test('every source constraint/default/index is accounted for and the runtime is ready',()=>{
  assert.equal(plan.tables.length,82);assert.equal(plan.coverage.constraints.length,320);
  assert.equal(plan.coverage.defaults.length,228);assert.equal(plan.coverage.indexes.length,203);
  assert.equal(plan.runtimeReady,true);assert.equal(buildSchema(catalog).runtimeReady,true);
  // Resolved items stay accounted for through the pinned readiness ledger.
  const accounted=[...plan.pending,...plan.resolved.map(r=>r.item)];
  assert.ok(accounted.some(x=>x.kind==='function'));
  assert.deepEqual(plan.pending,[]);
  assert.equal(plan.resolved.find(x=>x.item.kind==='auth-boundary')?.resolution,'accepted');
  // An unknown behaviour still blocks the runtime outright.
  const unknown=structuredClone(catalog);unknown.functions.push({...structuredClone(catalog.functions.find(f=>f.name==='mlingo_get')),name:'unknown_runtime_behaviour',definitionMd5:'3'.repeat(32)});
  assert.throws(()=>buildSchema(unknown),/Incomplete D1 runtime: 1 unresolved behavior items/);
  assert.ok(accounted.some(x=>x.kind==='search-index'));
  assert.ok(plan.statements.some(x=>x.id==='public.clip_channel.clip_channel_handle_unique'));
  const drift=structuredClone(catalog);drift.tables.find(t=>t.name==='stream').constraints.find(c=>c.kind==='c').definition='CHECK (true)';
  assert.throws(()=>buildSchema(drift,{allowIncompleteForLocalTests:true}),/definition|drift/i);
  const viewDrift=structuredClone(catalog);viewDrift.tables.find(t=>t.kind==='v').viewDefinition='SELECT 1';
  assert.throws(()=>buildSchema(viewDrift,{allowIncompleteForLocalTests:true}),/view|drift/i);
  assert.ok(plan.statements.every(s=>Buffer.byteLength(s.sql)<100000));
});

test('native discovery pins source SQL definitions and retains hosted text-profile attestation',()=>{assert.equal(plan.resolved.find(x=>x.item.kind==='discovery-text-profile')?.resolution,'attested');for(const name of ['reverse_collaborator_mentions','reverse_collaborator_excerpt']){const drift=structuredClone(catalog);drift.functions.find(f=>f.schema==='public'&&f.name===name).definitionMd5='changed';assert.throws(()=>buildSchema(drift,{allowIncompleteForLocalTests:true}),/drift/i);}});

test('application schema in real workerd D1: defaults, joins, integrity and constrained writes',async t=>{
  const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(require.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'full-schema',modules:true,
    script:'export default {fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'schema-local'}}]}),telemetry:{enabled:false}});
  try {
    const db=await mf.getD1Database('DB');
    for(const statement of plan.statements) {try {await db.prepare(statement.sql).run();}catch(error){throw new Error(statement.id+': '+error.message);}}
    const run=(sql,...params)=>db.prepare(sql).bind(...params).run();
    const first=(sql,...params)=>db.prepare(sql).bind(...params).first();
    await t.test('source defaults generate stable-shaped UUIDs, timestamps, enums and arrays',async()=>{
      const c=await first("INSERT INTO public__channel(slug,display_name,primary_platform) VALUES('akari','夢野あかり','youtube') RETURNING *");
      assert.match(c.id,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.equal(c.is_active,1);assert.equal(c.review_status,'pending');
      assert.match(c.created_at,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      await run('UPDATE public__channel SET id=? WHERE id=?',uuid(1),c.id);
      const group=await first('INSERT INTO cursor_review__groups(group_key,anchor_at,stream_ids) VALUES(?,?,?) RETURNING *','group',stamp,JSON.stringify([uuid(1)]));
      assert.equal(group.covered_ids,'[]');assert.equal(group.live_ids,'[]');
    });
    await t.test('missing parents and enum/boolean/UUID violations fail',async()=>{
      await assert.rejects(run('INSERT INTO public__stream(channel_id,platform,platform_video_id,title,status) VALUES(?,?,?,?,?)',uuid(404),'youtube','abcdefghijk','stream','live'),/foreign key/i);
      await assert.rejects(run("UPDATE public__channel SET is_active=2"),/check/i);
      await assert.rejects(run("UPDATE public__channel SET primary_platform='unknown'"),/check/i);
      await assert.rejects(run("UPDATE public__channel SET id='not-a-uuid'"),/check/i);
      await assert.rejects(run("UPDATE public__channel SET created_at='2026-13-27T12:00:00.000000Z'"),/check/i);
    });
    await t.test('public stream join and uniqueness work, then channel delete cascades',async()=>{
      await run('INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) VALUES(?,?,?,?,?,?)',uuid(2),uuid(1),'youtube','abcdefghijk','日本語配信','live');
      await run('INSERT INTO public__channel_platform_link(channel_id,platform,platform_channel_id) VALUES(?,?,?)',uuid(1),'youtube','channel-id');
      await assert.rejects(run('INSERT INTO public__stream(channel_id,platform,platform_video_id,title,status) VALUES(?,?,?,?,?)',uuid(1),'youtube','abcdefghijk','duplicate','ended'),/unique/i);
      const item=await first('SELECT s.title,c.display_name FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE s.id=?',uuid(2));
      assert.deepEqual(item,{title:'日本語配信',display_name:'夢野あかり'});
      await run('INSERT INTO app_auth_identity(id) VALUES(?)',uuid(50));
      await run('INSERT INTO public__user_profile(id,supabase_user_id,username,display_name,oshi_channel_id) VALUES(?,?,?,?,?)',uuid(51),uuid(50),'user','Fixture',uuid(1));
      await run('INSERT INTO public__user_favorite(user_id,channel_id) VALUES(?,?)',uuid(51),uuid(1));
      await run('DELETE FROM public__channel WHERE id=?',uuid(1));
      assert.equal((await first('SELECT count(*) n FROM public__stream')).n,0);
      assert.equal((await first('SELECT count(*) n FROM public__channel_platform_link')).n,0);
      assert.equal((await first('SELECT oshi_channel_id FROM public__user_profile')).oshi_channel_id,null);
      assert.equal((await first('SELECT count(*) n FROM public__user_favorite')).n,0);
      await run('DELETE FROM app_auth_identity WHERE id=?',uuid(50));
      assert.equal((await first('SELECT count(*) n FROM public__user_profile')).n,0);
    });
    await t.test('quota bounds and cross-column invariants remain database-enforced',async()=>{
      await run("INSERT INTO public__clip_rss_fallback_budget(id,usage_date,units_reserved,sweep_units_reserved) VALUES(1,'2026-09-27',300,100)");
      await assert.rejects(run('UPDATE public__clip_rss_fallback_budget SET units_reserved=301'),/check/i);
      await assert.rejects(run("UPDATE public__clip_rss_fallback_budget SET usage_date='2026-13-27'"),/check/i);
      await assert.rejects(run('UPDATE public__clip_rss_fallback_budget SET units_reserved=99'),/check/i);
      await assert.rejects(run("INSERT INTO public__youtube_status_control(id,mode) VALUES(1,'fast')"),/check/i);
      await run("INSERT INTO public__youtube_status_control(id,mode,strict_since) VALUES(1,'fast','2026-09-27')");
      await run("INSERT INTO public__youtube_admission_day(usage_date,ordinary,status,search) VALUES('2026-09-27',1,2,3)");
      const usage=await first('SELECT * FROM public__youtube_quota_report');assert.equal(usage.units_used,3);assert.equal(usage.calls_count,6);
    });
    await t.test('array membership/type/size checks run on INSERT and UPDATE',async()=>{
      const g=await first("SELECT id FROM cursor_review__groups WHERE group_key='group'");
      await run('UPDATE cursor_review__groups SET live_ids=? WHERE id=?',JSON.stringify([uuid(1)]),g.id);
      await assert.rejects(run('UPDATE cursor_review__groups SET live_ids=? WHERE id=?',JSON.stringify([uuid(2)]),g.id),/constraint|check/i);
      await assert.rejects(run('UPDATE cursor_review__groups SET live_ids=? WHERE id=?','[null]',g.id),/constraint|check/i);
      await assert.rejects(run('UPDATE cursor_review__groups SET live_ids=? WHERE id=?','[1]',g.id),/array|type|check/i);
      await assert.rejects(run('UPDATE cursor_review__groups SET stream_ids=? WHERE id=?','[]',g.id),/constraint|check/i);
      await run('INSERT INTO cursor_review__batches(group_id,stream_ids,live_ids) VALUES(?,?,?)',g.id,JSON.stringify([uuid(1)]),JSON.stringify([uuid(1)]));
      await assert.rejects(run('INSERT INTO cursor_review__batches(group_id,stream_ids,live_ids) VALUES(?,?,?)',g.id,JSON.stringify([uuid(1)]),'[]'),/constraint|check/i);
    });
    await t.test('subtitle hash/document validation rejects corrupt metadata and preserves multibyte text',async()=>{
      await run("INSERT INTO public__subtitle_track(platform,platform_video_id,source_lang,model,cues) VALUES('youtube','abcdefghijk','ja','local',?)",'[{"text":"日本語"}]');
      await assert.rejects(run("UPDATE public__subtitle_track SET cues=NULL"),/check/i);
      await assert.rejects(run("UPDATE public__subtitle_track SET payload_key='v1/bad.json',payload_sha256='bad',payload_bytes=10,cue_count=1"),/check/i);
      const hash='a'.repeat(64);
      await run('UPDATE public__subtitle_track SET cues=NULL,payload_key=?,payload_sha256=?,payload_bytes=100,cue_count=1',`v1/${hash}.json`,hash);
      await assert.rejects(run("UPDATE public__subtitle_track SET payload_sha256=?",'A'.repeat(64)),/check/i);
    });
    await t.test('actual FK inventory has all 68 relationships, including Auth identity bridge',async()=>{
      let count=0;for(const table of plan.tables) {
        const entries=(await db.prepare(`PRAGMA foreign_key_list("${table.target}")`).all()).results;
        count+=new Set(entries.map(row=>row.id)).size;
      }
      assert.equal(count,68);assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[]);
    });
  } finally {await mf.dispose();}
});

// All simple scalar checks are compared against PostgreSQL, including false,
// NULL and numeric boundary outcomes. Complex guards have focused D1 tests.
test('ported scalar predicates agree with PostgreSQL across representative boundaries',async t=>{
  const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url));
  const {PGlite}=dbRequire('@electric-sql/pglite');const pg=new PGlite();
  const webRequire=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(webRequire.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'checks',modules:true,script:'export default {fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'predicate-local'}}]}),telemetry:{enabled:false}});
  try {
    const db=await mf.getD1Database('DB');let checked=0;
    for(const t of catalog.tables) for(const c of t.constraints) {
      if(c.kind!=='c') continue;
      const port=plan.coverage.constraints.find(x=>x.key===t.schema+'.'+t.name+'.'+c.name);
      if(port.mode!=='check'||port.complex) continue;
      const cols=t.columns.filter(x=>c.columns.includes(x.name));
      // Only the scalar source/target types used by the generic boundary set.
      if(cols.some(x=>!['text','boolean','integer','smallint','bigint','real'].includes(x.type))) continue;
      for(const variant of [null,0,1,-1,100,301,8388609]) {
        if(variant!==null&&variant>32767&&cols.some(c=>c.type==='smallint')) continue;
        const pgParams=cols.map(x=>variant===null?null:x.type==='text'?String(variant):x.type==='boolean'?Boolean(variant):variant);
        const sqliteParams=pgParams.map(x=>typeof x==='boolean'?Number(x):x);
        const source=cols.map((x,i)=>`$${i+1}::${x.type} AS "${x.name}"`).join(',');
        const target=cols.map(x=>`? AS "${x.name}"`).join(',');
        const original=c.definition.slice(6);
        const expected=(await pg.query(`SELECT (${original}) IS NOT FALSE AS ok FROM (SELECT ${source}) fixture`,pgParams)).rows[0].ok;
        const actual=await db.prepare(`SELECT (${port.expression}) IS NOT FALSE AS ok FROM (SELECT ${target}) fixture`).bind(...sqliteParams).first('ok');
        assert.equal(Boolean(actual),expected,port.key+' boundary '+variant);checked++;
      }
    }
    assert.ok(checked>600,`only ${checked} scalar cases compared`);
    t.diagnostic(`${checked} PostgreSQL/D1 scalar predicate comparisons passed`);
  } finally {await pg.close();await mf.dispose();}
});

// Migration 0118's schedule checks compare date/timestamp values, which the
// generic scalar comparison above skips: each case is inserted on both sides.
// Asia/Tokyo is +9 hours exactly from 1952 on (its last daylight saving time
// ended in September 1951); D1 refuses an earlier opening outright, a refusal
// where the source may accept (docs/d1-migration-attestations.md, 0118).
test('0118 schedule window checks (45-minute length, JST day) agree with PostgreSQL; an opening before 1952 is refused natively',async t=>{
  const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url));
  const {PGlite}=dbRequire('@electric-sql/pglite');const pg=new PGlite();
  const webRequire=createRequire(new URL('../../apps/web/package.json',import.meta.url));
  const {Miniflare,convertV4MiniflareOptions}=createRequire(webRequire.resolve('wrangler/package.json'))('miniflare');
  const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'schedule-checks',modules:true,script:'export default {fetch(){return new Response("local")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'schedule-local'}}]}),telemetry:{enabled:false}});
  try {
    const db=await mf.getD1Database('DB'),table=catalog.tables.find(x=>x.name==='external_live_cup_schedule');
    await pg.exec(`CREATE TABLE external_live_cup_schedule(${[...table.columns.map(c=>`${c.name} ${c.type}${c.nullable?'':' NOT NULL'}`),...table.constraints.map(c=>c.definition)].join(',')})`);
    await db.prepare(plan.statements.find(s=>s.id==='public.external_live_cup_schedule').sql).run();
    const z=v=>v.length===20?v.replace('Z','.000000Z'):v;
    const cases=[
      ['2026-10-03','2026-10-03T11:20:00Z','2026-10-03T12:05:00Z'],['2026-10-04','2026-10-04T07:20:00Z','2026-10-04T08:05:00Z'],
      ['2026-10-03','2026-10-03T11:20:00Z','2026-10-03T12:05:00.000001Z'],['2026-10-03','2026-10-03T11:20:00.000001Z','2026-10-03T12:05:00.000001Z'],
      ['2026-10-03','2026-10-03T11:20:00Z','2026-10-03T11:20:00Z'],['2026-10-03','2026-10-03T11:20:00Z','2026-10-03T11:20:00.000001Z'],['2026-10-03','2026-10-03T11:20:00Z','2026-10-03T11:19:59.999999Z'],
      ['2026-10-03','2026-10-03T11:20:00Z','2026-10-04T11:20:00Z'],['2026-10-03','2026-10-03T11:20:00Z','2026-10-04T12:05:00Z'],
      ['2026-10-02','2026-10-03T11:20:00Z','2026-10-03T12:05:00Z'],['2026-10-04','2026-10-03T11:20:00Z','2026-10-03T12:05:00Z'],
      ['2026-10-03','2026-10-03T14:59:59.999999Z','2026-10-03T15:30:00Z'],['2026-10-04','2026-10-03T14:59:59.999999Z','2026-10-03T15:30:00Z'],
      ['2026-10-04','2026-10-03T15:00:00Z','2026-10-03T15:45:00Z'],['2026-10-03','2026-10-03T15:00:00Z','2026-10-03T15:45:00Z'],
      ['2026-10-03','2026-10-02T15:00:00Z','2026-10-02T15:45:00Z'],['2026-10-02','2026-10-02T14:59:59.999999Z','2026-10-02T15:44:59.999999Z'],
      ['2024-02-29','2024-02-29T03:00:00Z','2024-02-29T03:45:00Z'],['2024-03-01','2024-02-29T15:00:00Z','2024-02-29T15:45:00Z'],
      ['1952-01-01','1951-12-31T15:00:00Z','1951-12-31T15:45:00Z'],['1952-01-01','1952-01-01T00:00:00Z','1952-01-01T00:45:00Z'],
      ['9999-12-31','9999-12-31T11:00:00Z','9999-12-31T11:45:00Z'],['9999-12-31','9999-12-31T14:00:00Z','9999-12-31T14:45:00Z'],
      ['9999-12-31','9999-12-31T15:30:00Z','9999-12-31T16:15:00Z'],
    ];
    let checked=0;
    for(const [day,opens,closes] of cases) {
      await pg.exec('BEGIN');let source=true;
      try {await pg.query('INSERT INTO external_live_cup_schedule(day,opens_at,closes_at) VALUES($1,$2,$3)',[day,opens,closes]);} catch(error) {source=false;assert.match(String(error),/check constraint/);}
      await pg.exec('ROLLBACK');
      let native=true;
      try {await db.prepare('INSERT INTO public__external_live_cup_schedule(day,opens_at,closes_at) VALUES(?,?,?)').bind(day,z(opens),z(closes)).run();} catch(error) {native=false;assert.match(String(error),/CHECK constraint failed/);}
      await db.prepare('DELETE FROM public__external_live_cup_schedule').run();
      // Before 1952 D1 refuses whatever the source decides; from 1952 on they agree.
      if(opens<'1952-01-01') assert.equal(native,false,JSON.stringify([day,opens,closes]));
      else assert.equal(native,source,JSON.stringify([day,opens,closes]));
      checked++;
    }
    // Japan's 1951 summer time (+10 hours), asserted on both sides through the
    // source table's own CHECKs: for an opening at 1951-06-30T14:30Z the source
    // accepts day 1951-07-01 and refuses 1951-06-30 (+9 hours would give the
    // reverse); D1 refuses both.
    let summer=0;
    for(const [day,opens,closes,accepted] of [['1951-07-01','1951-06-30T14:30:00Z','1951-06-30T15:15:00Z',true],['1951-06-30','1951-06-30T14:30:00Z','1951-06-30T15:15:00Z',false]]) {
      await pg.exec('BEGIN');let source=true;
      try {await pg.query('INSERT INTO external_live_cup_schedule(day,opens_at,closes_at) VALUES($1,$2,$3)',[day,opens,closes]);} catch(error) {source=false;assert.match(String(error),/check constraint/);}
      await pg.exec('ROLLBACK');
      t.diagnostic(JSON.stringify({case:'1951 summer time',day,opens,source}));
      assert.equal(source,accepted,'source CHECK '+JSON.stringify([day,opens,closes]));
      await assert.rejects(db.prepare('INSERT INTO public__external_live_cup_schedule(day,opens_at,closes_at) VALUES(?,?,?)').bind(day,z(opens),z(closes)).run(),/CHECK constraint failed/);
      summer++;
    }
    t.diagnostic(`${checked} schedule rows compared; ${summer} 1951 summer-time rows asserted on both sides`);
  } finally {await pg.close();await mf.dispose();}
});
