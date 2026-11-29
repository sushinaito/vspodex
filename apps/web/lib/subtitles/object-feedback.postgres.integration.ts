import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import postgres from 'postgres';
import {drizzle} from 'drizzle-orm/postgres-js';
import {beforeAll,beforeEach,afterAll,test,expect,vi} from 'vitest';
const mocks=vi.hoisted(()=>({getDb:vi.fn(),readObject:vi.fn(),requireProfile:vi.fn()}));
vi.mock('@tsukimi/db',async original=>({...await original<object>(),getDb:mocks.getDb}));
vi.mock('@tsukimi/db/subtitle-objects',async original=>({...await original<object>(),storageConfig:()=>({origin:'https://fixture.invalid',key:'fixture'}),readSubtitleObject:mocks.readObject}));
vi.mock('@/lib/auth/session',()=>({getSession:vi.fn()}));
vi.mock('@/lib/actions/kernel',()=>({requireProfile:mocks.requireProfile}));
vi.mock('@/lib/security/rate-limit',()=>({consume:()=>({allowed:true})}));
import {reportSubtitleFeedbackAction} from '@/lib/actions/subtitles';
const raw=process.env.TSUKIMI_TEST_DATABASE_URL;
if(!raw || !['127.0.0.1','localhost'].includes(new URL(raw).hostname) || new URL(raw).pathname!=='/tsukimi_pr_test')throw Error('Disposable local PostgreSQL required');
const ns=`subtitle_feedback_${randomUUID().replaceAll('-','')}`;
const pg=postgres(raw,{max:2,prepare:false,connection:{search_path:ns,statement_timeout:5000},onnotice:()=>{}});
// Distinct pools model independent Vercel instances. Use the normal default
// for object-download budget calls; isolation override is tested separately.
const writers=[0,1].map(()=>postgres(raw,{max:1,prepare:false,connection:{search_path:ns,
 application_name:ns,default_transaction_isolation:'read committed',statement_timeout:5000},onnotice:()=>{}}));
const profile='22222222-2222-2222-2222-222222222222';
const revision='11111111-1111-1111-1111-111111111111',hash='a'.repeat(64);
const cues=[{s:0,e:1000,ja:'server source',zh:'server translation'}];
const input={platform:'youtube' as const,videoId:'abcdefghijk',targetLang:'zh-Hant',trackRevision:revision,cueStartMs:0,cueEndMs:1000,reason:'translation' as const};
let created=false;
beforeAll(async()=>{
 if((await pg`SELECT to_regclass('public.subtitle_feedback_download_budget') AS present`)[0]?.present)throw Error('Existing budget table');
 await pg.unsafe(`CREATE SCHEMA ${ns};
 CREATE TABLE channel(id uuid PRIMARY KEY,is_active boolean,review_status text);
 CREATE TABLE stream(id uuid,platform text,platform_video_id text,channel_id uuid,is_hidden boolean,is_members_only boolean);
 CREATE TABLE subtitle_track(platform text,platform_video_id text,target_lang text,revision uuid,source_lang text,model text,cues jsonb,payload_key text,payload_sha256 text,payload_bytes int,cue_count int);
 CREATE TABLE subtitle_track_revision (LIKE subtitle_track);
 CREATE TABLE subtitle_cue_feedback(user_id uuid,platform text,platform_video_id text,target_lang text,track_revision uuid,source_lang text,model text,cue_start_ms int,cue_end_ms int,source_text text,translated_text text,reason text,
 UNIQUE(user_id,platform,platform_video_id,target_lang,track_revision,cue_start_ms,cue_end_ms,reason));
 DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon;END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated;END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role;END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='subtitle_runner') THEN CREATE ROLE subtitle_runner;END IF;
 END $$;`);
 const migration=readFileSync(new URL('../../../../packages/db/migrations/0090_subtitle_payload_objects.sql',import.meta.url),'utf8');
 await pg.unsafe(migration.slice(migration.indexOf('CREATE TABLE IF NOT EXISTS public.subtitle_feedback_download_budget'),migration.lastIndexOf('COMMIT;')));
 mocks.getDb.mockReturnValue(drizzle(pg));created=true;
});
beforeEach(async()=>{
 await Promise.all(writers.map(client=>client`SET default_transaction_isolation='read committed'`));
 await pg.unsafe(`DROP TRIGGER IF EXISTS wait_for_race ON subtitle_cue_feedback;
 TRUNCATE channel,stream,subtitle_track,subtitle_track_revision,subtitle_cue_feedback,public.subtitle_feedback_download_budget;
 INSERT INTO channel VALUES('33333333-3333-3333-3333-333333333333',true,'approved');
 INSERT INTO stream VALUES(gen_random_uuid(),'youtube','abcdefghijk','33333333-3333-3333-3333-333333333333',false,false);`);
 await pg`INSERT INTO subtitle_track VALUES('youtube','abcdefghijk','zh-Hant',${revision}::uuid,'ja','codex/qwen3-asr',${JSON.stringify(cues)}::text::jsonb,NULL,NULL,NULL,NULL)`;
 mocks.readObject.mockReset();mocks.readObject.mockResolvedValue({cues});
 mocks.requireProfile.mockReset();mocks.requireProfile.mockResolvedValue({id:profile});
 mocks.getDb.mockReset();mocks.getDb.mockReturnValue(drizzle(pg));
});
afterAll(async()=>{await Promise.all(writers.map(client=>client.end()));if(created)await pg.unsafe(`DROP SCHEMA ${ns} CASCADE;DROP FUNCTION public.reserve_subtitle_feedback_download(integer);DROP TABLE public.subtitle_feedback_download_budget`);await pg.end();});
const offload=()=>pg`UPDATE subtitle_track SET cues=NULL,payload_key=${`v1/${hash}.json`},payload_sha256=${hash},payload_bytes=200,cue_count=1`;
const reports=()=>pg`SELECT * FROM subtitle_cue_feedback`;
test('inline reports keep the original one-statement extraction and idempotency',async()=>{
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});
 expect(await reports()).toHaveLength(1);expect((await reports())[0]).toMatchObject({source_text:'server source',translated_text:'server translation',track_revision:revision});expect(mocks.readObject).not.toHaveBeenCalled();
});
test('object reports precharge real budget and snapshot server-owned text; retry spends nothing more',async()=>{
 await offload();expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});
 expect(await reports()).toHaveLength(1);expect(mocks.readObject).toHaveBeenCalledOnce();expect((await pg`SELECT bytes FROM public.subtitle_feedback_download_budget`)[0]?.bytes).toBe(200);
});
test('a superseded object revision remains reportable without substituting current cues',async()=>{
 await offload();await pg`INSERT INTO subtitle_track_revision SELECT * FROM subtitle_track`;await pg`DELETE FROM subtitle_track`;
 await pg`INSERT INTO subtitle_track VALUES('youtube','abcdefghijk','zh-Hant',gen_random_uuid(),'ja','new-model',${JSON.stringify([{s:0,e:1000,ja:'new',zh:'new'}])}::text::jsonb,NULL,NULL,NULL,NULL)`;
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});expect((await reports())[0]).toMatchObject({model:'codex/qwen3-asr',source_text:'server source',track_revision:revision});
});
test('moderation while Storage responds prevents the final insert',async()=>{
 await offload();mocks.readObject.mockImplementation(async()=>{await pg`UPDATE stream SET is_hidden=true`;return {cues};});
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:false,error:'Subtitle line not found.'});expect(await reports()).toHaveLength(0);
});
test.each(['is_hidden','is_members_only'])('hidden/member-only %s denies before downloads',async column=>{
 await offload();await pg.unsafe(`UPDATE stream SET ${column}=true`);expect(await reportSubtitleFeedbackAction(input)).toMatchObject({ok:false});expect(mocks.readObject).not.toHaveBeenCalled();expect(await pg`SELECT * FROM public.subtitle_feedback_download_budget`).toHaveLength(0);
});
test('expired history and exhausted download allowance fail closed',async()=>{
 await offload();await pg`SELECT public.reserve_subtitle_feedback_download(8388608)`;
 expect(await reportSubtitleFeedbackAction(input)).toMatchObject({ok:false});expect(mocks.readObject).not.toHaveBeenCalled();
 await pg`DELETE FROM subtitle_track`;expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:false,error:'Subtitle line not found.'});expect(await reports()).toHaveLength(0);
});

const capError={ok:false,error:'Report limit reached for this account or video.'};
const capacityLock="SELECT pg_advisory_xact_lock(hashtextextended('subtitle_cue_feedback:capacity:v1',0))";

async function seedLastSlot(cap:'video'|'profile'|'global') {
 const count=cap==='video'?39:cap==='profile'?499:29_999;
 const user=cap==='global'?'44444444-4444-4444-4444-444444444444':profile;
 await pg`INSERT INTO subtitle_cue_feedback(user_id,platform,platform_video_id,target_lang,track_revision,cue_start_ms,cue_end_ms,reason)
 SELECT ${user}::uuid,'youtube',CASE WHEN ${cap}='video' THEN ${input.videoId} ELSE 'seed-'||n END,
 'zh-Hant',${revision}::uuid,n*1000,(n+1)*1000,'translation' FROM generate_series(1,${count}::int)n`;
 return count;
}

/** Hold inserts at a test-only barrier until BOTH backends are waiting. With
 * the old CTE, both snapshots see the empty slot; with the guard, the second
 * backend waits before taking its count snapshot. No timing-based sleep race.
 */
async function raceReports(identical=false) {
 await pg.unsafe(`CREATE OR REPLACE FUNCTION wait_for_report_race() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN PERFORM pg_advisory_xact_lock(1857324,7394); RETURN NEW; END $$;
 CREATE TRIGGER wait_for_race BEFORE INSERT ON subtitle_cue_feedback FOR EACH ROW EXECUTE FUNCTION wait_for_report_race()`);
 // Exclude connection/bootstrap scheduling from the lock-overlap window.
 // The production 500ms lock deadline remains unchanged and is checked below.
 await Promise.all(writers.map(client=>client`SELECT 1`));
 let pending: ReturnType<typeof reportSubtitleFeedbackAction>[]=[];
 let settled=0;
 const completions: unknown[]=[];
 try {
  await pg.begin(async gate=>{
   await gate`SELECT pg_advisory_xact_lock(1857324,7394)`;
   mocks.getDb.mockReturnValueOnce(drizzle(writers[0]!)).mockReturnValueOnce(drizzle(writers[1]!));
   pending=[reportSubtitleFeedbackAction(input),reportSubtitleFeedbackAction({...input,reason:identical?'translation':'timing'})]
    .map(async action=>{try{const result=await action;completions.push(result);return result;}finally{settled++;}});
   // Observe unexpected rejections immediately; rethrow them after draining.
   for(const action of pending)void action.catch(()=>{});
   // Observe the actual backends instead of assuming 30*5ms is sufficient
   // on a shared CI runner. Fail promptly if an action finishes before overlap.
   const deadline=performance.now()+2_000;
   let activity: {state:string;wait_event:string|null}[]=[];
   while(performance.now()<deadline) {
    activity=await pg<{state:string;wait_event:string|null}[]>`SELECT state,wait_event FROM pg_stat_activity WHERE application_name=${ns}`;
    if(activity.filter(row=>row.wait_event==='advisory').length===2)return;
    if(settled>0)break;
    await new Promise(resolve=>setTimeout(resolve,5));
   }
   throw Error(`Report race did not overlap: settled=${settled}, completions=${JSON.stringify(completions)}, backends=${JSON.stringify(activity)}`);
  });
 } finally {
  // pg.begin releases the test gate even on assertion/timeout. Drain both
  // actions before the next fixture can truncate tables or reset mocks.
  await Promise.allSettled(pending);
 }
 if(pending.length!==2)throw Error('Report race did not start');
 return Promise.all(pending);
}

test.each(['video','profile','global'] as const)('inline reports enforce the final %s slot across connections',async cap=>{
 // No separate budget write here: a non-default session isolation directly
 // checks that the report guard takes its count snapshot after acquiring it.
 await Promise.all(writers.map(client=>client`SET default_transaction_isolation='repeatable read'`));
 const count=await seedLastSlot(cap);
 if(cap==='global')mocks.requireProfile.mockResolvedValueOnce({id:profile}).mockResolvedValueOnce({id:'55555555-5555-5555-5555-555555555555'});
 const outcomes=await raceReports();
 expect(outcomes.filter(row=>row.ok)).toHaveLength(1);expect(outcomes).toContainEqual(capError);
 expect((await pg`SELECT count(*)::int AS n FROM subtitle_cue_feedback`)[0]?.n).toBe(count+1);
});

test.each(['video','profile','global'] as const)('object reports recheck the final %s slot after downloading',async cap=>{
 const count=await seedLastSlot(cap);await offload();
 if(cap==='global')mocks.requireProfile.mockResolvedValueOnce({id:profile}).mockResolvedValueOnce({id:'55555555-5555-5555-5555-555555555555'});
 const outcomes=await raceReports();
 expect(outcomes.filter(row=>row.ok)).toHaveLength(1);expect(outcomes).toContainEqual(capError);
 expect((await pg`SELECT count(*)::int AS n FROM subtitle_cue_feedback`)[0]?.n).toBe(count+1);
});

test.each([false,true])('identical concurrent reports stay successful at capacity, object=%s',async object=>{
 await seedLastSlot('video');if(object)await offload();
 expect(await raceReports(true)).toEqual([{ok:true},{ok:true}]);
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});
 expect((await pg`SELECT count(*)::int AS n FROM subtitle_cue_feedback`)[0]?.n).toBe(40);
});

test('Storage HTTP does not retain the global capacity lock or an open report transaction',async()=>{
 await offload();
 mocks.readObject.mockImplementation(async()=>{
  const rows=await writers[0]!.begin(tx=>tx`SELECT pg_try_advisory_xact_lock(hashtextextended('subtitle_cue_feedback:capacity:v1',0)) AS acquired`);
  expect(rows[0]?.acquired).toBe(true);
  return {cues};
 });
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});
});

test('bounded lock contention returns a retryable error and later reuse succeeds',async()=>{
 await pg.begin(async gate=>{
  await gate.unsafe(capacityLock);
  mocks.getDb.mockReturnValueOnce(drizzle(writers[0]!));
  expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'});
 });
 expect(await reports()).toHaveLength(0);
 expect(await reportSubtitleFeedbackAction(input)).toEqual({ok:true});
 expect(await reports()).toHaveLength(1);
});
