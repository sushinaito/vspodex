import postgres from 'postgres';
import {afterAll,beforeAll,beforeEach,expect,test} from 'vitest';
// Explicit maintenance module has no side effects when imported.
// @ts-expect-error JavaScript maintenance API is exercised against the real database.
import {exportRecords,mutateRecord,validateRecords,verifyHostedReader} from '../../../scripts/ops/subtitle-payload-migrate.mjs';
import {hashBody} from '../subtitle-objects.mjs';
const raw=process.env.TSUKIMI_TEST_DATABASE_URL;
if(!raw || !['127.0.0.1','localhost'].includes(new URL(raw).hostname) || new URL(raw).pathname!=='/tsukimi_pr_test')throw Error('Disposable local PostgreSQL required');
const pg=postgres(raw,{max:1,prepare:false,onnotice:()=>{}}),peer=postgres(raw,{max:1,prepare:false,onnotice:()=>{}});
let created=false;
const cue=[{s:0,e:1000,ja:'原文',zh:'字幕'}];
const revision='11111111-1111-1111-1111-111111111111';
let record:{platform:string;video:string;target:string;source:string;model:string;revision:string;rowHash:string;body:string;payloadKey:string;payloadSha256:string;payloadBytes:number;cueCount:number};
beforeAll(async()=>{
 if((await pg`SELECT to_regclass('public.subtitle_track') AS present`)[0]!.present)throw Error('Existing subtitle table');
 await pg.unsafe(`CREATE TABLE public.subtitle_track(platform text,platform_video_id text,target_lang text,source_lang text,model text,
  revision uuid,cues jsonb,updated_at timestamptz DEFAULT now(),payload_key text,payload_sha256 text,payload_bytes int,cue_count int,
  PRIMARY KEY(platform,platform_video_id,target_lang));
 CREATE TABLE public.subtitle_track_revision (LIKE public.subtitle_track);
 ALTER TABLE public.subtitle_track_revision RENAME COLUMN updated_at TO superseded_at;`);created=true;
});
beforeEach(async()=>{
 await pg`TRUNCATE public.subtitle_track,public.subtitle_track_revision`;
 await pg`INSERT INTO public.subtitle_track(platform,platform_video_id,target_lang,source_lang,model,revision,cues)
 VALUES('youtube','abcdefghijk','zh-Hant','ja','codex/qwen3-asr',${revision}::uuid,${pg.json(cue)})`;
 const text=await exportRecords(pg);record=validateRecords(text,{version:1,project:'local-test',database:'tsukimi_pr_test',bytes:Buffer.byteLength(text),rows:1,sha256:hashBody(text)},'local-test','tsukimi_pr_test')[0];
});
afterAll(async()=>{await peer.end();if(created)await pg`DROP TABLE public.subtitle_track_revision,public.subtitle_track`;await pg.end();});
const row=async()=>(await pg`SELECT * FROM public.subtitle_track`)[0];
test('real archive, register, clear and restore preserve exact revision and normal fields',async()=>{
 const before=await row();await mutateRecord(pg,record,'register');expect((await row())?.cues).toEqual(cue);
 expect(await mutateRecord(pg,record,'register')).toMatchObject({already:true});
 await mutateRecord(pg,record,'clear');expect((await row())?.cues).toBeNull();expect((await row())?.revision).toBe(revision);
 expect(await mutateRecord(pg,record,'clear')).toMatchObject({already:true});
 await mutateRecord(pg,record,'restore');expect(await row()).toEqual(before);
 expect(await mutateRecord(pg,record,'restore')).toMatchObject({already:true});
});
test('concurrent publication or raw changes reject stale metadata without altering replacement',async()=>{
 await pg`UPDATE public.subtitle_track SET revision=gen_random_uuid(),cues='[]'::jsonb`;
 const before=await row();await expect(mutateRecord(pg,record,'register')).rejects.toThrow(/changed/);expect(await row()).toEqual(before);
});
test('same revision with changed normal metadata is not overwritten',async()=>{
 await pg`UPDATE public.subtitle_track SET model='changed'`;const before=await row();await expect(mutateRecord(pg,record,'register')).rejects.toThrow(/changed/);expect(await row()).toEqual(before);
});
test('missing or mismatched object pointer cannot clear original cues',async()=>{
 await expect(mutateRecord(pg,record,'clear')).rejects.toThrow(/pointer/);expect((await row())?.cues).toEqual(cue);
 await pg`UPDATE public.subtitle_track SET payload_key='wrong'`;
 await expect(mutateRecord(pg,record,'clear')).rejects.toThrow(/changed/);expect((await row())?.cues).toEqual(cue);
});
test('busy row fails promptly and rolls back without stranding connection',async()=>{
 await peer.begin(async tx=>{
  await tx`SELECT * FROM public.subtitle_track FOR UPDATE`;
  await expect(mutateRecord(pg,record,'register')).rejects.toMatchObject({code:'55P03'});
 });
 expect((await row())?.payload_key).toBeNull();await mutateRecord(pg,record,'register');expect((await row())?.payload_key).toBe(record.payloadKey);
});
test('postcondition failure rolls back side effects',async()=>{
 await pg.unsafe(`CREATE FUNCTION public.subtitle_test_mutate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.model='bad';RETURN NEW;END $$;
 CREATE TRIGGER subtitle_test_mutate BEFORE UPDATE ON public.subtitle_track FOR EACH ROW EXECUTE FUNCTION public.subtitle_test_mutate()`);
 try{await expect(mutateRecord(pg,record,'register')).rejects.toThrow(/postcondition/);expect((await row())?.model).toBe('codex/qwen3-asr');expect((await row())?.payload_key).toBeNull();}
 finally{await pg.unsafe('DROP TRIGGER subtitle_test_mutate ON public.subtitle_track;DROP FUNCTION public.subtitle_test_mutate()');}
});
test('hosted proof rejects fallback, changed content and wrong revision',async()=>{
 const payload={revision,sourceLang:record.source,targetLang:record.target,model:record.model,cues:cue};
 const secret='local-test-proof-secret';
 const response=(url:URL,value:unknown,source='object')=>new Response(JSON.stringify(value),{headers:{'x-subtitle-source':source,'x-subtitle-payload-sha256':record.payloadSha256,'x-subtitle-verification':url.searchParams.get('storage_verification')!,'cache-control':'private, no-store'}});
 await expect(verifyHostedReader(record,'https://fixture.vercel.app',async(url:URL)=>response(url,payload),secret)).resolves.toBeUndefined();
 for(const value of [{...payload,revision:'bad'},{...payload,cues:[]}])await expect(verifyHostedReader(record,'https://fixture.vercel.app',async(url:URL)=>response(url,value),secret)).rejects.toThrow(/mismatch/);
 await expect(verifyHostedReader(record,'https://fixture.vercel.app',async(url:URL)=>response(url,payload,'inline-fallback'),secret)).rejects.toThrow(/not verified/);
 let previousHeaders:Headers|undefined;
 await verifyHostedReader(record,'https://fixture.vercel.app',async(url:URL)=>{const r=response(url,payload);previousHeaders=new Headers(r.headers);return r;},secret);
 // First proof succeeded but an independent clear transaction could fail. A
 // later attempt must not accept that proof after Storage becomes unavailable.
 await expect(verifyHostedReader(record,'https://fixture.vercel.app',async()=>new Response(JSON.stringify(payload),{headers:previousHeaders}),secret)).rejects.toThrow(/not verified/);
 for(const header of [{'x-vercel-cache':'HIT'},{'x-vercel-cache':'STALE'},{age:'86400'}]) {
  await expect(verifyHostedReader(record,'https://fixture.vercel.app',async(url:URL)=>{const r=response(url,payload);for(const [k,v] of Object.entries(header))r.headers.set(k,v!);return r;},secret)).rejects.toThrow(/not verified/);
 }

});

test('rollback restores a migrated revision that publication moved into history without touching new current',async()=>{
 await mutateRecord(pg,record,'register');await mutateRecord(pg,record,'clear');
 await pg`INSERT INTO public.subtitle_track_revision SELECT * FROM public.subtitle_track`;
 await pg`UPDATE public.subtitle_track SET revision=gen_random_uuid(),cues='[]'::jsonb,payload_key=NULL,payload_sha256=NULL,payload_bytes=NULL,cue_count=NULL`;
 const current=await row();await mutateRecord(pg,record,'restore');expect(await row()).toEqual(current);
 expect((await pg`SELECT * FROM public.subtitle_track_revision`)[0]).toMatchObject({revision,cues:cue,payload_key:null});
});
