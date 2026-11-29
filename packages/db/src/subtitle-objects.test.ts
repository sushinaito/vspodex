import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {beforeAll,beforeEach,afterAll,test,expect} from 'vitest';
const db=new PGlite();
const migration=(name:string)=>readFileSync(new URL(`../migrations/${name}`,import.meta.url),'utf8');
const expansion=migration('0090_subtitle_payload_objects.sql');
const video='abcdefghijk';
const cues=[{s:0,e:1000,ja:'原文',zh:'譯文'},{s:1000,e:2000,ja:'次の文',zh:'下一句'}];
let revision:string;
async function role<T>(name:string,work:()=>Promise<T>){await db.exec(`SET ROLE ${name}`);try{return await work();}finally{await db.exec('RESET ROLE');}}
async function state(){return {current:(await db.query<Record<string, unknown>>('SELECT * FROM subtitle_track')).rows,history:(await db.query<Record<string, unknown>>('SELECT * FROM subtitle_track_revision')).rows};}
async function offload(){await db.exec(`UPDATE subtitle_track SET
 payload_key='v1/'||encode(sha256(convert_to(cues::text,'UTF8')),'hex')||'.json',
 payload_sha256=encode(sha256(convert_to(cues::text,'UTF8')),'hex'),payload_bytes=octet_length(cues::text),cue_count=jsonb_array_length(cues),cues=NULL`);}
async function publish(payload:unknown){return role('subtitle_runner',()=>db.query("SELECT subtitle_runner_api.publish_track($1,'ja','codex/qwen3-asr',$2::jsonb)",[video,JSON.stringify(payload)]));}
async function retranslate(payload:unknown,original:unknown=cues){return role('subtitle_runner',()=>db.query<{receipt:Record<string, unknown>}>("SELECT subtitle_runner_api.retranslate_track($1,$2::uuid,$3::jsonb,$4::jsonb) AS receipt",[video,revision,JSON.stringify(payload),JSON.stringify(original)]));}
beforeAll(async()=>{
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE ROLE grok_second_pass;
 CREATE TYPE platform AS ENUM('youtube','twitch');
 CREATE TABLE channel(id uuid PRIMARY KEY,display_name text,is_active boolean,country text);
 CREATE TABLE stream(id uuid PRIMARY KEY,platform platform,platform_video_id text,channel_id uuid,title text,status text,is_hidden boolean,is_members_only boolean,has_archive boolean,actual_start_at timestamptz,actual_end_at timestamptz);
 CREATE TABLE stream_classification(stream_id uuid,stream_type text,game_canonical text);
 CREATE TABLE user_profile(id uuid PRIMARY KEY);`);
 for(const n of ['0043_subtitle_track.sql','0050_subtitle_job_status.sql','0054_subtitle_cue_feedback.sql','0059_subtitle_runner_access.sql','0061_subtitle_retranslation_cas.sql'])await db.exec(migration(n));
 await db.exec(expansion);
},30000);
beforeEach(async()=>{
 await db.exec(`TRUNCATE channel,stream,subtitle_track,subtitle_track_revision,subtitle_feedback_download_budget;
 INSERT INTO channel VALUES('11111111-1111-1111-1111-111111111111','Channel',true,'JP');
 INSERT INTO stream VALUES(gen_random_uuid(),'youtube','${video}','11111111-1111-1111-1111-111111111111','Title','ended',false,false,true,now(),now());`);
 await db.query("INSERT INTO subtitle_track(platform,platform_video_id,source_lang,model,cues) VALUES('youtube',$1,'ja','codex/qwen3-asr',$2::jsonb)",[video,JSON.stringify(cues)]);
 revision=(await db.query<{revision:string}>('SELECT revision FROM subtitle_track')).rows[0]!.revision;
});
afterAll(()=>db.close());
test('additive migration replay preserves inline content, revisions and budget',async()=>{
 const before=await state();await db.query('SELECT reserve_subtitle_feedback_download(123)');await db.exec(expansion);
 expect(await state()).toEqual(before);expect((await db.query<{bytes:number}>('SELECT bytes FROM subtitle_feedback_download_budget')).rows[0]?.bytes).toBe(123);
});
test('cannot clear inline content without complete bounded object metadata',async()=>{
 await expect(db.exec('UPDATE subtitle_track SET cues=NULL')).rejects.toThrow(/payload_check/);
 await expect(db.exec("UPDATE subtitle_track SET payload_key='https://public/object'")).rejects.toThrow(/payload_check/);
 await offload();expect((await state()).current[0]?.cues).toBeNull();
});
test('legacy publisher skips identical offloaded content without allocating revision',async()=>{
 await offload();const before=await state();await publish(cues);expect(await state()).toEqual(before);
});
test('legacy publisher copies old object metadata into retained immutable history',async()=>{
 await offload();const before=(await state()).current[0]!;await publish(cues.map(c=>({...c,zh:c.zh+'！'})));
 const after=await state();expect(after.current[0]).toMatchObject({payload_key:null,cues:cues.map(c=>({...c,zh:c.zh+'！'}))});
 expect(after.history[0]).toMatchObject({revision,cues:null,payload_key:before.payload_key,payload_sha256:before.payload_sha256,cue_count:2});
});
test('retranslation validates exact archived source before preserving non-Chinese fields',async()=>{
 await offload();const before=await state();
 await expect(retranslate(cues.map(c=>({...c,zh:c.zh+'！'})),cues.map(c=>({...c,ja:'forged'})))).rejects.toThrow(/exact archived source/);
 expect(await state()).toEqual(before);
 await retranslate(cues.map(c=>({...c,zh:c.zh+'！'})));
 expect((await state()).current[0]?.cues).toEqual(cues.map(c=>({...c,zh:c.zh+'！'})));
});
test('old three-argument retranslation fails closed for offloaded source',async()=>{
 await offload();await expect(role('subtitle_runner',()=>db.query('SELECT subtitle_runner_api.retranslate_track($1,$2::uuid,$3::jsonb)',[video,revision,JSON.stringify(cues)]))).rejects.toThrow(/exact archived source/);
});
test('uncertain retranslation recovery works when both revisions have been offloaded',async()=>{
 await offload();const output=cues.map(c=>({...c,zh:c.zh+'！'}));await retranslate(output);await offload();
 const before=await state();const result=await retranslate(output);expect(result.rows[0]?.receipt).toMatchObject({resumed:true,source_revision:revision,cue_count:2});expect(await state()).toEqual(before);
 await expect(retranslate(output,cues.map(c=>({...c,zh:'forged'})))).rejects.toThrow(/exact archived source/);
});
test('feedback reads precharge exact bytes, stop globally and reset only on UTC day change',async()=>{
 const reserve=async(n:number)=>(await db.query<{allowed:boolean}>('SELECT reserve_subtitle_feedback_download($1) AS allowed',[n])).rows[0]?.allowed;
 expect(await reserve(8388508)).toBe(true);expect(await reserve(101)).toBe(false);expect(await reserve(100)).toBe(true);expect(await reserve(2)).toBe(false);expect(await reserve(-1)).toBe(false);
 await db.exec("UPDATE subtitle_feedback_download_budget SET day=day-1");expect(await reserve(200)).toBe(true);expect((await db.query<{bytes:number}>('SELECT bytes FROM subtitle_feedback_download_budget')).rows[0]?.bytes).toBe(200);
});
test.each(['anon','authenticated','service_role','grok_second_pass','subtitle_runner'])('budget cannot be consumed or read by %s',async name=>{
 await expect(role(name,()=>db.query('SELECT reserve_subtitle_feedback_download(200)'))).rejects.toThrow(/permission denied/);
 await expect(role(name,()=>db.query('SELECT * FROM subtitle_feedback_download_budget'))).rejects.toThrow(/permission denied/);
});
test('older transaction day cannot rewind a newer budget row or erase its charges',async()=>{
 await db.exec("INSERT INTO subtitle_feedback_download_budget VALUES(true,(now() AT TIME ZONE 'UTC')::date+1,8388608)");
 const before=(await db.query('SELECT * FROM subtitle_feedback_download_budget')).rows;
 expect((await db.query<{allowed:boolean}>('SELECT reserve_subtitle_feedback_download(200) AS allowed')).rows[0]?.allowed).toBe(false);
 expect((await db.query('SELECT * FROM subtitle_feedback_download_budget')).rows).toEqual(before);
});
test('restricted publisher gains no cue/object-metadata SELECT grant',async()=>{
 await expect(role('subtitle_runner',()=>db.query('SELECT cues,payload_key FROM subtitle_track'))).rejects.toThrow(/permission denied/);
});
