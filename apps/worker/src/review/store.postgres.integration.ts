import { readFileSync } from 'node:fs';
import http from 'node:http';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { runReview, createReviewStore } from './store';
import { readDiscovery, readIdentities } from './discovery-store';
import { createDiscoveryService } from './discovery';
import { createCorrectionHandler } from './http';
import { createCorrectionAdmission, CorrectionBudgetError } from './budget';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw || !['localhost','127.0.0.1'].includes(new URL(raw).hostname)
  || new URL(raw).pathname !== '/tsukimi_pr_test') throw new Error('Disposable local test DB required');
const admin = postgres(raw,{max:1,prepare:false,onnotice:() => {}});
const writer = postgres(raw,{max:1,prepare:false,onnotice:() => {}});
const id = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stream=id(10), other=id(11), host=id(1), guest=id(2), external=id(3), event=id(20);
const load = (path:string) => readFileSync(new URL(path,import.meta.url),'utf8');
async function discoveryFixture() {
  await admin`UPDATE channel SET aliases=ARRAY['猫汰つな','tsuna','つな'] WHERE id=${host}`;
  await admin`UPDATE stream SET platform_video_id=CASE WHEN id=${stream} THEN 'tLLo84EbSHE' ELSE 'P0u3aYTKwbs' END,
    title=CASE WHEN id=${stream} THEN 'VALORANT w/owo' ELSE 'VALORANT w/ちゅな うるかさん' END,
    scheduled_start_at=now(),status='scheduled'`;
  await admin`UPDATE external_streamer SET display_name='Uruca',aliases=ARRAY['うるか','uruca'],
    platform='youtube',platform_channel_id='UChrTMfNcD1eN2ENGWBD7lUQ' WHERE id=${external}`;
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,review_status)
    VALUES(${stream},'めと',${guest},'approved')`;
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status)
    VALUES(${other},'うるか',${external},'approved')`;
  await admin`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,status,scheduled_start_at,last_polled_at)
    VALUES(${external},'youtube','IpCsZW4mZLo','VALORANT w/ねこたつ','scheduled',now(),now())`;
}
let created=false;
beforeAll(async() => {
  const [existing] = await admin`SELECT to_regclass('public.stream') AS present`;
  if (existing?.present) throw new Error('Refusing to overwrite existing public.stream');
  await admin.unsafe(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    END $$;
    CREATE TABLE channel (id uuid PRIMARY KEY,is_active boolean DEFAULT true,review_status text DEFAULT 'approved',aliases text[] DEFAULT '{}');
    CREATE TABLE stream (id uuid PRIMARY KEY,channel_id uuid REFERENCES channel(id),title text DEFAULT '',description text,
      thumbnail_url text,status text DEFAULT 'live',is_hidden boolean DEFAULT false,scheduled_start_at timestamptz,
      actual_start_at timestamptz,actual_end_at timestamptz,updated_at timestamptz DEFAULT now(),platform_video_id text,platform text DEFAULT 'youtube');
    CREATE TABLE stream_classification (stream_id uuid PRIMARY KEY REFERENCES stream(id),stream_type text,game_canonical text,
      resolved_topic_slug text,raw_json jsonb DEFAULT '{}',model text DEFAULT 'original');
    CREATE TABLE external_streamer (id uuid PRIMARY KEY,review_status text DEFAULT 'approved',display_name text,raw_name text DEFAULT 'external',aliases text[] DEFAULT '{}',
      platform text,platform_channel_id text,platform_handle text,secondary_platform text,
      secondary_channel_id text,secondary_handle text);
    CREATE TABLE external_stream (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      external_streamer_id uuid REFERENCES external_streamer(id),platform text,platform_video_id text,
      title text,thumbnail_url text,description text,status text,scheduled_start_at timestamptz,actual_start_at timestamptz,actual_end_at timestamptz,
      detected_via_stream_id uuid REFERENCES stream(id),expires_at timestamptz,last_polled_at timestamptz,
      updated_at timestamptz DEFAULT now(),UNIQUE(platform,platform_video_id));
    CREATE TABLE stream_collaborator (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stream_id uuid REFERENCES stream(id),raw_name text,
      matched_channel_id uuid REFERENCES channel(id),external_streamer_id uuid REFERENCES external_streamer(id),
      review_status text,source text,confidence real,UNIQUE(stream_id,raw_name));
    CREATE TABLE private_sentinel (secret text);
  `);
  created=true;
  await admin.unsafe(load('../../../../packages/db/migrations/0020_stream_events.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0063_review_event_safety.sql'));
  await admin.unsafe(load('../../../../scripts/db/roles/grok_bot_corrections_role.sql').replace(/^\\set.*$/gm,''));
  // The HTTP fixture opens a real role login; CI uses SCRAM, not local trust.
  await admin.unsafe("ALTER ROLE grok_bot_corrections PASSWORD 'grok-local-test-only'");
  await admin.unsafe(load('../../../../packages/db/migrations/0073_grok_correction_budget.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0077_grok_twitch_live.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0003_youtube_quota_usage.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0095_reverse_collaborator_evidence.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0105_stream_title_observation.sql'));
  // Exercise the exact role grants even though the fixture uses an admin login.
  await writer`SET ROLE grok_bot_corrections`;
});
beforeEach(async() => {
  await admin.unsafe('TRUNCATE stream,channel,external_streamer,stream_event CASCADE');
  await admin`UPDATE grok_correction_budget SET hour_used=0,day_used=0,
    hour_start=date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',day_start=(now() AT TIME ZONE 'UTC')::date`;
  await admin`UPDATE reverse_collaborator_budget SET usage_date=(now() AT TIME ZONE 'America/Los_Angeles')::date,lookups=0,searches=0,ordinary=0`;
  await admin`DELETE FROM youtube_quota_usage`;
  await admin`INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used) VALUES((now() AT TIME ZONE 'America/Los_Angeles')::date,'abcdef',100)`;
  await admin`INSERT INTO channel(id) VALUES (${host}),(${guest})`;
  await admin`INSERT INTO stream(id,channel_id) VALUES (${stream},${host}),(${other},${guest})`;
  await admin`INSERT INTO external_streamer(id) VALUES (${external})`;
  await admin`INSERT INTO stream_classification(stream_id,stream_type,game_canonical,resolved_topic_slug,raw_json) VALUES
    (${stream},'gaming','Old','old',${admin.json({keep:7,manual_override:{by:'operator',reason:'old evidence'}})}),
    (${other},'gaming','Correct','correct','{}')`;
});
afterAll(async() => {
  await writer.end();
  if (created) {
    await admin.unsafe('DROP FUNCTION public.reverse_collaborator_excerpt(text,text[]),public.reverse_collaborator_mentions(text,text[],boolean,boolean),public.reserve_reverse_collaborator(text,text,integer); DROP TABLE reverse_collaborator_budget,youtube_quota_usage');
    await admin.unsafe('DROP TABLE external_stream,stream_event_stream,stream_event,stream_collaborator,stream_classification,stream,channel,external_streamer,private_sentinel CASCADE');
    await admin.unsafe('DROP FUNCTION public.review_create_stream_event(jsonb,jsonb),public.review_event_requires_member()');
    await admin.unsafe('DROP FUNCTION public.admit_grok_correction(text,integer); DROP TABLE grok_correction_budget');
    await admin.unsafe('DROP OWNED BY grok_bot_corrections; DROP ROLE grok_bot_corrections');
  }
  await admin.end();
});

async function partyFixture() {
  await discoveryFixture();
  await admin`UPDATE channel SET aliases=ARRAY['うるは'] WHERE id=${host}`;
  await admin`UPDATE stream SET status='live',actual_start_at=now()-interval '5 minutes',updated_at=now(),
    title=CASE WHEN id=${stream} THEN '【APEX】ぺ' ELSE '【APEX】フルパ/うるは先輩、釈迦さん' END`;
  await admin`UPDATE external_streamer SET display_name='SHAKA',aliases=ARRAY['釈迦'] WHERE id=${external}`;
  await admin`UPDATE stream_collaborator SET raw_name='釈迦' WHERE external_streamer_id=${external}`;
  await admin.begin(async tx=>{
    await tx`INSERT INTO stream_event(id,slug,title,detection_method) VALUES(${event},'apex-party','Apex party','collab_overlap')`;
    await tx`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${stream},${event},'test'),(${other},${event},'test')`;
  });
  await admin`UPDATE stream SET title_observed_at=now(),title_observed_hash=md5(title)`;
}
it('supplies complete same-session party context while preserving host rejection and rival-POV guards',async()=>{
  await partyFixture();
  const value=await readDiscovery(writer,stream,[]);
  expect(value?.suspects[0]?.peer?.[0]).toMatchObject({streamId:other,platform:'youtube',rawName:'釈迦',
    sameSession:true,titleTruncated:false,status:'live'});
  const service=createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true});
  expect((await service({stream_id:stream})).leads[0].party_evidence).toHaveLength(1);
  // Another POV of the target host in the event makes channel-only inference ambiguous.
  await admin`INSERT INTO stream(id,channel_id,status,actual_start_at) VALUES(${id(12)},${host},'live',now())`;
  await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${id(12)},${event},'test')`;
  expect((await readDiscovery(writer,stream,[]))?.suspects[0]?.peer?.[0]?.sameSession).toBe(false);
  await admin`DELETE FROM stream_event_stream WHERE stream_id=${id(12)}`;
  await admin`UPDATE stream SET title=title||repeat('x',260) WHERE id=${other}`;
  expect((await readDiscovery(writer,stream,[]))?.suspects[0]?.peer?.[0]?.titleTruncated).toBe(true);
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status)
    VALUES(${stream},'excluded',${external},'rejected')`;
  expect((await readDiscovery(writer,stream,[]))?.suspects).toEqual([]);
});

it('does not treat status-only row freshness or a changed title hash as a metadata observation',async()=>{
  await partyFixture();
  const assess=async()=>{const value=await readDiscovery(writer,stream,[]);
    return createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true})({stream_id:stream});};
  await admin`UPDATE stream SET title_observed_at=now()-interval '20 minutes' WHERE id=${other}`;
  await admin`UPDATE stream SET updated_at=now(),status='live',actual_start_at=now()-interval '5 minutes' WHERE id=${other}`;
  expect((await assess()).leads[0].party_evidence).toEqual([]);
  await admin`UPDATE stream SET title_observed_at=now(),title_observed_hash=md5(title) WHERE id=${other}`;
  expect((await assess()).leads[0].party_evidence).toHaveLength(1);
  await admin`UPDATE stream SET title=title||'【new】' WHERE id=${other}`;
  expect((await assess()).leads[0].party_evidence).toEqual([]);
});

it.each(['ＳＨＡＫＡ','SHAKAさん','ＳＨＡＫＡ　さん'])('suppresses normalized collisions before the two-identity output limit: %s',async rawName=>{
  await partyFixture();
  await admin`UPDATE stream SET title='Apex w/ うるは, SHAKA' WHERE id=${other}`;
  await admin`UPDATE stream SET title_observed_at=now(),title_observed_hash=md5(title)`;
  await admin`UPDATE stream_collaborator SET raw_name='SHAKA' WHERE external_streamer_id=${external}`;
  await admin`INSERT INTO external_streamer(id,display_name) VALUES(${id(4)},'Extra'),(${id(99)},'Collision')`;
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status)
    VALUES(${other},'Apex',${id(4)},'approved'),(${other},${rawName},${id(99)},'approved')`;
  const value=await readDiscovery(writer,stream,[]);
  expect(value?.suspects.some(s=>s.id===id(99))).toBe(false);
  const result=await createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true})({stream_id:stream});
  expect(result.leads.find((s:any)=>s.id===external).party_evidence).toEqual([]);
});

it.each([
  ['れん','れんさん',id(99)],
  ['REN','ＲＥＮ　さん',id(99)],
  ['REN','ＲＥＮ　さん',external],
].flatMap(data=>['discovery','recheck'].map(mode=>[...data,mode])))('suppresses roster/external collisions: %s / %s / %s / %s',async(rawName,rosterName,rosterId,mode)=>{
  await partyFixture();
  await admin`UPDATE stream SET title=${'Apex w/ うるは, '+rawName} WHERE id=${other}`;
  await admin`UPDATE stream SET title_observed_at=now(),title_observed_hash=md5(title)`;
  await admin`UPDATE stream_collaborator SET raw_name=${rawName} WHERE external_streamer_id=${external}`;
  // Different identity namespaces can legitimately contain the same UUID.
  // An inactive approved roster identity must still participate in ambiguity.
  await admin`INSERT INTO channel(id,is_active) VALUES(${rosterId},false)`;
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,review_status)
    VALUES(${other},${rosterName},${rosterId},'approved')`;
  const query=load('../../../../docs/automations/grok-second-pass/evidence/party-recheck.sql')
    .replaceAll(":'stream_id'",`'${stream}'`).replaceAll(":'peer_id'",`'${other}'`)
    .replaceAll(":'suspects'",`'{${external}}'`);
  const readPair=async()=>{
    const rows=await writer.unsafe(query);
    return (rows as any).flatMap((r:any)=>Array.isArray(r)?r:[r]).find((r:any)=>r.value)?.value;
  };
  const read=mode==='discovery'?()=>readDiscovery(writer,stream,[external]):readPair;
  {
    const value=await read();
    expect(value.suspects).toHaveLength(1);
    expect(value.suspects[0].peer[0].identityUnambiguous).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(4096);
    const result=await createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true})({stream_id:stream});
    expect(result.leads[0].party_evidence).toEqual([]);
  }
  // A rejected mapping is not a second approved binding; a unique party still works.
  await admin`UPDATE stream_collaborator SET review_status='rejected' WHERE matched_channel_id=${rosterId}`;
  {
    const value=await read();
    expect(value.suspects[0].peer[0].identityUnambiguous).toBe(true);
    const result=await createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true})({stream_id:stream});
    expect(result.leads[0].party_evidence).toHaveLength(1);
  }
});

it.each(['roster','external','external-host-uuid'].flatMap(kind=>['discovery','recheck'].map(mode=>[kind,mode])))('rejects a conflicting host-token binding: %s / %s',async(kind,mode)=>{
  await partyFixture();
  // The alias actually used by the title is second; an unrelated first alias
  // must not supply permission for that token. The guest remains unambiguous.
  await admin`UPDATE channel SET aliases=ARRAY['unused','REN'] WHERE id=${host}`;
  await admin`UPDATE stream SET title='Apex w/ ＲＥＮさん, 釈迦' WHERE id=${other}`;
  await admin`UPDATE stream SET title_observed_at=now(),title_observed_hash=md5(title)`;
  const conflictId=kind==='external-host-uuid'?host:id(99);
  if(kind==='roster') {
    await admin`INSERT INTO channel(id,is_active) VALUES(${conflictId},false)`;
    await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,review_status)
      VALUES(${other},'ren さん',${conflictId},'approved')`;
  } else {
    await admin`INSERT INTO external_streamer(id) VALUES(${conflictId})`;
    await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status)
      VALUES(${other},'ren さん',${conflictId},'approved')`;
  }
  // A correct host mapping cannot cancel a second, contradictory identity.
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,review_status)
    VALUES(${other},'REN',${host},'approved')`;
  const read=async()=>{
    if(mode==='discovery')return readDiscovery(writer,stream,[external]);
    const query=load('../../../../docs/automations/grok-second-pass/evidence/party-recheck.sql')
      .replaceAll(":'stream_id'",`'${stream}'`).replaceAll(":'peer_id'",`'${other}'`)
      .replaceAll(":'suspects'",`'{${external}}'`);
    const rows=await writer.unsafe(query);
    return (rows as any).flatMap((r:any)=>Array.isArray(r)?r:[r]).find((r:any)=>r.value)?.value;
  };
  const assess=async()=>{
    const value=await read();
    expect(value.suspects.find((s:any)=>s.id===external).peer[0].identityUnambiguous).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(4096);
    return createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true})({stream_id:stream});
  };
  expect((await assess()).leads.find((s:any)=>s.id===external).party_evidence).toEqual([]);
  await admin`UPDATE stream_collaborator SET review_status='rejected' WHERE stream_id=${other} AND raw_name='ren さん'`;
  expect((await assess()).leads.find((s:any)=>s.id===external).party_evidence).toHaveLength(1);
  // No approved host binding is required when there is no contrary evidence.
  await admin`DELETE FROM stream_collaborator WHERE stream_id=${other} AND raw_name IN ('REN','ren さん')`;
  expect((await assess()).leads.find((s:any)=>s.id===external).party_evidence).toHaveLength(1);
});

it.each(['detach','rival'])('rechecks session-only changes with an unchanged host revision: %s',async change=>{
  await partyFixture();
  const initial=await readDiscovery(writer,stream,[external]);
  expect(initial?.suspects[0]?.peer?.[0]?.sameSession).toBe(true);
  expect(initial?.suspects[0]?.peer?.[0]?.identityUnambiguous).toBe(true);
  if(change==='detach') await admin`DELETE FROM stream_event_stream WHERE stream_id=${other}`;
  else {
    await admin`INSERT INTO stream(id,channel_id,status,actual_start_at) VALUES(${id(12)},${host},'live',now())`;
    await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES(${id(12)},${event},'test')`;
  }
  // This is the exact generated two-stream/4-KiB contextual recheck, not a new discovery lookup.
  const query=load('../../../../docs/automations/grok-second-pass/evidence/party-recheck.sql')
    .replaceAll(":'stream_id'",`'${stream}'`).replaceAll(":'peer_id'",`'${other}'`)
    .replaceAll(":'suspects'",`'{${external}}'`);
  const rows=await writer.unsafe(query);
  const current=(rows as any).flatMap((r:any)=>Array.isArray(r)?r:[r]).find((r:any)=>r.value)?.value;
  expect(current.host.revision).toBe(initial?.host.revision);
  expect(current.suspects[0].peer[0].sameSession).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(current))).toBeLessThanOrEqual(4096);
  const result=await createDiscoveryService({read:async()=>current,identities:async()=>[],reserve:async()=>true})({stream_id:stream});
  expect(result.leads[0].party_evidence).toEqual([]);
});

it('reads the real alias-gap peer evidence under the reviewer role with no editorial writes',async()=>{
  await discoveryFixture();
  const value=await readDiscovery(writer,stream,[]);
  expect(value?.candidates[0]).toMatchObject({identity:{id:external,name:'Uruca'},video:{id:'IpCsZW4mZLo'},peer:[{videoId:'P0u3aYTKwbs'}]});
  expect(value?.host.aliases).not.toContain('ねこたつ');
  expect((await admin`SELECT count(*)::int AS n FROM stream_collaborator`)[0]?.n).toBe(2);
  await admin`UPDATE stream SET is_hidden=true WHERE id=${stream}`;
  expect(await readDiscovery(writer,stream,[])).toBeNull();
});

it('excludes wrong-date peers and preserves explicit identity leads when the external video is uncached',async()=>{
  await discoveryFixture();await admin`DELETE FROM external_stream`;
  expect((await readDiscovery(writer,stream,[]))?.suspects[0]).toMatchObject({id:external,peer:[{videoId:'P0u3aYTKwbs'}]});
  await admin`UPDATE stream SET scheduled_start_at=now()-interval '2 days' WHERE id=${other}`;
  expect((await readDiscovery(writer,stream,[]))?.suspects).toEqual([]);
  expect((await readDiscovery(writer,stream,[external]))?.suspects[0]?.id).toBe(external);
});

it('returns description matches near the actual mention and excludes reviewed rejections',async()=>{
  await discoveryFixture();await admin`DELETE FROM stream_collaborator`;
  await admin`UPDATE external_stream SET title='Fishing party',description=${'intro '.repeat(100)+'\nコラボ\n猫汰つな\ncredits'}`;
  const evidence=await readDiscovery(writer,stream,[]);
  expect(evidence?.candidates[0]?.video.description).toContain('猫汰つな');
  expect(evidence?.host.revision).toMatch(/^[a-f0-9]{32}$/);
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status)
    VALUES(${stream},'reviewed no',${external},'rejected')`;
  const rejected=await readDiscovery(writer,stream,[external]);
  expect(rejected?.candidates).toEqual([]);expect(rejected?.suspects).toEqual([]);
});

it.each([
  {alias:'夜乃くろむ',title:'コラボ w/ 夜乃 くろむ',description:''},
  {alias:'tsuna',title:'w/ Ｔｓｕｎａ',description:''},
  {alias:'夜乃くろむ',title:'Party',description:'a'.repeat(1200)+' 夜乃　くろむ '+ 'b'.repeat(500)},
  {alias:'tsuna',title:'Party',description:'a'.repeat(1200)+' Ｔｓｕｎａ '+ 'b'.repeat(500)},
  {alias:'ガール',title:'Party',description:'a'.repeat(1200)+' ガール '+ 'b'.repeat(500)},
])('retrieves normalized title/description evidence through real SQL with no suspect or peer: %#',async(data)=>{
  await discoveryFixture();await admin`DELETE FROM stream_collaborator`;
  await admin`UPDATE channel SET aliases=ARRAY[${data.alias}] WHERE id=${host}`;
  await admin`UPDATE external_stream SET title=${data.title},description=${data.description}`;
  const discover=createDiscoveryService({read:(id,suspects)=>readDiscovery(writer,id,suspects),identities:async()=>[],reserve:async()=>true});
  const result=await discover({stream_id:stream});expect(result.candidates).toHaveLength(1);
  const c=result.candidates[0];expect(c.matched_alias).toBe(data.alias);expect(c.quote).toContain(c.matched_text);
  expect(data.title+data.description).toContain(c.matched_text);expect(c.temporal_assessment).toBe('scheduled_time_compatible');
});
it('uses normalized peer names and retains ASCII boundaries in SQL',async()=>{
  await discoveryFixture();await admin`DELETE FROM stream_collaborator WHERE stream_id=${stream}`;
  await admin`UPDATE channel SET aliases=ARRAY['夜乃くろむ'] WHERE id=${host}`;
  await admin`UPDATE external_streamer SET aliases=ARRAY['uruca'] WHERE id=${external}`;
  await admin`UPDATE stream SET title='w/夜乃 くろむ Ｕｒｕｃａ' WHERE id=${other}`;
  expect((await readDiscovery(writer,stream,[]))?.candidates[0]?.peer?.[0]?.title).toContain('Ｕｒｕｃａ');
  expect((await writer`SELECT reverse_collaborator_mentions('Coleman channel_tsuna123',ARRAY['ema','tsuna']) AS found`)[0]?.found).toBe(false);
  expect((await admin`SELECT has_function_privilege('anon','reverse_collaborator_mentions(text,text[],boolean,boolean)','EXECUTE') AS allowed`)[0]?.allowed).toBe(false);
});
it.each([
  {description:'w/ Tsuna',left:false,right:false},
  {description:'Tsuna and friends',left:false,right:false},
  {description:'Tsuna',left:false,right:false},
  {description:'w/ Ｔｓｕｎａ',left:false,right:false},
  {description:'a'.repeat(378)+' Tsuna '+ 'b'.repeat(500),left:true,right:true},
  {description:'a'.repeat(378)+' Ｔｓｕｎａ '+ 'b'.repeat(500),left:true,right:true},
  {description:'a'.repeat(1200)+' Tsuna',left:true,right:false},
  {description:'Tsuna '+ 'b'.repeat(5000),left:false,right:true},
])('preserves real source edges and skips clipped name boundaries through SQL and service: %#',async(data)=>{
  await discoveryFixture();await admin`DELETE FROM stream_collaborator`;
  await admin`UPDATE channel SET aliases=ARRAY['tsuna'] WHERE id=${host}`;
  await admin`UPDATE external_stream SET title='Party',description=${data.description}`;
  const value=await readDiscovery(writer,stream,[]);
  expect(value?.candidates[0]?.video.descriptionEdges).toEqual({leftClipped:data.left,rightClipped:data.right});
  const discover=createDiscoveryService({read:async()=>value,identities:async()=>[],reserve:async()=>true});
  const result=await discover({stream_id:stream});expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0]).toMatchObject({source_field:'description',matched_alias:'tsuna',quote_truncated:data.left||data.right});
  expect(result.candidates[0].quote).toContain(result.candidates[0].matched_text);
  expect(data.description).toContain(result.candidates[0].quote);
});
it.each([
  'a'.repeat(378)+' Tsuna123 '+ 'b'.repeat(500),
  'a'.repeat(4994)+' Tsuna123',
])('does not manufacture an ASCII boundary at a window or scan cutoff: %#',async(description)=>{
  await discoveryFixture();await admin`DELETE FROM stream_collaborator`;
  await admin`UPDATE channel SET aliases=ARRAY['tsuna'] WHERE id=${host}`;
  await admin`UPDATE external_stream SET title='Party',description=${description}`;
  const value=await readDiscovery(writer,stream,[]);expect(value?.candidates).toEqual([]);
  const [r]=await writer`SELECT reverse_collaborator_excerpt(${description},ARRAY['tsuna']) AS excerpt`;
  expect(r?.excerpt.description).toBe('');
});
it('bounds identity payloads in SQL and rejects ambiguous approved channel owners before limits',async()=>{
  await discoveryFixture();
  await admin`INSERT INTO external_streamer(id,platform,platform_channel_id) VALUES(${id(400)},'youtube','UChrTMfNcD1eN2ENGWBD7lUQ')`;
  expect(await readIdentities(writer,['UChrTMfNcD1eN2ENGWBD7lUQ'],stream)).toEqual([]);
  await admin`INSERT INTO external_streamer(id,platform,platform_channel_id,display_name)
    SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'youtube','UC'||lpad(n::text,22,'0'),repeat(chr(1),32) FROM generate_series(1000,1049) n`;
  const channels=Array.from({length:50},(_,i)=>'UC'+String(i+1000).padStart(22,'0'));
  const result=await readIdentities(writer,channels,stream);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(10000);expect(result).toEqual([]);
});

it('caps persisted daily lookup admissions and retains exhaustion on migration replay',async()=>{
  for(let i=0;i<20;i++) expect((await writer`SELECT reserve_reverse_collaborator('lookup','',60000) AS ok`)[0]?.ok).toBe(true);
  expect((await writer`SELECT reserve_reverse_collaborator('lookup','',60000) AS ok`)[0]?.ok).toBe(false);
  await admin.unsafe(load('../../../../packages/db/migrations/0095_reverse_collaborator_evidence.sql'));
  expect((await writer`SELECT reserve_reverse_collaborator('lookup','',60000) AS ok`)[0]?.ok).toBe(false);
  await admin`UPDATE reverse_collaborator_budget SET usage_date=usage_date-1`;
  expect((await writer`SELECT reserve_reverse_collaborator('lookup','',60000) AS ok`)[0]?.ok).toBe(true);
  expect((await admin`SELECT lookups,searches,ordinary FROM reverse_collaborator_budget`)[0]).toEqual({lookups:1,searches:0,ordinary:0});
});

it('precharges one final ordinary slot atomically and keeps search separate from ordinary units',async()=>{
  await admin`UPDATE reverse_collaborator_budget SET ordinary=59`;
  const second=postgres(raw!,{max:1,prepare:false});
  try {
    const results=await Promise.all([admin`SELECT reserve_reverse_collaborator('ordinary','abcdef',60000) AS ok`,
      second`SELECT reserve_reverse_collaborator('ordinary','abcdef',60000) AS ok`]);
    expect(results.map(x=>x[0]?.ok).sort()).toEqual([false,true]);
    expect((await admin`SELECT sum(units_used)::int AS n FROM youtube_quota_usage`)[0]?.n).toBe(101);
    expect((await admin`SELECT reserve_reverse_collaborator('search','abcdef',60000) AS ok`)[0]?.ok).toBe(true);
    expect((await admin`SELECT sum(units_used)::int AS n FROM youtube_quota_usage`)[0]?.n).toBe(101);
    await admin`UPDATE reverse_collaborator_budget SET searches=20`;
    expect((await admin`SELECT reserve_reverse_collaborator('search','abcdef',60000) AS ok`)[0]?.ok).toBe(false);
  } finally {await second.end();}
});

it('fails closed for unknown shared usage, cutoff, future clock and unprivileged ordinary reservation',async()=>{
  await expect(writer`SELECT reserve_reverse_collaborator('ordinary','abcdef',60000)`).rejects.toMatchObject({code:'42501'});
  await admin`UPDATE youtube_quota_usage SET units_used=44999`;
  expect((await admin`SELECT reserve_reverse_collaborator('ordinary','abcdef',60000) AS ok`)[0]?.ok).toBe(false);
  await admin`DELETE FROM youtube_quota_usage`;
  expect((await admin`SELECT reserve_reverse_collaborator('search','abcdef',60000) AS ok`)[0]?.ok).toBe(false);
  await admin`UPDATE reverse_collaborator_budget SET usage_date=usage_date+1`;
  expect((await writer`SELECT reserve_reverse_collaborator('lookup','',60000) AS ok`)[0]?.ok).toBe(false);
  expect((await admin`SELECT relrowsecurity FROM pg_class WHERE oid='reverse_collaborator_budget'::regclass`)[0]?.relrowsecurity).toBe(true);
  expect((await admin`SELECT has_table_privilege('anon','reverse_collaborator_budget','SELECT') AS allowed`)[0]?.allowed).toBe(false);
});

it('serves real cache evidence through authenticated MCP, reuses it and spends no correction or YouTube credits',async()=>{
  await discoveryFixture();
  const url=new URL(raw!);url.username='grok_bot_corrections';url.password='grok-local-test-only';
  const store=createReviewStore(url.toString());
  const token='e'.repeat(48);const handler=createCorrectionHandler({token,databaseUrl:url.toString(),store});
  const server=http.createServer(handler.handle);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const endpoint=`http://127.0.0.1:${(server.address() as any).port}`;
    const invoke=async()=>{
      const r=await fetch(endpoint,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'review_find_collaborators',arguments:{stream_id:stream}}})});
      const body=await r.json() as any;expect(body.result.isError).not.toBe(true);return JSON.parse(body.result.content[0].text);
    };
    const first=await invoke();expect(first.candidates[0].external_streamer_id).toBe(external);
    expect(first.candidates[0].source_field).toBe('peer_title');expect((await invoke()).reused).toBe(true);
    expect((await admin`SELECT lookups,searches,ordinary FROM reverse_collaborator_budget`)[0]).toEqual({lookups:1,searches:0,ordinary:0});
    expect((await admin`SELECT day_used FROM grok_correction_budget WHERE bucket='corrections'`)[0]?.day_used).toBe(0);
    expect((await admin`SELECT count(*)::int AS n FROM stream_collaborator`)[0]?.n).toBe(2);
  } finally {await handler.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
const snapshot = () => runReview(writer,'review_snapshot',{stream_id:stream,raw_name:'Guest'}) as Promise<any>;
it('verifies writer capability while denying stream/private/identity writes',async() => {
  expect((await runReview(writer,'review_capabilities',{}) as any).ready).toBe(true);
  await expect(writer`UPDATE stream SET title='bad'`).rejects.toMatchObject({code:'42501'});
  await expect(writer`SELECT * FROM private_sentinel`).rejects.toMatchObject({code:'42501'});
  await expect(writer`UPDATE external_streamer SET review_status='rejected'`).rejects.toMatchObject({code:'42501'});
});
it('inserts one effective chip, preserves provenance and rejects stale/duplicate decisions',async() => {
  const snap=await snapshot();
  const proposal={stream_id:stream,host_revision:snap.host_revision,raw_name:'Guest',expected:null,
    value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Verified sibling POV'};
  expect(await runReview(writer,'review_collaborator',proposal)).toEqual({status:'applied',changed:1});
  expect(await runReview(writer,'review_collaborator',proposal)).toEqual({status:'stale',changed:0});
  expect(await runReview(writer,'review_collaborator',{...proposal,raw_name:'Alias'})).toEqual({status:'already_linked',changed:0});
  const [row]=await admin`SELECT source,confidence FROM stream_collaborator`;
  expect(row).toEqual({source:'manual:grok-review',confidence:1});
  const current=await snapshot();
  expect(await runReview(writer,'review_collaborator',{...proposal,expected:current.collaborator,
    value:{...proposal.value,review_status:'rejected'}})).toEqual({status:'applied',changed:1});
  expect((await admin`SELECT source,confidence FROM stream_collaborator`)[0]).toEqual(row);
});
it('defers stale host evidence, ended hosts and self chips',async() => {
  const snap=await snapshot();
  const proposal={stream_id:stream,host_revision:snap.host_revision,raw_name:'Guest',expected:null,
    value:{matched_channel_id:host,external_streamer_id:null,review_status:'approved'},reason:'Evidence'};
  expect((await runReview(writer,'review_collaborator',proposal) as any).status).toBe('invalid_identity');
  await admin`UPDATE stream SET title='changed' WHERE id=${stream}`;
  expect((await runReview(writer,'review_collaborator',proposal) as any).status).toBe('stale');
  await admin`UPDATE stream SET status='ended' WHERE id=${stream}`;
  expect((await runReview(writer,'review_collaborator',proposal) as any).status).toBe('out_of_scope');
});
it('defers when another actor holds the writable row lock',async() => {
  const snap=await snapshot();
  await admin.begin(async tx => {
    await tx`SELECT stream_id FROM stream_classification WHERE stream_id=${stream} FOR UPDATE`;
    await expect(runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
      expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},
      reason:'Fresh evidence'})).rejects.toMatchObject({code:'55P03'});
  });
  expect((await admin`SELECT game_canonical FROM stream_classification WHERE stream_id=${stream}`)[0]!.game_canonical).toBe('Old');
});
it('does not duplicate an external chip whose row status is rejected but still renders',async() => {
  await admin`INSERT INTO stream_collaborator (stream_id,raw_name,external_streamer_id,review_status,source,confidence)
    VALUES (${stream},'Prior alias',${external},'rejected','llm',0.5)`;
  const snap=await snapshot();
  expect((await runReview(writer,'review_collaborator',{stream_id:stream,host_revision:snap.host_revision,raw_name:'Guest',expected:null,
    value:{matched_channel_id:null,external_streamer_id:external,review_status:'approved'},reason:'Verified external'}) as any).status).toBe('already_linked');
});
it('preserves classification audit and rejects an old revision',async() => {
  const snap=await snapshot();
  const proposal={stream_id:stream,host_revision:snap.host_revision,expected_revision:snap.classification.revision,
    value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},reason:'Fresh game evidence'};
  expect(await runReview(writer,'review_classification',proposal)).toEqual({status:'applied',changed:1});
  const [row]=await admin`SELECT raw_json,model FROM stream_classification WHERE stream_id=${stream}`;
  expect(row!.raw_json.keep).toBe(7); expect(row!.model).toBe('original');
  expect(row!.raw_json.manual_override_history).toHaveLength(2);
  expect(row!.raw_json.manual_override.previous.game_canonical).toBe('Old');
  expect((await runReview(writer,'review_classification',proposal) as any).status).toBe('stale');
});
it('bounds database projections before returning oversized stored labels',async() => {
  await admin`UPDATE stream_classification SET game_canonical=${'x'.repeat(100000)} WHERE stream_id=${stream}`;
  const snap=await snapshot();
  expect(snap.classification).toBeNull();
  expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(2048);
  await admin`INSERT INTO stream_event(id,slug,title,detection_method) VALUES (${event},'large-reason','Event','collab_overlap')`;
  await admin`INSERT INTO stream_event_stream(stream_id,event_id,added_reason) VALUES (${stream},${event},${'x'.repeat(100000)})`;
  const current=await snapshot();
  expect(current.membership.status).toBe('oversized_membership');
  expect((await runReview(writer,'review_collaborator',{stream_id:stream,host_revision:current.host_revision,raw_name:'Guest',expected:null,
    value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Verified sibling'}) as any).status).toBe('applied');
});
it('appends each consecutive classification correction once and preserves a no-op',async() => {
  await admin`UPDATE stream_classification SET raw_json=${admin.json({keep:{unknown:true}})} WHERE stream_id=${stream}`;
  for (const game of ['A','B','C']) {
    await admin`UPDATE stream_classification SET game_canonical=${game},resolved_topic_slug=${game} WHERE stream_id=${other}`;
    const snap=await snapshot();
    expect(await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
      expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:game,resolved_topic_slug:game},
      reason:`Evidence for ${game}`})).toEqual({status:'applied',changed:1});
  }
  const [row]=await admin`SELECT raw_json FROM stream_classification WHERE stream_id=${stream}`;
  expect(row!.raw_json.keep).toEqual({unknown:true});
  expect(row!.raw_json.manual_override_history.map((e:any)=>e.reason)).toEqual(['Evidence for A','Evidence for B','Evidence for C']);
  expect(row!.raw_json.manual_override_history.map((e:any)=>e.previous.game_canonical)).toEqual(['Old','A','B']);
  expect(row!.raw_json.manual_override).toEqual(row!.raw_json.manual_override_history[2]);
  const snap=await snapshot();
  expect(await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
    expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'C',resolved_topic_slug:'C'},
    reason:'Same value again'})).toEqual({status:'unchanged',changed:0});
  expect((await admin`SELECT raw_json FROM stream_classification WHERE stream_id=${stream}`)[0]).toEqual(row);
});
it.each([undefined,[],[{by:'old',reason:'distinct event',extra:9}]])('preserves a legacy current override with history %j',async(history) => {
  const legacy={by:'operator',reason:'same reason',extra:{retain:true}};
  const original={keep:7,manual_override:legacy,...(history===undefined?{}:{manual_override_history:history})};
  await admin`UPDATE stream_classification SET raw_json=${admin.json(original)} WHERE stream_id=${stream}`;
  const snap=await snapshot();
  expect(await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
    expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},
    reason:'same reason'})).toEqual({status:'applied',changed:1});
  const [row]=await admin`SELECT raw_json FROM stream_classification WHERE stream_id=${stream}`;
  expect(row!.raw_json.manual_override_history.slice(0,-1)).toEqual([...(history??[]),legacy]);
  expect(row!.raw_json.keep).toBe(7);
});
it('keeps existing duplicates and distinguishes events with the same reason',async() => {
  const prior={by:'grok-second-pass',at:'2026-09-14T00:00:00.000Z',reason:'Evidence',extra:'retain'};
  const current={...prior,extra:'different event'};
  await admin`UPDATE stream_classification SET raw_json=${admin.json({manual_override:current,
    manual_override_history:[prior,prior,current]})} WHERE stream_id=${stream}`;
  const snap=await snapshot();
  await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
    expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},reason:'Evidence'});
  const [row]=await admin`SELECT raw_json FROM stream_classification WHERE stream_id=${stream}`;
  expect(row!.raw_json.manual_override_history).toHaveLength(4);
  expect(row!.raw_json.manual_override_history.slice(0,3)).toEqual([prior,prior,current]);
});
it.each([null,[],{manual_override_history:null},{manual_override_history:{}},{manual_override_history:'bad'}])(
  'refuses malformed audit data without changing it: %j',async(rawJson) => {
  await admin`UPDATE stream_classification SET raw_json=${admin.json(rawJson)} WHERE stream_id=${stream}`;
  const snap=await snapshot();
  expect(await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
    expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},
    reason:'Evidence'})).toEqual({status:'audit_limit',changed:0});
  expect((await admin`SELECT raw_json,game_canonical FROM stream_classification WHERE stream_id=${stream}`)[0])
    .toEqual({raw_json:rawJson,game_canonical:'Old'});
});
it.each([16384,16385])('checks the exact final UTF-8 audit size at %i bytes',async(bytes) => {
  const legacy={by:'operator',reason:'old evidence'};
  const next={by:'grok-second-pass',at:'2026-09-14T00:00:00.000Z',reason:'日本語 evidence',
    previous:{stream_type:'gaming',game_canonical:'Old',resolved_topic_slug:'old'}};
  const expected={keep:'',extra:'備'.repeat(10),manual_override:next,manual_override_history:[legacy,next]};
  const [size]=await admin`SELECT octet_length(${admin.json(expected)}::jsonb::text) AS bytes`;
  const original={keep:'x'.repeat(bytes-size!.bytes),extra:expected.extra,manual_override:legacy};
  await admin`UPDATE stream_classification SET raw_json=${admin.json(original)} WHERE stream_id=${stream}`;
  const snap=await snapshot();
  expect(await runReview(writer,'review_classification',{stream_id:stream,host_revision:snap.host_revision,
    expected_revision:snap.classification.revision,value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},
    reason:next.reason})).toEqual(bytes===16384?{status:'applied',changed:1}:{status:'audit_limit',changed:0});
  const [row]=await admin`SELECT raw_json,octet_length(raw_json::text) AS bytes FROM stream_classification WHERE stream_id=${stream}`;
  if (bytes===16384) { expect(row!.bytes).toBe(16384); expect(row!.raw_json.manual_override_history).toHaveLength(2); }
  else expect(row!.raw_json).toEqual(original);
});
it('accepts at most one concurrent classification correction from the same revision',async() => {
  const peer=postgres(raw!,{max:1,prepare:false,onnotice:() => {}});
  try {
    await peer`SET ROLE grok_bot_corrections`;
    const snap=await snapshot();
    const input={stream_id:stream,host_revision:snap.host_revision,expected_revision:snap.classification.revision,
      value:{stream_type:'gaming',game_canonical:'Correct',resolved_topic_slug:'correct'},reason:'Concurrent evidence'};
    const outcomes=await Promise.allSettled([runReview(writer,'review_classification',input),runReview(peer,'review_classification',input)]);
    expect(outcomes.filter(o=>o.status==='fulfilled' && (o.value as any).status==='applied')).toHaveLength(1);
    for (const o of outcomes) {
      if (o.status==='rejected') expect(o.reason).toMatchObject({code:'55P03'});
      else expect(['applied','stale']).toContain((o.value as any).status);
    }
    const [row]=await admin`SELECT raw_json FROM stream_classification WHERE stream_id=${stream}`;
    expect(row!.raw_json.manual_override_history).toHaveLength(2);
  } finally { await peer.end(); }
});
it('keeps chip repairs available when atomic event creation is unavailable',async() => {
  await admin`REVOKE EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) FROM grok_bot_corrections`;
  try {
    const capabilities=await runReview(writer,'review_capabilities',{}) as any;
    expect(capabilities.ready).toBe(true); expect(capabilities.create_event).toBe(false);
    const snap=await snapshot();
    expect((await runReview(writer,'review_collaborator',{stream_id:stream,host_revision:snap.host_revision,raw_name:'Guest',expected:null,
      value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Verified sibling'}) as any).status).toBe('applied');
  } finally { await admin`GRANT EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) TO grok_bot_corrections`; }
});
it('creates an event atomically and uses full precision membership snapshots',async() => {
  const snap=await snapshot();
  const createdEvent=await runReview(writer,'review_create_event',{reason:'Verified team',
    event:{id:event,slug:'team-t1',title:'ぶいすぽGG',event_tag:'ぶいすぽGGT1',starts_at:null,ends_at:null},
    members:[{stream_id:stream,...snap.membership}]});
  expect((createdEvent as any).status).toBe('applied');
  const current=await snapshot();
  expect(current.membership.expected_added_at).toMatch(/\.\d{6}Z$/);
  const detach={stream_id:stream,host_revision:current.host_revision,expected:current.membership,event_id:null,reason:'Wrong event'};
  await admin`UPDATE stream_event_stream SET added_reason='new evidence' WHERE stream_id=${stream}`;
  expect((await runReview(writer,'review_event_membership',detach) as any).status).toBe('stale');
  expect((await runReview(writer,'review_event_membership',{...detach,expected:(await snapshot()).membership}) as any).status).toBe('applied');
});


it('admits 32 snapshot/write pairs immediately and preserves usage after a new client or migration',async() => {
  let admit = createCorrectionAdmission(writer);
  expect(await admit('review_capabilities',{})).toMatchObject({admitted:true});
  for (let i=0;i<32;i++) {
    expect(await admit('review_snapshot',{})).toMatchObject({admitted:true});
    expect(await admit('review_collaborator',{})).toMatchObject({admitted:true});
    if (i===15) admit=createCorrectionAdmission(writer);
  }
  await admin.unsafe(load('../../../../packages/db/migrations/0073_grok_correction_budget.sql'));
  await admin.unsafe(load('../../../../packages/db/migrations/0077_grok_twitch_live.sql'));
  await expect(createCorrectionAdmission(writer)('review_collaborator',{})).rejects.toMatchObject({detail:{
    admitted:false,bucket:'corrections',period:'hour',limit:32,remaining:0}});
  const [counts]=await admin`SELECT hour_used,day_used FROM grok_correction_budget WHERE bucket='rows'`;
  expect(counts).toEqual({hour_used:32,day_used:32});
});
it('exhausted capability/snapshot reads cannot spend write capacity; denials spend no rows',async() => {
  await admin`UPDATE grok_correction_budget SET hour_used=CASE bucket WHEN 'capabilities' THEN 8 ELSE 64 END
    WHERE bucket IN ('capabilities','snapshots')`;
  const admit=createCorrectionAdmission(writer);
  await expect(admit('review_capabilities',{})).rejects.toBeInstanceOf(CorrectionBudgetError);
  await expect(admit('review_snapshot',{})).rejects.toBeInstanceOf(CorrectionBudgetError);
  expect(await admit('review_collaborator',{})).toMatchObject({admitted:true});
  expect((await admin`SELECT sum(hour_used)::int AS n FROM grok_correction_budget
    WHERE bucket IN ('corrections','rows')`)[0]!.n).toBe(2);
});
it('charges event parent/members atomically without blocking a smaller chip that still fits',async() => {
  const admit=createCorrectionAdmission(writer);
  await admin`UPDATE grok_correction_budget SET hour_used=31,day_used=31 WHERE bucket='rows'`;
  await expect(admit('review_create_event',{members:[{},{}]})).rejects.toMatchObject({detail:{bucket:'rows',remaining:1,required:3}});
  expect((await admin`SELECT hour_used FROM grok_correction_budget WHERE bucket='corrections'`)[0]!.hour_used).toBe(0);
  expect(await admit('review_collaborator',{})).toMatchObject({admitted:true});
  await expect(admit('review_collaborator',{})).rejects.toMatchObject({detail:{bucket:'rows',remaining:0}});
});
it('keeps daily ceilings across hour boundaries and resets old days without granting on clock rollback',async() => {
  await admin`UPDATE grok_correction_budget SET day_used=256,hour_used=0,hour_start=hour_start-interval '1 hour'
    WHERE bucket='snapshots'`;
  await expect(createCorrectionAdmission(writer)('review_snapshot',{})).rejects.toMatchObject({detail:{bucket:'snapshots',period:'day',limit:256}});
  expect(await createCorrectionAdmission(writer)('review_collaborator',{})).toMatchObject({admitted:true});
  await admin`UPDATE grok_correction_budget SET day_start=day_start-1 WHERE bucket='snapshots'`;
  expect(await createCorrectionAdmission(writer)('review_snapshot',{})).toMatchObject({admitted:true});
  expect((await admin`SELECT hour_used,day_used FROM grok_correction_budget WHERE bucket='snapshots'`)[0]).toEqual({hour_used:1,day_used:1});
  await admin`UPDATE grok_correction_budget SET hour_start=hour_start+interval '1 hour' WHERE bucket='snapshots'`;
  await expect(createCorrectionAdmission(writer)('review_snapshot',{})).rejects.toMatchObject({detail:{period:'hour'}});
});
it('serializes concurrent final-slot requests and denies unscoped roles or malformed charges',async() => {
  await admin`UPDATE grok_correction_budget SET hour_used=31,day_used=31 WHERE bucket IN ('corrections','rows')`;
  const otherWriter=postgres(raw!,{max:1,prepare:false});
  try {
    await otherWriter`SET ROLE grok_bot_corrections`;
    const attempts=await Promise.allSettled([createCorrectionAdmission(writer)('review_collaborator',{}),
      createCorrectionAdmission(otherWriter)('review_collaborator',{})]);
    expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    expect(attempts.filter(x=>x.status==='rejected')).toHaveLength(1);
    expect((await admin`SELECT hour_used FROM grok_correction_budget WHERE bucket='rows'`)[0]!.hour_used).toBe(32);
    await expect(writer`SELECT public.admit_grok_correction('execute_sql',0)`).rejects.toMatchObject({code:'22023'});
    await expect(writer`SELECT public.admit_grok_correction('review_collaborator',0)`).rejects.toMatchObject({code:'22023'});
    await otherWriter`RESET ROLE`; await otherWriter`SET ROLE anon`;
    await expect(otherWriter`SELECT public.admit_grok_correction('review_capabilities',0)`).rejects.toMatchObject({code:'42501'});
    await expect(otherWriter`SELECT * FROM grok_correction_budget`).rejects.toMatchObject({code:'42501'});
  } finally { await otherWriter.end(); }
});
it('admits a real correction immediately after a fresh writer client',async() => {
  const admit=createCorrectionAdmission(writer);
  await admit('review_capabilities',{});
  expect((await runReview(writer,'review_capabilities',{}) as any).ready).toBe(true);
  await admit('review_snapshot',{});
  const snap=await snapshot();
  await createCorrectionAdmission(writer)('review_collaborator',{});
  expect(await runReview(writer,'review_collaborator',{stream_id:stream,host_revision:snap.host_revision,
    raw_name:'Guest',expected:null,value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Verified POV'}))
    .toEqual({status:'applied',changed:1});
});

it('completes 32 real HTTP corrections after startup, then preserves exhaustion across handler replacement',async() => {
  const url=new URL(raw!); url.username='grok_bot_corrections'; url.password='grok-local-test-only';
  const token='local-only-test-token-'.repeat(3);
  const start=async() => {
    const handler=createCorrectionHandler({token,databaseUrl:url.toString()});
    const server=http.createServer(handler.handle);
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as {port:number}).port;
    return {
      call:async(name:string,args:unknown={}) => {
        const response=await fetch(`http://127.0.0.1:${port}`,{method:'POST',headers:{
          authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
        const rpc=await response.json() as any;
        if (rpc.result?.isError) throw new Error(rpc.result.content[0].text);
        return rpc.error ?? JSON.parse(rpc.result.content[0].text);
      },
      close:async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await handler.close();},
    };
  };
  let service=await start();
  try {
    expect(await service.call('review_capabilities')).toMatchObject({ready:true,budget_policy:'durable-separate-v1'});
    for (let i=0;i<32;i++) {
      const target=id(100+i);
      await admin`INSERT INTO stream(id,channel_id) VALUES (${target},${host})`;
      const snap=await service.call('review_snapshot',{stream_id:target,raw_name:'Guest'});
      const proposal={stream_id:target,host_revision:snap.host_revision,raw_name:'Guest',expected:null,
        value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Local verified POV'};
      expect(await service.call('review_collaborator',proposal)).toEqual({status:'applied',changed:1});
    }
    expect((await admin`SELECT count(*)::int AS n FROM stream_collaborator`)[0]!.n).toBe(32);
    await service.close(); service=await start();
    expect(await service.call('review_capabilities')).toMatchObject({ready:true});
    const snap=await service.call('review_snapshot',{stream_id:stream,raw_name:'Guest'});
    const rejected=await service.call('review_collaborator',{stream_id:stream,host_revision:snap.host_revision,raw_name:'Guest',
      expected:null,value:{matched_channel_id:guest,external_streamer_id:null,review_status:'approved'},reason:'Local verified POV'});
    expect(rejected).toMatchObject({code:-32000,data:{bucket:'corrections',period:'hour',limit:32,remaining:0}});
    expect(Date.parse(rejected.data.retryAt)).toBeGreaterThan(Date.now());
    expect(Buffer.byteLength(JSON.stringify(rejected.data))).toBeLessThan(512);
    expect((await admin`SELECT count(*)::int AS n FROM stream_collaborator`)[0]!.n).toBe(32);
  } finally {await service.close();}
});

async function twitchProposal(secondary=false) {
  await admin`UPDATE external_streamer SET platform=${secondary?'youtube':'twitch'},
    platform_channel_id=${secondary?'UCPrimary':'12345'},platform_handle=${secondary?'primary':'live_guest'},
    secondary_platform=${secondary?'twitch':null},secondary_channel_id=${secondary?'12345':null},
    secondary_handle=${secondary?'live_guest':null} WHERE id=${external}`;
  // External identity approval is the rendering gate, even with rejected row status.
  await admin`INSERT INTO stream_collaborator(stream_id,raw_name,external_streamer_id,review_status,source)
    VALUES (${stream},'External',${external},'rejected','description') ON CONFLICT DO NOTHING`;
  const snap=await runReview(writer,'review_snapshot',{stream_id:stream,twitch:{external_streamer_id:external,broadcast_id:'999888777'}}) as any;
  return {stream_id:stream,host_revision:snap.host_revision,external_streamer_id:external,broadcast_id:'999888777',
    broadcaster_id:'12345',handle:'live_guest',started_at:new Date(Date.now()-600_000).toISOString(),
    observed_at:new Date(Date.now()-1000).toISOString(),expected_updated_at:snap.twitch.expected_updated_at,
    title:'Verified current title',thumbnail_url:null,reason:'Fresh current Twitch broadcast evidence'};
}
async function oldTwitch(a:Awaited<ReturnType<typeof twitchProposal>>) {
  await admin`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,title,description,thumbnail_url,
    status,actual_start_at,actual_end_at,expires_at,last_polled_at,detected_via_stream_id,updated_at)
    VALUES (${external},'twitch',${a.broadcast_id},'Curated','Preserve description','https://example.test/art',
      'ended',${a.started_at},now()-interval '2 minutes',now()-interval '1 minute',now()-interval '3 minutes',${other},
      now()-interval '1 minute')`;
  const snap=await runReview(writer,'review_snapshot',{stream_id:stream,twitch:{external_streamer_id:external,broadcast_id:a.broadcast_id}}) as any;
  return {...a,expected_updated_at:snap.twitch.expected_updated_at};
}
it.each([false,true])('publishes a verified Twitch live page without a VOD (secondary=%s)',async secondary=>{
  const a=await twitchProposal(secondary);
  expect((await runReview(writer,'review_capabilities',{}) as any).twitch_live).toBe(true);
  const applied=await runReview(writer,'review_twitch_live',a) as any;
  expect(applied).toMatchObject({status:'applied',changed:1,live_page:{platform_video_id:a.broadcast_id,status:'live',watch_path:'/watch/twitch/999888777'}});
  const [row]=await admin`SELECT status,actual_end_at,detected_via_stream_id,
    expires_at=actual_start_at+interval '36 hours' AS bounded FROM external_stream`;
  expect(row).toEqual({status:'live',actual_end_at:null,detected_via_stream_id:stream,bounded:true});
  const snap=await runReview(writer,'review_snapshot',{stream_id:stream,twitch:{external_streamer_id:external,broadcast_id:a.broadcast_id}}) as any;
  expect(snap.twitch).toMatchObject({broadcaster_id:'12345',handle:'live_guest',live_page:{status:'live'}});
  expect(snap.twitch.expected_updated_at).toMatch(/\.\d{6}Z$/);
  expect(Buffer.byteLength(JSON.stringify(snap))).toBeLessThan(2048);
  expect(await runReview(writer,'review_twitch_live',a)).toMatchObject({status:'unchanged',changed:0});
  expect((await admin`SELECT count(*)::int AS n FROM external_stream`)[0]!.n).toBe(1);
});
it('repairs a stale exact broadcast while preserving curated metadata and provenance',async()=>{
  const a=await oldTwitch(await twitchProposal());
  expect(await runReview(writer,'review_twitch_live',a)).toMatchObject({status:'applied',changed:1});
  expect((await admin`SELECT title,description,thumbnail_url,detected_via_stream_id,actual_end_at FROM external_stream`)[0])
    .toEqual({title:'Curated',description:'Preserve description',thumbnail_url:'https://example.test/art',detected_via_stream_id:other,actual_end_at:null});
});
it('reuses a worker-matched live VOD key without creating a broadcast-ID twin',async()=>{
  const a=await twitchProposal();
  await admin`INSERT INTO external_stream(external_streamer_id,platform,platform_video_id,status,actual_start_at,expires_at)
    VALUES (${external},'twitch','444555','live',${a.started_at},now()+interval '2 hours')`;
  expect(await runReview(writer,'review_twitch_live',a)).toMatchObject({status:'unchanged',changed:0,live_page:{platform_video_id:'444555'}});
  expect((await admin`SELECT count(*)::int AS n FROM external_stream`)[0]!.n).toBe(1);
});
it.each(['revision','deleted','newer_observation','different_broadcast_start'])('defers a conflicting Twitch target: %s',async mode=>{
  const a=await oldTwitch(await twitchProposal());
  if(mode==='revision') await admin`UPDATE external_stream SET updated_at=now()`;
  if(mode==='deleted') await admin`DELETE FROM external_stream`;
  if(mode==='newer_observation') await admin`UPDATE external_stream SET last_polled_at=now()`;
  if(mode==='different_broadcast_start') await admin`UPDATE external_stream SET actual_start_at=now()-interval '2 hours'`;
  expect(await runReview(writer,'review_twitch_live',a)).toEqual({status:'stale_or_ineligible',changed:0});
  expect((await admin`SELECT count(*)::int AS n FROM external_stream WHERE status='live'`)[0]!.n).toBe(0);
});
it.each(['stale','future','start_after_observation','expired'])('rejects invalid live evidence: %s',async mode=>{
  const a=await twitchProposal();
  if(mode==='stale') a.observed_at=new Date(Date.now()-360_000).toISOString();
  if(mode==='future') a.observed_at=new Date(Date.now()+60_000).toISOString();
  if(mode==='start_after_observation') a.started_at=new Date(Date.now()+1000).toISOString();
  if(mode==='expired') a.started_at=new Date(Date.now()-37*3600_000).toISOString();
  expect(await runReview(writer,'review_twitch_live',a)).toEqual({status:'invalid_live_evidence',changed:0});
});
it.each(['unapproved','unlinked','wrong_broadcaster','wrong_handle','wrong_owner'])('rejects an ineligible Twitch identity: %s',async mode=>{
  const a=await twitchProposal();
  if(mode==='unapproved') await admin`UPDATE external_streamer SET review_status='pending' WHERE id=${external}`;
  if(mode==='unlinked') await admin`DELETE FROM stream_collaborator`;
  if(mode==='wrong_broadcaster') a.broadcaster_id='12346';
  if(mode==='wrong_handle') a.handle='other_guest';
  if(mode==='wrong_owner') {
    await oldTwitch(a);
    await admin`INSERT INTO external_streamer(id) VALUES (${id(999)})`;
    await admin`UPDATE external_stream SET external_streamer_id=${id(999)}`;
  }
  expect(await runReview(writer,'review_twitch_live',a)).toEqual({status:'stale_or_ineligible',changed:0});
});
it('defers stale host evidence and never exposes lifecycle/identity/curated-metadata writes',async()=>{
  const a=await twitchProposal();
  await admin`UPDATE stream SET title='New collaboration' WHERE id=${stream}`;
  expect(await runReview(writer,'review_twitch_live',a)).toEqual({status:'stale',changed:0});
  await expect(writer`UPDATE external_stream SET title='bad'`).rejects.toMatchObject({code:'42501'});
  await expect(writer`UPDATE external_stream SET external_streamer_id=${external}`).rejects.toMatchObject({code:'42501'});
  await expect(writer`DELETE FROM external_stream`).rejects.toMatchObject({code:'42501'});
  // Reverse discovery adds public metadata reads, never curated metadata writes.
  expect(await writer`SELECT description FROM external_stream`).toEqual([]);
});
it('keeps existing corrections usable if the Twitch-specific grant is missing',async()=>{
  const a=await twitchProposal();
  await admin`REVOKE UPDATE (expires_at) ON external_stream FROM grok_bot_corrections`;
  try {
    expect(await runReview(writer,'review_capabilities',{})).toMatchObject({ready:true,chips:true,twitch_live:false});
    await expect(runReview(writer,'review_twitch_live',a)).rejects.toThrow('operation_unavailable');
  } finally {await admin`GRANT UPDATE (expires_at) ON external_stream TO grok_bot_corrections`;}
});
it('uses the existing correction and row budgets and preserves their exhaustion on migration reapply',async()=>{
  await createCorrectionAdmission(writer)('review_twitch_live',{});
  expect((await admin`SELECT sum(hour_used)::int AS n FROM grok_correction_budget WHERE bucket IN ('corrections','rows')`)[0]!.n).toBe(2);
  await admin`UPDATE grok_correction_budget SET day_used=256 WHERE bucket='corrections'`;
  await admin.unsafe(load('../../../../packages/db/migrations/0077_grok_twitch_live.sql'));
  await expect(createCorrectionAdmission(writer)('review_twitch_live',{})).rejects.toMatchObject({detail:{bucket:'corrections',period:'day',limit:256,remaining:0}});
  await expect(writer`SELECT public.admit_grok_correction('review_twitch_live',0)`).rejects.toMatchObject({code:'22023'});
});
it('completes an authenticated HTTP snapshot/write/readback for a secondary Twitch live page',async()=>{
  const a=await twitchProposal(true);
  const url=new URL(raw!);url.username='grok_bot_corrections';url.password='grok-local-test-only';
  const token='local-only-twitch-token-'.repeat(3);
  const handler=createCorrectionHandler({token,databaseUrl:url.toString()});
  const server=http.createServer(handler.handle);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=(server.address() as {port:number}).port;
  const call=async(name:string,args:unknown={})=>{
    const response=await fetch(`http://127.0.0.1:${port}`,{method:'POST',headers:{authorization:`Bearer ${token}`,
      'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
    const data=await response.json() as any;
    expect(data.error).toBeUndefined();expect(data.result.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(2300);
    return JSON.parse(data.result.content[0].text);
  };
  try {
    expect(await call('review_capabilities')).toMatchObject({twitch_live:true,budget_policy:'durable-separate-v1'});
    const target={stream_id:stream,twitch:{external_streamer_id:external,broadcast_id:a.broadcast_id}};
    const snap=await call('review_snapshot',target);
    expect(await call('review_twitch_live',{...a,host_revision:snap.host_revision,expected_updated_at:snap.twitch.expected_updated_at}))
      .toMatchObject({status:'applied',changed:1,live_page:{watch_path:'/watch/twitch/999888777'}});
    expect((await call('review_snapshot',target)).twitch.live_page.status).toBe('live');
    expect((await admin`SELECT count(*)::int AS n FROM external_stream WHERE status='live'`)[0]!.n).toBe(1);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await handler.close();}
});

it('serializes duplicate Twitch detections from separate correction clients',async()=>{
  const a=await twitchProposal();
  const peer=postgres(raw!,{max:1,prepare:false});
  try {
    await peer`SET ROLE grok_bot_corrections`;
    const values=await Promise.all([runReview(writer,'review_twitch_live',a),runReview(peer,'review_twitch_live',a)]);
    expect(values.map(v=>v.status).sort()).toEqual(['applied','unchanged']);
    expect((await admin`SELECT count(*)::int AS n FROM external_stream`)[0]!.n).toBe(1);
  } finally {await peer.end();}
});
it('rolls back if a Twitch identity changes while a destination write waits on another writer',async()=>{
  const a=await oldTwitch(await twitchProposal());
  const [writerBackend]=await writer`SELECT pg_backend_pid() AS pid`;
  const observer=postgres(raw!,{max:1,prepare:false});
  let correction:Promise<unknown>|undefined;
  try {
    await admin.begin(async tx=>{
      await tx`SELECT id FROM external_stream FOR UPDATE`;
      correction=runReview(writer,'review_twitch_live',a);
      // Attach rejection immediately while the test waits for the actual lock.
      void correction.catch(()=>{});
      let waiting=false;
      for(let n=0;n<30;n++) {
        const [state]=await observer`SELECT 1 AS waiting FROM pg_stat_activity
          WHERE pid=${writerBackend!.pid} AND wait_event_type='Lock'`;
        if(state){waiting=true;break;}
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      expect(waiting).toBe(true);
      await tx`UPDATE external_streamer SET platform_channel_id='54321' WHERE id=${external}`;
    });
    await expect(correction).rejects.toThrow('identity_changed; correction rolled back');
    expect((await admin`SELECT status FROM external_stream`)[0]!.status).toBe('ended');
  } finally {await observer.end();}
});
