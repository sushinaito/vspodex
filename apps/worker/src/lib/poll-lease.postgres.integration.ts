import {readFileSync} from 'node:fs';
import postgres from 'postgres';
import {beforeAll,beforeEach,afterAll,test,expect,vi} from 'vitest';
import {createDb,sql,withQueryDeadline} from '@tsukimi/db';
import {admitLegacyPoll,claimPoll,applyOwnedPoll,pollTransaction} from './poll-lease';
const stubs=vi.hoisted(()=>({getDb:vi.fn(),fetch:vi.fn(),apply:vi.fn()}));
vi.mock('./db',()=>({db:stubs.getDb}));
vi.mock('@tsukimi/platform',async original=>({...await original<object>(),youtubeAdapter:{fetchChannelSnapshot:stubs.fetch},twitchAdapter:{fetchChannelSnapshot:stubs.fetch}}));
vi.mock('@tsukimi/db',async original=>({...await original<object>(),applyChannelSnapshot:stubs.apply}));
import {pollOneChannel} from '../cli/poll';
import {recordQuotaFireAndForget,drainQuotaAccounting,QUOTA_ACCOUNTING_DRAIN_MS} from './quota';
import {youtubeQuotaDay,YouTubeAdapter} from '@tsukimi/platform';
const url=process.env.TSUKIMI_TEST_DATABASE_URL;
if(!url || !['127.0.0.1','localhost'].includes(new URL(url).hostname) || new URL(url).pathname!=='/tsukimi_pr_test')throw Error('Disposable PostgreSQL required');
const admin=postgres(url,{max:1,prepare:false,onnotice:()=>{}}),dbi=createDb(url,{max:1}),peer=createDb(url,{max:1});
const row={link_id:'11111111-1111-1111-1111-111111111111',channel_id:'22222222-2222-2222-2222-222222222222',platform:'youtube' as const,platform_channel_id:'fixture',last_polled_at:null,poll_interval_seconds:300};
let created=false;
beforeAll(async()=>{
 if((await admin`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`)[0]!.n)throw Error('Refusing existing public tables');
 await admin.unsafe(`CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status text,banner_url text,avatar_url text,media_refreshed_at timestamptz,updated_at timestamptz);
 CREATE TABLE channel_platform_link(id uuid PRIMARY KEY,channel_id uuid REFERENCES channel(id),platform text,platform_channel_id text,
 last_polled_at timestamptz,last_successful_poll_at timestamptz,poll_interval_seconds integer);
 CREATE TABLE poll_fixture_writes(value integer);
 CREATE TABLE youtube_quota_usage(usage_date date,api_key_suffix text,units_used integer,calls_count integer,updated_at timestamptz,
 PRIMARY KEY(usage_date,api_key_suffix));`);created=true;
 await admin.unsafe(readFileSync(new URL('../../../../packages/db/migrations/0092_channel_poll_leases.sql',import.meta.url),'utf8'));
 await admin.unsafe(`CREATE TABLE youtube_status_control(id boolean PRIMARY KEY,mode text);
 INSERT INTO youtube_status_control VALUES(true,'legacy');`);
 const lockFunction=readFileSync(new URL('../../../../packages/db/migrations/0098_snapshot_writer_locking.sql',import.meta.url),'utf8')
   .match(/CREATE OR REPLACE FUNCTION public.lock_channel_snapshot[\s\S]*?END \$\$;/)![0];
 await admin.unsafe(lockFunction);
 // This suite isolates lease/media serialization with empty stream snapshots.
 // Real lifecycle state, locks and races are covered in the DB integration suite.
 await admin.unsafe(`CREATE FUNCTION youtube_snapshot_state_v2(jsonb,uuid) RETURNS jsonb LANGUAGE sql
 AS $$ SELECT '{"active":false,"rows":[]}'::jsonb $$;`);
 stubs.getDb.mockReturnValue(dbi);
});
beforeEach(async()=>{
 await admin.unsafe('TRUNCATE channel_platform_link,channel,poll_fixture_writes,youtube_quota_usage');
 await admin`INSERT INTO channel(id,is_active,review_status) VALUES(${row.channel_id},true,'approved')`;
 await admin`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds) VALUES(${row.link_id},${row.channel_id},'youtube','fixture',300)`;
 vi.stubEnv('POLL_LEASES_ENABLED','1');stubs.fetch.mockReset();stubs.apply.mockReset();
 stubs.fetch.mockResolvedValue({channel:{},streams:[]});stubs.apply.mockResolvedValue({liveCount:0,scheduledCount:0,imminentScheduledCount:0,inserted:0,updated:0,transitions:0,visibleChanges:0});
});
afterAll(async()=>{vi.unstubAllEnvs();await drainQuotaAccounting();await dbi.$client.end({timeout:1});await peer.$client.end({timeout:1});if(created)await admin.unsafe('DROP FUNCTION youtube_snapshot_state_v2(jsonb,uuid),lock_channel_snapshot(uuid,text); DROP TABLE youtube_status_control, channel_platform_link,channel,poll_fixture_writes,youtube_quota_usage');await admin.end();});
const current=async()=>(await admin`SELECT * FROM channel_platform_link`)[0]!;
for(const mode of ['0','1'])test(`successful provider quota survives shutdown with leases=${mode}`,async()=>{
 vi.stubEnv('POLL_LEASES_ENABLED',mode);
 const day=youtubeQuotaDay();
 await admin`INSERT INTO youtube_quota_usage VALUES(${day},'fixkey',0,0,now())`;
 let locked!:()=>void,release!:()=>void,nextRequest!:()=>void;
 const lockedGate=new Promise<void>(r=>locked=r),releaseGate=new Promise<void>(r=>release=r);
 const nextGate=new Promise<void>(r=>nextRequest=r);
 const blocker=peer.transaction(async tx=>{
  await tx.execute(sql`SELECT 1 FROM youtube_quota_usage FOR UPDATE`);locked();await releaseGate;
 });
 await lockedGate;
 let requests=0;
 const http=vi.fn(async(_url:unknown,init?:RequestInit)=>{
  requests++;
  if(requests===1)return new Response('{"items":[{"id":"fixture","contentDetails":{"relatedPlaylists":{"uploads":"UUfixture"}}}]}',{status:200});
  nextRequest();
  return new Promise<Response>((_resolve,reject)=>init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true}));
 });
 const adapter=new YouTubeAdapter({apiKeys:['test-fixkey'],fetch:http as typeof fetch,onQuotaSpent:recordQuotaFireAndForget});
 stubs.fetch.mockImplementation(adapter.fetchChannelSnapshot.bind(adapter));
 const controller=new AbortController();
 const poll=pollOneChannel(row,controller.signal);
 try{
  await nextGate;controller.abort();expect((await poll).outcome).toBe('locked');
  const drain=drainQuotaAccounting();release();await blocker;await drain;
  expect(await admin`SELECT units_used,calls_count FROM youtube_quota_usage`).toEqual([{units_used:1,calls_count:1}]);
  expect(requests).toBe(2);expect(stubs.apply).not.toHaveBeenCalled();
  expect(await current()).toMatchObject({last_polled_at:null,last_successful_poll_at:null});
  expect(await admin`SELECT * FROM poll_fixture_writes`).toHaveLength(0);
 }finally{controller.abort();release();await blocker;await poll;await drainQuotaAccounting();}
});

test('blocked quota accounting and shutdown drain expire without retry or stuck pool',async()=>{
 await admin`INSERT INTO youtube_quota_usage VALUES(${youtubeQuotaDay()},'fixkey',0,0,now())`;
 let locked!:()=>void,release!:()=>void;
 const lockedGate=new Promise<void>(r=>locked=r),releaseGate=new Promise<void>(r=>release=r);
 const blocker=peer.transaction(async tx=>{await tx.execute(sql`SELECT 1 FROM youtube_quota_usage FOR UPDATE`);locked();await releaseGate;});
 await lockedGate;
 try{
  const start=Date.now();recordQuotaFireAndForget(1,'channels.list','fixkey');await drainQuotaAccounting();
  expect(Date.now()-start).toBeLessThan(QUOTA_ACCOUNTING_DRAIN_MS+1500);
  // Keep the row blocker held until cancellation has released the sole pool slot.
  expect(await withQueryDeadline(1000,()=>dbi.execute(sql`SELECT 1 AS ready`))).toMatchObject([{ready:1}]);
  release();await blocker;
  expect(await admin`SELECT units_used,calls_count FROM youtube_quota_usage`).toEqual([{units_used:0,calls_count:0}]);
 }finally{release();await blocker;await drainQuotaAccounting();}
});
test('provider wait holds no transaction or pool slot; concurrent worker cannot double claim',async()=>{
 let started!:()=>void,resolve!:(value:unknown)=>void;
 const fetched=new Promise<void>(r=>started=r);stubs.fetch.mockImplementation(()=>{started();return new Promise(r=>resolve=r);});
 const poll=pollOneChannel(row);await fetched;
 // max:1 means this query cannot complete while a transaction owns the pool.
 await expect(dbi.execute(sql`SELECT 1 AS ready`)).resolves.toMatchObject([{ready:1}]);
 expect(await claimPoll(peer,row)).toBeNull();expect((await current()).poll_lease_owner).toBeTruthy();
 resolve({channel:{},streams:[]});expect((await poll).outcome).toBe('success');
 expect(await current()).toMatchObject({poll_lease_owner:null,poll_lease_expires_at:null});
 expect((await current()).last_successful_poll_at).toBeInstanceOf(Date);
});
test('expired worker cannot apply, clear or overwrite a replacement claim',async()=>{
 const first=await claimPoll(dbi,row);await admin`UPDATE channel_platform_link SET poll_lease_expires_at=clock_timestamp()-interval '1 second'`;
 const next=await claimPoll(peer,row);expect(next).not.toBe(first);
 const work=vi.fn();expect(await applyOwnedPoll(dbi,row,first!,work)).toBeNull();expect(work).not.toHaveBeenCalled();expect((await current()).poll_lease_owner).toBe(next);
 expect(await applyOwnedPoll(peer,row,next!,async()=>42)).toBe(42);expect((await current()).poll_lease_owner).toBeNull();
});
test('expiry during application rolls back all snapshot writes',async()=>{
 const owner=await claimPoll(dbi,row);
 await admin`UPDATE channel_platform_link SET poll_lease_expires_at=clock_timestamp()+interval '250 milliseconds'`;
 await expect(applyOwnedPoll(dbi,row,owner!,async tx=>{
  await tx.execute(sql`INSERT INTO poll_fixture_writes VALUES(1)`);await tx.execute(sql`SELECT pg_sleep(0.3)`);return true;
 })).rejects.toThrow(/ownership expired/);
 expect(await admin`SELECT * FROM poll_fixture_writes`).toHaveLength(0);expect((await current()).poll_lease_owner).toBe(owner);
});
test('identity or approval changes reject application without clearing the claim',async()=>{
 const owner=await claimPoll(dbi,row);await admin`UPDATE channel SET review_status='rejected'`;
 const work=vi.fn();expect(await applyOwnedPoll(dbi,row,owner!,work)).toBeNull();expect(work).not.toHaveBeenCalled();
 await admin`UPDATE channel SET review_status='approved'`;await admin`UPDATE channel_platform_link SET platform_channel_id='replacement'`;
 expect(await applyOwnedPoll(dbi,row,owner!,work)).toBeNull();expect((await current()).poll_lease_owner).toBe(owner);
});
test('compatible legacy advisory transaction and leased workers exclude each other',async()=>{
 await peer.transaction(async tx=>{expect(await admitLegacyPoll(tx,row)).toBe(true);expect(await claimPoll(dbi,row)).toBeNull();});
 expect(await claimPoll(dbi,row)).toBeTruthy();expect(await peer.transaction(tx=>admitLegacyPoll(tx,row))).toBe(false);
});
test('previously selected stale batch row cannot reclaim a recently polled link',async()=>{
 await admin`UPDATE channel_platform_link SET last_polled_at=clock_timestamp()`;
 expect(await claimPoll(dbi,row)).toBeNull();expect(await peer.transaction(tx=>admitLegacyPoll(tx,row))).toBe(false);
});
test('provider failure advances attempted timestamp only and releases ownership',async()=>{
 stubs.fetch.mockRejectedValue(Error('fixture provider failure'));
 expect((await pollOneChannel(row)).outcome).toBe('adapter_failed');expect(stubs.apply).not.toHaveBeenCalled();
 const after=await current();expect(after.last_polled_at).toBeInstanceOf(Date);expect(after.last_successful_poll_at).toBeNull();expect(after.poll_lease_owner).toBeNull();
});
test('shutdown aborts HTTP and leaves a bounded expiring lease without snapshots',async()=>{
 let started!:()=>void;const fetched=new Promise<void>(r=>started=r),controller=new AbortController();
 stubs.fetch.mockImplementation((_id,_last,{signal}:{signal:AbortSignal})=>{started();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));});
 const promise=pollOneChannel(row,controller.signal);await fetched;controller.abort();expect((await promise).outcome).toBe('locked');
 expect(stubs.apply).not.toHaveBeenCalled();expect((await current()).last_polled_at).toBeNull();expect((await current()).poll_lease_owner).toBeTruthy();
});
test('actual transaction-local deadlines restore when the transaction ends',async()=>{
 const before=await dbi.execute(sql`SHOW statement_timeout`);
 const values=await pollTransaction(dbi,tx=>tx.execute(sql`SELECT current_setting('statement_timeout') AS statement,current_setting('lock_timeout') AS lock,current_setting('idle_in_transaction_session_timeout') AS idle`));
 expect(values[0]).toEqual({statement:'8s',lock:'500ms',idle:'10s'});expect(await dbi.execute(sql`SHOW statement_timeout`)).toEqual(before);
});

test('legacy admission sees a lease committed after its lock-statement snapshot',async()=>{
 // A test-only shadow function establishes the real statement snapshot, then
 // pauses before acquiring the production advisory key. No implementation SQL
 // is replaced: the real helper is called with an isolated search_path.
 await admin.unsafe(`CREATE SCHEMA poll_gate;
 CREATE FUNCTION poll_gate.pg_try_advisory_xact_lock(integer,integer) RETURNS boolean LANGUAGE plpgsql AS $$
 BEGIN PERFORM pg_catalog.pg_advisory_xact_lock(19842,123);
 RETURN pg_catalog.pg_try_advisory_xact_lock($1,$2); END $$;`);
 await admin`SELECT pg_advisory_lock(19842,123)`;
 try {
  const admission=dbi.transaction(async tx=>{
   await tx.execute(sql`SET LOCAL search_path=poll_gate,pg_catalog,public`);
   return admitLegacyPoll(tx,row);
  });
  let waiting=false;
  for(let i=0;i<100;i++){
   const [state]=await admin`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=19842 AND objid=123 AND NOT granted) AS waiting`;
   if(state!.waiting){waiting=true;break;}
   await new Promise(r=>setTimeout(r,10));
  }
  expect(waiting).toBe(true);
  expect(await claimPoll(peer,row)).toBeTruthy();
  await admin`SELECT pg_advisory_unlock(19842,123)`;
  expect(await admission).toBe(false);
 } finally {await admin`SELECT pg_advisory_unlock(19842,123)`;await admin.unsafe('DROP SCHEMA poll_gate CASCADE');}
});

test('two platform applications serialize before real daily channel media writes',async()=>{
 const other={...row,link_id:'33333333-3333-3333-3333-333333333333',platform:'twitch' as const,platform_channel_id:'other'};
 await admin`INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,poll_interval_seconds) VALUES(${other.link_id},${row.channel_id},'twitch','other',300)`;
 const first=await claimPoll(dbi,row),second=await claimPoll(peer,other);
 const {applyChannelSnapshot:realApply}=await vi.importActual<typeof import('@tsukimi/db')>('@tsukimi/db');
 let entered!:()=>void,release!:()=>void;const enteredPromise=new Promise<void>(r=>entered=r),hold=new Promise<void>(r=>release=r);
 const a=applyOwnedPoll(dbi,row,first!,async tx=>{entered();await hold;return realApply(tx,{channelId:row.channel_id,platform:'youtube',channelMeta:{bannerUrl:'https://example.com/first.jpg'},streams:[],skipOrphanReconciliation:true});});
 await enteredPromise;
 let secondEntered=false;
 const b=applyOwnedPoll(peer,other,second!,async tx=>{secondEntered=true;return realApply(tx,{channelId:row.channel_id,platform:'twitch',channelMeta:{bannerUrl:'https://example.com/second.jpg'},streams:[],skipOrphanReconciliation:true});});
 await new Promise(r=>setTimeout(r,40));
 const enteredBeforeRelease=secondEntered;release();
 await expect(Promise.all([a,b])).resolves.toHaveLength(2);expect(enteredBeforeRelease).toBe(false);
 expect((await admin`SELECT banner_url,media_refreshed_at FROM channel`)[0]).toMatchObject({banner_url:'https://example.com/first.jpg',media_refreshed_at:expect.any(Date)});
 expect((await admin`SELECT count(*)::int AS n FROM channel_platform_link WHERE poll_lease_owner IS NOT NULL`)[0]!.n).toBe(0);
});

test('default-OFF shutdown preserves the due timestamp and never ingests',async()=>{
 vi.stubEnv('POLL_LEASES_ENABLED','0');
 let started!:()=>void;const fetched=new Promise<void>(r=>started=r),controller=new AbortController();
 stubs.fetch.mockImplementation((_id,_last,{signal}:{signal:AbortSignal})=>{started();return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));});
 const promise=pollOneChannel(row,controller.signal);await fetched;controller.abort();expect((await promise).outcome).toBe('locked');
 expect(stubs.apply).not.toHaveBeenCalled();expect((await current()).last_polled_at).toBeNull();expect((await current()).last_successful_poll_at).toBeNull();
});

test.each(['0','1'])('shutdown during SQL application rolls back snapshot writes in mode %s',async mode=>{
 vi.stubEnv('POLL_LEASES_ENABLED',mode);const controller=new AbortController();
 stubs.apply.mockImplementation(async tx=>{await tx.execute(sql`INSERT INTO poll_fixture_writes VALUES(9)`);controller.abort();await tx.execute(sql`SELECT 1`);throw Error('aborted query unexpectedly ran');});
 expect((await pollOneChannel(row,controller.signal)).outcome).toBe('locked');
 expect(await admin`SELECT * FROM poll_fixture_writes`).toHaveLength(0);expect((await current()).last_polled_at).toBeNull();
});

test('transient metadata lock timeout does not consume the ordinary polling interval',async()=>{
 stubs.apply.mockImplementation(async tx=>{await tx.execute(sql`INSERT INTO poll_fixture_writes VALUES(1)`);throw Object.assign(Error('lock timeout'),{code:'55P03'});});
 expect((await pollOneChannel(row)).outcome).toBe('write_failed');expect((await current()).last_polled_at).toBeNull();
 expect(await admin`SELECT * FROM poll_fixture_writes`).toHaveLength(0);expect((await current()).poll_lease_owner).toBeTruthy();
});
