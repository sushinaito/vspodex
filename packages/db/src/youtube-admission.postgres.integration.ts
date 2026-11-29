import { createYouTubeTestFixture } from './youtube-test-fixture';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { applyChannelSnapshot, type SnapshotStream } from './ingest';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { YouTubeClient } from '@tsukimi/platform';
import { createYouTubeAdmission, executeYouTubeCommit } from './youtube-admission';
import { withHandshakeRetry } from './with-connection-retry';
import { sql } from 'drizzle-orm';

const raw = process.env.TSUKIMI_TEST_DATABASE_URL;
if (!raw) throw new Error('Explicit isolated TSUKIMI_TEST_DATABASE_URL required');
const url = new URL(raw);
if (!['127.0.0.1','localhost'].includes(url.hostname) || url.pathname !== '/tsukimi_pr_test') {
  throw new Error('Refusing non-isolated database');
}
const ns = `yt_${randomUUID().replaceAll('-','')}`;
const pg = postgres(raw, { max: 6, prepare: false, onnotice: () => {}, max_pipeline: 0, connection: { search_path: ns + ',public' } });
const dbi = drizzle(withHandshakeRetry(pg));
const at = '2026-09-22T12:00:00Z';
const frame = Math.floor(Date.parse(at)/30_000);
const owner = 'UC' + 'a'.repeat(22);
async function admit(lane = 'background', bucket = 'ordinary', frameId: number | null = null) {
  const [r] = await pg.unsafe(`SELECT ${ns}.admit_youtube_request($1,$2,'key123',60000,$3) AS value`, [bucket,lane,frameId]);
  return r!.value;
}
async function setTime(value: string) { await pg.unsafe(`UPDATE ${ns}.test_clock SET t=$1::timestamptz`, [value]); }
beforeAll(async () => { await createYouTubeTestFixture(pg, ns, at); });
beforeEach(async () => {
  await setTime(at);
  await pg.unsafe(`TRUNCATE ${ns}.stream,${ns}.channel_platform_link,${ns}.channel,${ns}.youtube_admission_day,
    ${ns}.stream_status_history,${ns}.stream_viewer_snapshot,${ns}.notification_outbox,${ns}.youtube_comments_budget,${ns}.youtube_quota_usage,${ns}.reverse_collaborator_budget,
    ${ns}.watch_youtube_status_budget,${ns}.youtube_live_refresh_budget,${ns}.external_refresh_viewer_budget,
    ${ns}.external_stream,${ns}.external_streamer,${ns}.stream_collaborator;
    INSERT INTO ${ns}.reverse_collaborator_budget VALUES(true,'2026-09-22',0,0,0);
    INSERT INTO ${ns}.youtube_live_refresh_budget VALUES(true,'2026-09-22',0,NULL);
    UPDATE ${ns}.youtube_status_control SET mode='fast',strict_since='2026-09-20',dispatch_paused=false,generation=1;
    UPDATE ${ns}.youtube_status_frame SET last_frame=-1,cursor_video='';`);
});
afterAll(async () => { await pg.unsafe(`DROP SCHEMA ${ns} CASCADE; DROP ROLE IF EXISTS ${ns}_reader`); await pg.end(); });

describe('atomic YouTube admission and fixed frames', () => {
  it('never dispatches a returned SQL permit when the actual driver rejects COMMIT', async () => {
    // The deferred trigger fires after SELECT returned its receipt, at COMMIT.
    // This reproduces the CommandComplete/commit distinction with real PG and
    // the pinned patched driver, not a Promise-shaped database double.
    await pg.unsafe(`CREATE FUNCTION ${ns}.reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'admission commit probe failed'; END $$;
      CREATE CONSTRAINT TRIGGER commit_probe AFTER INSERT OR UPDATE ON ${ns}.youtube_admission_day
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${ns}.reject_commit()`);
    const provider = vi.fn(async () => new Response('{}'));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: provider, requireAdmission: true,
      beforeRequest: createYouTubeAdmission(() => dbi, 60000) });
    try {
      await expect(client.callJson(client.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list'))
        .rejects.toThrow('admission commit probe failed');
      expect(provider).not.toHaveBeenCalled();
      expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
    } finally {
      await pg.unsafe(`DROP TRIGGER commit_probe ON ${ns}.youtube_admission_day; DROP FUNCTION ${ns}.reject_commit()`);
    }
  });

  it('does not dispatch when COMMIT acknowledgement arrives after the admission deadline', async () => {
    const isolated = postgres(raw!, { max: 1, prepare: false, max_pipeline: 0,
      connection: { search_path: ns + ',public' } });
    const root = drizzle(withHandshakeRetry(isolated));
    await pg.unsafe(`CREATE FUNCTION ${ns}.delay_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(1.25); RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER commit_probe AFTER INSERT ON ${ns}.youtube_admission_day
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${ns}.delay_commit()`);
    const provider = vi.fn(async () => new Response('{}'));
    const client = new YouTubeClient({ apiKeys: ['key123'], fetch: provider, requireAdmission: true,
      beforeRequest: createYouTubeAdmission(() => root, 60000) });
    try {
      await expect(client.callJson(client.buildUrl('/videos', { id: 'abcdefghijk' }), 'videos.list'))
        .rejects.toThrow('Database operation exceeded 1000ms');
      expect(provider).not.toHaveBeenCalled();
      // The uncertain debit may finish later; never refund or dispatch it.
      // max:1 makes this wait for the driver's actual COMMIT to finish.
      expect((await isolated.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
      expect(provider).not.toHaveBeenCalled();
    } finally {
      await isolated.end();
      await pg.unsafe(`DROP TRIGGER commit_probe ON ${ns}.youtube_admission_day; DROP FUNCTION ${ns}.delay_commit()`);
    }
  });

  it('withholds status acknowledgement when COMMIT fails after returning changed rows', async () => {
    await roster();
    await pg.unsafe(`CREATE FUNCTION ${ns}.reject_status_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'status commit probe failed'; END $$;
      CREATE CONSTRAINT TRIGGER commit_probe AFTER UPDATE ON ${ns}.stream
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${ns}.reject_status_commit()`);
    try {
      await expect(executeYouTubeCommit(() => dbi, sql`SELECT apply_youtube_status(
        ${1}::bigint,${JSON.stringify([{ video: 'abcdefghijk', channel: owner, start: at, end: null, archive: false }])}::jsonb,
        ${frame}::bigint) AS changed`, 1000)).rejects.toThrow('status commit probe failed');
      expect((await pg.unsafe(`SELECT status FROM ${ns}.stream`))[0]!.status).toBe('scheduled');
    } finally {
      await pg.unsafe(`DROP TRIGGER commit_probe ON ${ns}.stream; DROP FUNCTION ${ns}.reject_status_commit()`);
    }
  });

  it('serializes background contenders without spending the status reserve', async () => {
    await pg.unsafe(`INSERT INTO ${ns}.youtube_admission_day(usage_date,ordinary) VALUES('2026-09-22',50678)`);
    const results = await Promise.all(Array.from({length:8},()=>admit()));
    expect(results.filter(Boolean)).toHaveLength(2);
    const [row] = await pg.unsafe(`SELECT ordinary,status FROM ${ns}.youtube_admission_day`);
    expect(row).toEqual({ordinary:50680,status:0});
  });
  it('charges both adjacent dates near reset and denies an exhausted adjacent bucket', async () => {
    await setTime('2026-09-22T06:59:30Z');
    const receipt = await admit();
    expect(receipt.chargedDays).toEqual(['2026-09-21','2026-09-22']);
    expect(receipt.expiresAtMs).toBe(Date.parse('2026-09-22T06:59:35Z'));
    await pg.unsafe(`UPDATE ${ns}.youtube_admission_day SET ordinary=50980 WHERE usage_date='2026-09-21'`);
    await setTime('2026-09-22T07:00:01Z');
    expect(await admit()).toBeNull();
    const [row] = await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day WHERE usage_date='2026-09-22'`);
    expect(row!.ordinary).toBe(1);
  });
  it('keeps search out of ordinary units and caps attempts, including failed HTTP', async () => {
    const receipt = await admit('background','search');
    expect(receipt.bucket).toBe('search');
    // No success callback/refund is needed to retain the debit.
    const [row] = await pg.unsafe(`SELECT ordinary,status,search FROM ${ns}.youtube_admission_day`);
    expect(row).toEqual({ordinary:0,status:0,search:1});
    await pg.unsafe(`UPDATE ${ns}.youtube_admission_day SET search=100`);
    expect(await admit('background','search')).toBeNull();
  });
  it.each([1,50,51,100,101])('claims %i IDs once across daemon overlap and restart', async count => {
    const id = randomUUID();
    await pg.unsafe(`INSERT INTO ${ns}.channel VALUES($1,true,'approved');`,[id]);
    await pg.unsafe(`INSERT INTO ${ns}.channel_platform_link VALUES($1,'youtube',$2)`,[id,owner]);
    await pg.unsafe(`INSERT INTO ${ns}.stream(id,channel_id,platform,platform_video_id,status,is_hidden)
      SELECT gen_random_uuid(),$1,'youtube',lpad(n::text,11,'0'),'scheduled',false FROM generate_series(1,$2::integer) n`,[id,count]);
    const receipts = await Promise.all([admit('status','ordinary',frame),admit('status','ordinary',frame)]);
    const r = receipts.find(Boolean);
    expect(receipts.filter(Boolean)).toHaveLength(1);
    expect(r.work).toHaveLength(Math.min(count,100));
    expect(r.attempts).toBe(Math.ceil(Math.min(count,100)/50));
    expect(r.overflow).toBe(count>100);
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET generation=generation+1`);
    expect(await admit('status','ordinary',frame)).toBeNull();
    if (count>100) {
      await setTime('2026-09-22T12:00:30Z');
      expect((await admit('status','ordinary',frame+1)).work.some((v: string[])=>v[0]==='00000000101')).toBe(true);
    }
  });
  it('does not admit a paused old frame or ordinary legacy request during cutover', async () => {
    expect(await admit('status','ordinary',frame-1)).toBeNull();
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET dispatch_paused=true`);
    expect(await admit()).toBeNull();
  });
  it('preserves the deployment default without activating observation or the new ledger', async () => {
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='legacy',strict_since=NULL`);
    expect((await admit()).legacy).toBe(true);
    expect((await admit('status','ordinary',frame)).work).toEqual([]);
    expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
  });
  it('handles 23/24/25-hour Pacific days using real timezone rules', async () => {
    const rows = await pg.unsafe(`SELECT (extract(epoch FROM ((d+1)::timestamp AT TIME ZONE 'America/Los_Angeles'
      - (d::timestamp AT TIME ZONE 'America/Los_Angeles')))/3600)::int AS hours
      FROM (VALUES(date '2026-03-08'),(date '2026-09-22'),(date '2026-11-01')) v(d)`);
    expect(rows.map(r=>r.hours)).toEqual([23,24,25]);
  });
});

async function roster(video='abcdefghijk', status='scheduled', rank=0) {
  const channel=randomUUID();
  await pg.unsafe(`INSERT INTO ${ns}.channel VALUES($1,true,'approved')`,[channel]);
  await pg.unsafe(`INSERT INTO ${ns}.channel_platform_link VALUES($1,'youtube',$2)`,[channel,owner]);
  await pg.unsafe(`INSERT INTO ${ns}.stream(channel_id,platform,platform_video_id,title,status,youtube_evidence)
    VALUES($1,'youtube',$2,'before',$3,$4)`,[channel,video,status,rank]);
  return channel;
}
function full(video='abcdefghijk',over:Partial<SnapshotStream>={}):SnapshotStream {
  return {platformVideoId:video,title:'after',description:'retained metadata',status:'scheduled',scheduledStartAt:null,
    actualStartAt:null,actualEndAt:null,thumbnailUrl:null,concurrentViewers:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null,...over};
}

it('keeps title provenance across status-only updates and only refreshes on a persisted full snapshot',async()=>{
  // An old party title must not acquire fresh provenance from apply_youtube_status.
  const channel=await roster();
  await pg.unsafe(`UPDATE ${ns}.stream SET title='APEX w/ Uruha, SHAKA',
    title_observed_at=now()-interval '20 minutes',title_observed_hash=md5('APEX w/ Uruha, SHAKA')`);
  const [before]=await pg.unsafe(`SELECT title_observed_at,title_observed_hash FROM ${ns}.stream`);
  await pg.unsafe(`SELECT ${ns}.apply_youtube_status(1,$1::jsonb,$2::bigint)`,[
    JSON.stringify([{video:'abcdefghijk',channel:owner,start:at,end:null,archive:false}]),frame]);
  expect((await pg.unsafe(`SELECT title_observed_at,title_observed_hash FROM ${ns}.stream`))[0]).toEqual(before);
  const snapshot=full(undefined,{title:'APEX w/ Uruha, Other',status:'live',actualStartAt:new Date(at)});
  await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[snapshot]});
  const [observed]=await pg.unsafe(`SELECT title_observed_at,title_observed_hash,md5(title) AS expected_hash,xmin::text AS version FROM ${ns}.stream`);
  expect(new Date(observed!.title_observed_at).getTime()).toBeGreaterThan(new Date(before!.title_observed_at).getTime());
  expect(observed!.title_observed_hash).toBe(observed!.expected_hash);
  await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[snapshot]});
  expect((await pg.unsafe(`SELECT xmin::text AS version,title_observed_at FROM ${ns}.stream`))[0])
    .toEqual({version:observed!.version,title_observed_at:observed!.title_observed_at});
});
async function fast(video='abcdefghijk',end:string|null=null,generation=1,frameId=frame) {
  const [r]=await pg.unsafe(`SELECT ${ns}.apply_youtube_status($1,$2::jsonb,$3::bigint) AS changed`,[generation,JSON.stringify([
    {video,channel:owner,start:'2026-09-22T11:59:00Z',end,archive:!!end}]),frameId]);
  return r!.changed;
}
describe('positive lifecycle merge under actual PostgreSQL locks',()=>{
  it('keeps a start through an older full scheduled response and an omitted video',async()=>{
    const channel=await roster();
    expect(await fast()).toBe(1);
    const result=await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full()]});
    expect(result.liveCount).toBe(1);expect(result.transitions).toBe(0);
    await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[]});
    const [row]=await pg.unsafe(`SELECT status,youtube_evidence,actual_end_at,title FROM ${ns}.stream`);
    expect(row).toEqual({status:'live',youtube_evidence:1,actual_end_at:null,title:'after'});
    expect(await pg.unsafe(`SELECT * FROM ${ns}.stream_status_history`)).toHaveLength(1);
    expect(await pg.unsafe(`SELECT * FROM ${ns}.notification_outbox`)).toHaveLength(1);
  });
  it('does not downgrade a provider end or emit a viewer sample from rejected live',async()=>{
    const channel=await roster();
    await fast(undefined,'2026-09-22T11:59:50Z');
    const r=await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full(undefined,{
      status:'live',actualStartAt:new Date('2026-09-22T11:59:00Z'),concurrentViewers:123})]});
    expect(r.liveCount).toBe(0);expect(r.transitions).toBe(0);
    const [row]=await pg.unsafe(`SELECT status,youtube_evidence FROM ${ns}.stream`);
    expect(row).toEqual({status:'ended',youtube_evidence:2});
    expect(await pg.unsafe(`SELECT * FROM ${ns}.stream_viewer_snapshot`)).toHaveLength(0);
  });
  it('deduplicates concurrent promotions and protects editorial hides',async()=>{
    await roster();
    expect((await Promise.all([fast(),fast()])).sort()).toEqual([0,1]);
    await pg.unsafe(`UPDATE ${ns}.stream SET status='scheduled',youtube_evidence=0,is_hidden=true,hidden_reason=NULL`);
    expect(await fast()).toBe(0);
    await pg.unsafe(`UPDATE ${ns}.stream SET hidden_reason='youtube_no_show'`);
    expect(await fast()).toBe(1);
    const [row]=await pg.unsafe(`SELECT is_hidden,hidden_reason FROM ${ns}.stream`);
    expect(row).toEqual({is_hidden:false,hidden_reason:null});
  });
  it('serializes absent-row full inserts before history decisions',async()=>{
    const channel=await roster();await pg.unsafe(`DELETE FROM ${ns}.stream`);
    const args={channelId:channel,platform:'youtube' as const,streams:[full()]};
    const results=await Promise.all([applyChannelSnapshot(dbi,args),applyChannelSnapshot(dbi,args)]);
    expect(results.reduce((n,r)=>n+r.inserted,0)).toBe(1);
    expect(await pg.unsafe(`SELECT * FROM ${ns}.stream_status_history`)).toHaveLength(1);
  });
  it('rejects stale generation and inactive ownership at commit',async()=>{
    await roster();expect(await fast(undefined,null,0)).toBe(0);
    await pg.unsafe(`UPDATE ${ns}.channel SET is_active=false`);
    expect(await fast()).toBe(0);
  });
  it('retains a committed request debit after a later ingestion rollback',async()=>{
    expect(await admit()).toBeTruthy();
    await expect(pg.begin(async tx=>{await tx.unsafe(`SELECT 1`);throw Error('ingest failed');})).rejects.toThrow('ingest failed');
    expect((await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
  });
});

// 2026-09-30: an ended broadcast set to unlisted stayed `live` for 3h23m
// because nothing observed its end. Withdrawn items end such a row through the
// same locked apply, hidden as upstream_gone so a later public archive returns.
async function withdraw(items:unknown[],fn='apply_youtube_status',generation=1) {
  const [r]=await pg.unsafe(`SELECT ${ns}.${fn}($1,$2::jsonb,$3::bigint) AS changed`,[generation,JSON.stringify(items),frame]);
  return r!.changed;
}
const began='2026-09-22T10:00:00Z',providerEnd='2026-09-22T11:47:04Z',firstOmission='2026-09-22T11:44:00Z';
const ended=(end=providerEnd,start=began)=>({video:'abcdefghijk',channel:owner,withdrawn:{reason:'ended',start,end}});
const absent=(end=firstOmission)=>({video:'abcdefghijk',channel:owner,withdrawn:{reason:'absent',end}});
async function liveRow(status='live',evidence=1) {
  const channel=await roster(undefined,status,evidence);
  await pg.unsafe(`UPDATE ${ns}.stream SET actual_start_at=CASE WHEN status='live' THEN $1::timestamptz END,
    concurrent_viewers=219,has_archive=false`,[began]);
  return channel;
}
// UTC ISO text: independent of the driver's timestamp parsing and server zone.
const utc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ${column}`;
const lifecycle=async()=>(await pg.unsafe(`SELECT status,${utc('actual_start_at')},${utc('actual_end_at')},youtube_evidence,
  concurrent_viewers,is_hidden,hidden_reason,has_archive FROM ${ns}.stream`))[0];
const history=async()=>(await pg.unsafe(`SELECT from_status,to_status FROM ${ns}.stream_status_history`)).map(r=>({...r}));
describe('withdrawn videos leave the live state through the status apply',()=>{
  it('ends and hides a live row the provider reports ended while not public',async()=>{
    await liveRow();
    expect(await withdraw([ended()])).toBe(1);
    expect(await lifecycle()).toEqual({status:'ended',actual_start_at:began,actual_end_at:providerEnd,
      youtube_evidence:2,concurrent_viewers:null,is_hidden:true,hidden_reason:'upstream_gone',has_archive:false});
    expect(await history()).toEqual([{from_status:'live',to_status:'ended'}]);
    expect(await pg.unsafe(`SELECT * FROM ${ns}.notification_outbox`)).toHaveLength(0);
    // Hidden rows are no longer claimed, so the observer stops asking.
    expect((await admit('status','ordinary',frame)).work).toEqual([]);
  });
  it('ends a scheduled row whose non-public broadcast already has a provider end',async()=>{
    await liveRow('scheduled',0);
    expect(await withdraw([ended()])).toBe(1);
    expect(await lifecycle()).toMatchObject({status:'ended',youtube_evidence:2,is_hidden:true,hidden_reason:'upstream_gone'});
    expect(await history()).toEqual([{from_status:'scheduled',to_status:'ended'}]);
  });
  it('ends a live row absent for fifteen minutes at its first omission, keeping its start and evidence',async()=>{
    await liveRow();
    expect(await withdraw([absent()])).toBe(1);
    expect(await lifecycle()).toEqual({status:'ended',actual_start_at:began,actual_end_at:firstOmission,
      youtube_evidence:1,concurrent_viewers:null,is_hidden:true,hidden_reason:'upstream_gone',has_archive:false});
    expect(await history()).toEqual([{from_status:'live',to_status:'ended'}]);
  });
  it.each([
    ['a future end to the commit time','2026-09-22T12:05:00Z',at],
    ['an end before the stored start to that start','2026-09-22T09:00:00Z',began],
  ])('clamps %s',async(_label,end,expected)=>{
    await liveRow();
    expect(await withdraw([absent(end)])).toBe(1);
    expect((await lifecycle())!.actual_end_at).toBe(expected.replace('.000',''));
  });
  it('defers an absence while the stored start is later than the commit time',async()=>{
    await liveRow();
    await pg.unsafe(`UPDATE ${ns}.stream SET actual_start_at='2026-09-22T12:05:00Z'`);
    const before=await lifecycle();
    expect(await withdraw([absent('2026-09-22T11:45:00Z')])).toBe(0);
    expect(await lifecycle()).toEqual(before);
    expect(await history()).toEqual([]);
  });
  it('never ends a scheduled row on absence alone',async()=>{
    await liveRow('scheduled',0);
    expect(await withdraw([absent()])).toBe(0);
    expect(await lifecycle()).toMatchObject({status:'scheduled',is_hidden:false,hidden_reason:null,concurrent_viewers:219});
    expect(await history()).toEqual([]);
  });
  it.each<[string,string,unknown]>([
    ['a moderator-hidden row',`UPDATE ${ns}.stream SET is_hidden=true,hidden_reason=NULL`,ended()],
    ['an automatic no-show',`UPDATE ${ns}.stream SET is_hidden=true,hidden_reason='youtube_no_show'`,ended()],
    ['a row already ended',`UPDATE ${ns}.stream SET status='ended'`,absent()],
    ['a row with a provider end',`UPDATE ${ns}.stream SET youtube_evidence=2`,ended()],
    ['an inactive channel',`UPDATE ${ns}.channel SET is_active=false`,ended()],
    ['another owner',`UPDATE ${ns}.channel_platform_link SET platform_channel_id='UC'||repeat('b',22)`,absent()],
  ])('leaves %s untouched',async(_label,change,item)=>{
    await liveRow();
    await pg.unsafe(change);
    const before=await lifecycle();
    expect(await withdraw([item])).toBe(0);
    expect(await lifecycle()).toEqual(before);
    expect(await history()).toEqual([]);
  });
  it('rejects a stale generation',async()=>{
    await liveRow();
    expect(await withdraw([ended()],'apply_youtube_status',0)).toBe(0);
    expect(await lifecycle()).toMatchObject({status:'live',is_hidden:false});
  });
  it.each<[string,unknown]>([
    ['an unknown reason',{video:'abcdefghijk',channel:owner,withdrawn:{reason:'private',end:providerEnd}}],
    ['a provider end without a start',{video:'abcdefghijk',channel:owner,withdrawn:{reason:'ended',end:providerEnd}}],
    ['an absence carrying a start',{video:'abcdefghijk',channel:owner,withdrawn:{reason:'absent',start:began,end:providerEnd}}],
    ['an end before its start',ended(began,providerEnd)],
    ['no end',{video:'abcdefghijk',channel:owner,withdrawn:{reason:'absent'}}],
  ])('ignores a withdrawal with %s',async(_label,item)=>{
    await liveRow();
    expect(await withdraw([item])).toBe(0);
    expect(await lifecycle()).toMatchObject({status:'live',is_hidden:false});
  });
  it('is ignored by the 0097 apply, so a worker deployed first cannot surface a non-public archive',async()=>{
    const original=readFileSync(new URL('../migrations/0097_youtube_status_admission.sql',import.meta.url),'utf8')
      .match(/CREATE OR REPLACE FUNCTION public\.apply_youtube_status[\s\S]*?END \$\$;/)![0]
      .replace('public.apply_youtube_status(','public.apply_youtube_status_0097(')
      .replaceAll('public.',`${ns}.`).replaceAll('pg_catalog,public',`pg_catalog,${ns}`)
      .replaceAll('clock_timestamp()',`${ns}.test_now()`);
    await pg.unsafe(original);
    try {
      await liveRow();
      expect(await withdraw([ended(),absent()],'apply_youtube_status_0097')).toBe(0);
      expect(await lifecycle()).toMatchObject({status:'live',is_hidden:false,concurrent_viewers:219});
    } finally { await pg.unsafe(`DROP FUNCTION ${ns}.apply_youtube_status_0097(bigint,jsonb,bigint)`); }
  });
  it('applies public transitions and withdrawals in one batch',async()=>{
    await liveRow();
    await roster('bcdefghijkl');
    expect(await withdraw([absent(),{video:'bcdefghijkl',channel:owner,start:'2026-09-22T11:59:00Z',end:null,archive:false}])).toBe(2);
    expect((await pg.unsafe(`SELECT platform_video_id,status,is_hidden FROM ${ns}.stream ORDER BY 1`)).map(r=>({...r})))
      .toEqual([{platform_video_id:'abcdefghijk',status:'ended',is_hidden:true},{platform_video_id:'bcdefghijkl',status:'live',is_hidden:false}]);
  });
  it('shows the archive again once a full snapshot sees it public',async()=>{
    const channel=await liveRow();
    expect(await withdraw([ended()])).toBe(1);
    expect(await lifecycle()).toMatchObject({is_hidden:true,hidden_reason:'upstream_gone'});
    await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full(undefined,{status:'ended',
      actualStartAt:new Date(began),actualEndAt:new Date(providerEnd),hasArchive:true})]});
    expect(await lifecycle()).toMatchObject({status:'ended',youtube_evidence:2,is_hidden:false,hidden_reason:null,has_archive:true});
  });
  it('replaces a synthesized end with the provider end once the archive is public',async()=>{
    const channel=await liveRow();
    expect(await withdraw([absent()])).toBe(1);
    await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full(undefined,{status:'ended',
      actualStartAt:new Date(began),actualEndAt:new Date(providerEnd),hasArchive:true})]});
    expect(await lifecycle()).toMatchObject({status:'ended',actual_end_at:providerEnd,youtube_evidence:2,
      is_hidden:false,hidden_reason:null});
  });
  it('keeps a broadcast republished while still live hidden until its public end (accepted tradeoff)',async()=>{
    const channel=await liveRow();
    expect(await withdraw([absent()])).toBe(1);
    await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full(undefined,{status:'live',
      actualStartAt:new Date(began),concurrentViewers:300})]});
    expect(await lifecycle()).toMatchObject({status:'ended',actual_end_at:firstOmission,is_hidden:true,hidden_reason:'upstream_gone'});
  });
});

describe('prepaid callers and compatibility cutover',()=>{
  it('charges comments once, preserves its feature cap, and rejects old provider entry points after cutover',async()=>{
    await roster();
    const [r]=await pg.unsafe(`SELECT ${ns}.reserve_youtube_comments_v2('abcdefghijk','key123',60000) AS claim`);
    expect(r!.claim.state).toBe('ok');expect(r!.claim.permit.legacy).toBe(false);
    expect((await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
    expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_quota_usage`)).toHaveLength(0);
    await pg.unsafe(`UPDATE ${ns}.youtube_comments_budget SET units_reserved=300`);
    expect((await pg.unsafe(`SELECT ${ns}.reserve_youtube_comments_v2('abcdefghijk','key123',60000) AS claim`))[0]!.claim.state).toBe('limited');
    expect((await pg.unsafe(`SELECT ${ns}.reserve_youtube_comments('abcdefghijk','key123',60000) AS state`))[0]!.state).toBe('unavailable');
    expect((await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
  });
  it('does not charge an empty watch claim and commits one debit for an eligible claimed video',async()=>{
    expect((await pg.unsafe(`SELECT ${ns}.claim_watch_youtube_video_status_v2('abcdefghijk','key123',60000) AS claim`))[0]!.claim).toBeNull();
    expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
    const ext=randomUUID();
    await pg.unsafe(`INSERT INTO ${ns}.external_streamer VALUES($1,'youtube',$2,NULL,NULL,'approved')`,[ext,owner]);
    await pg.unsafe(`INSERT INTO ${ns}.external_stream VALUES(gen_random_uuid(),$1,'youtube','abcdefghijk','scheduled','2026-09-25',NULL)`,[ext]);
    const [r]=await pg.unsafe(`SELECT ${ns}.claim_watch_youtube_video_status_v2('abcdefghijk','key123',60000) AS claim`);
    expect(r!.claim.work).toHaveLength(1);
    expect(r!.claim.permit.attempts).toBe(1);
    expect((await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
  });
  it('skips a host claim whose only mention of the guest is rejected, and claims through a pending one',async()=>{
    const channel=await roster('hostlive001','live');
    const host=(await pg.unsafe(`SELECT id FROM ${ns}.stream WHERE channel_id=$1`,[channel]))[0]!.id;
    const ext=randomUUID();
    await pg.unsafe(`INSERT INTO ${ns}.external_streamer VALUES($1,'youtube',$2,NULL,NULL,'approved')`,[ext,owner]);
    await pg.unsafe(`INSERT INTO ${ns}.external_stream VALUES(gen_random_uuid(),$1,'youtube','abcdefghijk','scheduled','2026-09-25',NULL)`,[ext]);
    await pg.unsafe(`INSERT INTO ${ns}.stream_collaborator VALUES($1,$2,'rejected')`,[host,ext]);
    const claim=async()=>(await pg.unsafe(`SELECT ${ns}.claim_watch_youtube_status_v2($1,'key123',60000) AS claim`,[host]))[0]!.claim;
    // The watch page hides a rejected mention, so the host must not spend a
    // status check on that guest's waiting room either.
    expect(await claim()).toBeNull();
    expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
    await pg.unsafe(`UPDATE ${ns}.stream_collaborator SET review_status='pending'`);
    const r=await claim();
    expect(r.work).toHaveLength(1);
    expect((await pg.unsafe(`SELECT ordinary FROM ${ns}.youtube_admission_day`))[0]!.ordinary).toBe(1);
  });
  it('charges reverse search to the separate search bucket and lookup only to its local allowance',async()=>{
    const [r]=await pg.unsafe(`SELECT ${ns}.reserve_reverse_collaborator_v2('search','key123',60000) AS permit`);
    expect(r!.permit.bucket).toBe('search');
    const [b]=await pg.unsafe(`SELECT ordinary,search FROM ${ns}.youtube_admission_day`);
    expect(b).toEqual({ordinary:0,search:1});
    expect((await pg.unsafe(`SELECT ${ns}.reserve_reverse_collaborator('lookup','',60000) AS allowed`))[0]!.allowed).toBe(true);
  });
  it('requires a fresh-day drain for first activation and cannot return to legacy',async()=>{
    await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='legacy',strict_since=NULL`);
    await expect(pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(1,'fast',false,true)`)).rejects.toThrow('fresh Pacific day');
    await setTime('2026-09-23T06:59:00Z');
    await pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(1,'legacy',true)`);
    await setTime('2026-09-23T07:02:00Z');
    expect((await pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(2,'fast',false,true) AS g`))[0]!.g).toBe('3');
    await expect(pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(3,'legacy',false,true)`)).rejects.toThrow('rollback forbidden');
  });
});

describe('operational recovery and restricted roles',()=>{
  it('cannot leave maintenance without its finite reconciliation and cannot replay the recovery frame',async()=>{
    await roster();
    await pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(1,'maintenance',true,false)`);
    await pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(2,'maintenance',false,true)`);
    await expect(pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(3,'fallback',false,true)`)).rejects.toThrow('finite reconciliation');
    const [r]=await pg.unsafe(`SELECT ${ns}.admit_youtube_request('ordinary','status','key123',60000,$1,true) AS permit`,[frame]);
    expect(r!.permit.attempts).toBe(1);
    expect((await pg.unsafe(`SELECT ${ns}.complete_youtube_status_reconcile(3,$1) AS done`,[frame]))[0]!.done).toBe(true);
    await pg.unsafe(`SELECT ${ns}.set_youtube_status_mode(3,'fallback',false,true)`);
    expect(await admit('status','ordinary',frame)).toBeNull();
    await setTime('2026-09-22T12:05:00Z');
    expect((await admit('status','ordinary',frame+10)).work).toHaveLength(1);
    // It may have fallen out of the discovery playlist; direct by-ID end still applies.
    expect(await fast(undefined,'2026-09-22T12:04:00Z',4,frame+10)).toBe(1);
  });
  it('keeps a cache-only reverse lookup independent of YouTube ledger permissions',async()=>{
    await pg.unsafe(`CREATE ROLE ${ns}_reader; GRANT USAGE ON SCHEMA ${ns} TO ${ns}_reader;
      GRANT SELECT,UPDATE ON ${ns}.reverse_collaborator_budget TO ${ns}_reader;
      GRANT SELECT ON ${ns}.test_clock TO ${ns}_reader; -- test clock substitutes the public built-in clock
      GRANT EXECUTE ON FUNCTION ${ns}.reserve_reverse_collaborator(text,text,integer) TO ${ns}_reader;`);
    await pg.begin(async tx=>{
      await tx.unsafe(`SET LOCAL ROLE ${ns}_reader`);
      expect((await tx.unsafe(`SELECT ${ns}.reserve_reverse_collaborator('lookup','',60000) AS allowed`))[0]!.allowed).toBe(true);
    });
    await expect(pg.begin(async tx=>{await tx.unsafe(`SET LOCAL ROLE ${ns}_reader`);
      await tx.unsafe(`SELECT ${ns}.admit_youtube_request('ordinary','background','key123',60000)`);
    })).rejects.toThrow('permission denied');
  });
  it('compares schedules with JavaScript millisecond precision without exporting title text',async()=>{
    const channel=await roster();
    await pg.unsafe(`UPDATE ${ns}.stream SET scheduled_start_at='2026-09-22T12:00:00.123456Z',title='after'`);
    const result=await applyChannelSnapshot(dbi,{channelId:channel,platform:'youtube',streams:[full(undefined,{scheduledStartAt:new Date('2026-09-22T12:00:00.123Z')})]});
    expect(result.visibleChanges).toBe(0);
  });
});


describe('deadline and compatibility regressions',()=>{
  it('rejects late status application before changing lifecycle/history',async()=>{
    await roster(); await setTime('2026-09-22T12:00:10Z');
    await expect(fast()).rejects.toThrow('expired YouTube status frame');
    expect((await pg.unsafe(`SELECT status FROM ${ns}.stream`))[0]!.status).toBe('scheduled');
    expect(await pg.unsafe(`SELECT * FROM ${ns}.stream_status_history`)).toHaveLength(0);
  });
  it('returns idle fallback mode without charging, then claims the next five-minute frame',async()=>{
    await roster(); await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='fallback'`);
    await setTime('2026-09-22T12:00:30Z');
    expect(await admit('status','ordinary',frame+1)).toMatchObject({mode:'fallback',work:[]});
    expect(await pg.unsafe(`SELECT * FROM ${ns}.youtube_admission_day`)).toHaveLength(0);
    await setTime('2026-09-22T12:05:00Z');
    expect((await admit('status','ordinary',frame+10)).attempts).toBe(1);
  });
  it('rejects an expired maintenance completion',async()=>{
    await roster(); await pg.unsafe(`UPDATE ${ns}.youtube_status_control SET mode='maintenance'`);
    await pg.unsafe(`SELECT ${ns}.admit_youtube_request('ordinary','status','key123',60000,$1,true)`,[frame]);
    await setTime('2026-09-22T12:00:10Z');
    expect((await pg.unsafe(`SELECT ${ns}.complete_youtube_status_reconcile(1,$1) AS done`,[frame]))[0]!.done).toBe(false);
  });
  it('retains the existing 10000-video archive lookup bound',async()=>{
    const channel=await roster();
    const [r]=await pg.unsafe(`SELECT ${ns}.youtube_snapshot_state((SELECT jsonb_agg(jsonb_build_array(lpad(n::text,11,'0'),'archive',NULL,NULL,0,NULL,NULL,true)) FROM generate_series(1,10000)n),$1) AS state`,[channel]);
    expect(r!.state.rows).toEqual([]);
  });
});


it('admits status through the spare pool slot while two legacy polls hold link locks across HTTP',async()=>{
  await roster('aaaaaaaaaaa');await roster('bbbbbbbbbbb');
  const pool=postgres(raw!,{max:3,prepare:false,max_pipeline:0,onnotice:()=>{},connection:{search_path:ns+',public'}});
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);
  const entered=[0,1].map(()=>{let ready!:()=>void;const promise=new Promise<void>(r=>ready=r);return {ready,promise};});
  const links=await pg.unsafe(`SELECT channel_id FROM ${ns}.channel_platform_link ORDER BY channel_id`);
  const blocked=entered.map((e,i)=>pool.begin(async tx=>{
    await tx.unsafe(`SELECT 1 FROM ${ns}.channel_platform_link WHERE channel_id=$1 FOR UPDATE`,[links[i]!.channel_id]);
    e.ready();await gate;
  }));
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    await Promise.all(entered.map(e=>e.promise));
    const claim=pool.unsafe(`SELECT ${ns}.admit_youtube_request('ordinary','status','key123',60000,$1) AS permit`,[frame]);
    const result=await Promise.race([claim,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('spare slot blocked')),1500);})]);
    expect(result[0]!.permit.work).toHaveLength(2);
  } finally {clearTimeout(timer);release();await Promise.all(blocked);await pool.end();}
});
