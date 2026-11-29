import {afterEach,expect,test,vi} from 'vitest';
import {descriptor,storageConfig,readSubtitleObject,uploadVerifiedObject,verifyPrivateBucket,hashBody,readBounded,SUBTITLE_BUCKET} from '../subtitle-objects.mjs';
const body=Buffer.from('[{"s":0,"e":1000,"ja":"元","zh":"字幕"}]');
const sha=hashBody(body), meta={payloadKey:`v1/${sha}.json`,payloadSha256:sha,payloadBytes:body.length,cueCount:1};
const config={origin:'https://abcdefghijklmnopqrst.supabase.co',key:'test-secret-only-'.repeat(3)};
afterEach(()=>vi.restoreAllMocks());
test('authenticated immutable object read verifies bytes, hash and count',async()=>{
 const fetcher=vi.fn().mockResolvedValue(new Response(body));
 const result=await readSubtitleObject(meta,config,fetcher);expect(result.cues).toEqual(JSON.parse(body.toString()));
 expect(fetcher).toHaveBeenCalledOnce();const [url,opts]=fetcher.mock.calls[0]!;
 expect(url).toBe(`${config.origin}/storage/v1/object/authenticated/${SUBTITLE_BUCKET}/${meta.payloadKey}`);
 expect(opts).toMatchObject({cache:'no-store',redirect:'manual',headers:{apikey:config.key,Authorization:`Bearer ${config.key}`}});
 expect(opts.signal).toBeInstanceOf(AbortSignal);expect(JSON.stringify(result)).not.toContain(config.key);
});
test.each([{payloadKey:'../private'}, {payloadSha256:'bad'}, {payloadBytes:8388609}, {cueCount:0}])('invalid metadata rejects before HTTP: %j',async change=>{
 const fetcher=vi.fn();await expect(readSubtitleObject({...meta,...change},config,fetcher)).rejects.toThrow(/metadata/);expect(fetcher).not.toHaveBeenCalled();
});
// workerd rejects redirect:'error'; with 'manual' a 3xx is not ok and is never followed.
test.each([new Response(null,{status:302,headers:{location:'https://example.invalid/'}}),new Response('bad',{status:404}),new Response('[]'),new Response(body,{headers:{'content-length':'99999'}}),new Response(Buffer.concat([body,Buffer.from('x')]))])('missing/corrupt/oversized object fails closed',async response=>{
 await expect(readSubtitleObject(meta,config,vi.fn().mockResolvedValue(response))).rejects.toThrow(/unavailable or invalid/);
});
test('count mismatch is rejected even when hash and length match',async()=>{
 await expect(readSubtitleObject({...meta,cueCount:2},config,vi.fn().mockResolvedValue(new Response(body)))).rejects.toThrow(/unavailable or invalid/);
});
test('stream overflow cancels body without trusting content-length',async()=>{
 const cancel=vi.fn();const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(10));},cancel});
 await expect(readBounded(new Response(stream),5)).rejects.toThrow(/bound/);expect(cancel).toHaveBeenCalledOnce();
});
test('immutable upload never upserts; duplicate requires identical readable body',async()=>{
 const fetcher=vi.fn().mockResolvedValueOnce(new Response('duplicate',{status:409})).mockResolvedValueOnce(new Response(body));
 await uploadVerifiedObject(body,meta,config,fetcher);expect(fetcher).toHaveBeenCalledTimes(2);
 expect(fetcher.mock.calls[0]![1]).toMatchObject({method:'POST',redirect:'manual',headers:{'x-upsert':'false'}});
 const existing=vi.fn().mockResolvedValueOnce(new Response('exists',{status:400})).mockResolvedValueOnce(new Response(body));
 await uploadVerifiedObject(body,meta,config,existing);expect(existing).toHaveBeenCalledTimes(2);
 const redirected=vi.fn().mockResolvedValueOnce(new Response(null,{status:307,headers:{location:'https://example.invalid/'}}));
 await expect(uploadVerifiedObject(body,meta,config,redirected)).rejects.toThrow(/upload failed/);expect(redirected).toHaveBeenCalledOnce();
 const bad=vi.fn().mockResolvedValueOnce(new Response('duplicate',{status:409})).mockResolvedValueOnce(new Response('[]'));
 await expect(uploadVerifiedObject(body,meta,config,bad)).rejects.toThrow(/invalid/);
});
test('unreadable upload is never considered published',async()=>{
 const fetcher=vi.fn().mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response(null,{status:503}));
 await expect(uploadVerifiedObject(body,meta,config,fetcher)).rejects.toThrow();expect(fetcher).toHaveBeenCalledTimes(2);
});
test('public or unbounded bucket is rejected',async()=>{
 for(const b of [{id:SUBTITLE_BUCKET,public:true,file_size_limit:8388608},{id:SUBTITLE_BUCKET,public:false,file_size_limit:null}])
  await expect(verifyPrivateBucket(config,vi.fn().mockResolvedValue(new Response(JSON.stringify(b))))).rejects.toThrow(/private and bounded/);
 const ok=vi.fn().mockResolvedValue(new Response(JSON.stringify({id:SUBTITLE_BUCKET,public:false,file_size_limit:8388608})));
 await expect(verifyPrivateBucket(config,ok)).resolves.toBeUndefined();
 expect(ok.mock.calls[0]![1]).toMatchObject({cache:'no-store',redirect:'manual'});
 await expect(verifyPrivateBucket(config,vi.fn().mockResolvedValue(new Response(null,{status:302,headers:{location:'https://example.invalid/'}})))).rejects.toThrow(/unavailable/);
});
test('credentials can only target the expected HTTPS project host',()=>{
 const env={NEXT_PUBLIC_SUPABASE_URL:config.origin,SUPABASE_STORAGE_SECRET_KEY:config.key};
 expect(storageConfig(env,'abcdefghijklmnopqrst')).toEqual(config);
 for(const url of ['http://abcdefghijklmnopqrst.supabase.co','https://evil.invalid','https://abcdefghijklmnopqrst.supabase.co/path','https://user:secret@abcdefghijklmnopqrst.supabase.co'])
  expect(()=>storageConfig({...env,NEXT_PUBLIC_SUPABASE_URL:url})).toThrow();
 expect(()=>storageConfig(env,'zyxwvutsrqponmlkjihg')).toThrow();
 expect(()=>descriptor({...meta,payloadBytes:NaN})).toThrow();
});

test('opaque secret API keys are never sent as JWT bearer tokens',async()=>{
 const key='sb_secret_fixture_'.repeat(3), fetcher=vi.fn().mockResolvedValue(new Response(body));
 await readSubtitleObject(meta,{...config,key},fetcher);
 expect(fetcher.mock.calls[0]![1].headers).toEqual({apikey:key});
});
