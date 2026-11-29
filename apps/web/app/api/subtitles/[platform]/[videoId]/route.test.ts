import { createHash } from 'node:crypto';
import {verificationSignature} from '@tsukimi/db/subtitle-objects';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  readObject: vi.fn(),
  results: [] as unknown[][],
}));

vi.mock('@tsukimi/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tsukimi/db')>();
  return {
    ...actual,
    getDb: () => ({
      select: mocks.select,
    }),
  };
});

const cf = vi.hoisted(() => ({ context: null as null | { env: Record<string, unknown>; ctx: { waitUntil: (p: Promise<unknown>) => void } } }));
vi.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: () => { if (!cf.context) throw new Error('no Cloudflare context'); return cf.context; } }));

vi.mock('@tsukimi/db/subtitle-objects',async original=>({...await original<typeof import('@tsukimi/db/subtitle-objects')>(),readSubtitleObject:mocks.readObject}));

import { GET } from './route';

function selectChain() {
  const chain = {
    from: vi.fn(),
    innerJoin: vi.fn(),
    where: vi.fn(),
    limit: vi.fn(),
  };
  chain.from.mockReturnValue(chain);
  chain.innerJoin.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.limit.mockImplementation(async () => mocks.results.shift() ?? []);
  return chain;
}

describe('GET /api/subtitles/[platform]/[videoId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.results.length = 0;
    mocks.select.mockImplementation(() => selectChain());
  });

  it('returns the immutable revision with the week-cached cue payload', async () => {
    const revision = '8d5247c1-97a6-4488-b36e-c40c1cf2bb40';
    mocks.results.push(
      [{ id: 'stream-id' }],
      [
        {
          revision,
          sourceLang: 'ja',
          targetLang: 'zh-Hant',
          model: 'codex/qwen3-asr',
          cues: [{ s: 1, e: 2, ja: 'a', zh: '甲' }],
        },
      ],
    );

    const response = await GET(
      new NextRequest('https://tsubaki.example/api/subtitles/youtube/abcdefghijk'),
      { params: Promise.resolve({ platform: 'youtube', videoId: 'abcdefghijk' }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=604800, stale-while-revalidate=86400',
    );
    await expect(response.json()).resolves.toEqual({
      videoId: 'abcdefghijk',
      revision,
      sourceLang: 'ja',
      targetLang: 'zh-Hant',
      model: 'codex/qwen3-asr',
      cues: [{ s: 1, e: 2, ja: 'a', zh: '甲' }],
    });
    expect(mocks.select).toHaveBeenCalledTimes(2);
  });

  // The solo lane's streams are stamped 'waiting' so the /subtitles queue can
  // list them; the watch page must not show a pending pill for a stream that
  // may never fit the plan, so that stage reads as no job at all.
  const status = async (stage: string) => {
    mocks.results.push([{ id: 'stream-id' }], [], [{ stage, pct: null, updatedAt: new Date() }]);
    const response = await GET(
      new NextRequest('https://tsubaki.example/api/subtitles/youtube/abcdefghijk'),
      { params: Promise.resolve({ platform: 'youtube', videoId: 'abcdefghijk' }) },
    );
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  };
  it('a queued job shows as pending', async () => {
    const queued = await status('queued');
    expect(queued.status).toBe(200);
    expect(queued.body).toEqual({ videoId: 'abcdefghijk', status: 'pending', stage: 'queued', pct: null });
    expect(queued.cache).toBe('public, max-age=0, s-maxage=60');
  });
  it('a solo stream waiting for capacity shows no pill', async () => {
    const waiting = await status('waiting');
    expect(waiting.status).toBe(200);
    expect(waiting.body).toEqual({ videoId: 'abcdefghijk', status: 'none' });
    expect(waiting.cache).toBe('public, max-age=0, s-maxage=300');
  });
});

const hash='a'.repeat(64);
const objectRow={revision:'8d5247c1-97a6-4488-b36e-c40c1cf2bb40',sourceLang:'ja',targetLang:'zh-Hant',model:'codex/qwen3-asr',cues:null,
  payloadKey:`v1/${hash}.json`,payloadSha256:hash,payloadBytes:100,cueCount:1};
const objectCues=[{s:0,e:1000,ja:'原文',zh:'字幕'}];
const request=()=>GET(new NextRequest('https://tsubaki.example/api/subtitles/youtube/abcdefghijk'),{params:Promise.resolve({platform:'youtube',videoId:'abcdefghijk'})});
describe('private object subtitle route',()=>{
 beforeEach(()=>{vi.clearAllMocks();mocks.results.length=0;mocks.select.mockImplementation(()=>selectChain());});
 it('returns only validated cues, preserving revision and cache headers',async()=>{
  mocks.results.push([{id:'visible'}],[objectRow]);mocks.readObject.mockResolvedValue({cues:objectCues});
  const response=await request();expect(response.status).toBe(200);expect(response.headers.get('x-subtitle-source')).toBe('object');
  expect(response.headers.get('x-subtitle-payload-sha256')).toBe(hash);expect(response.headers.get('cache-control')).toContain('s-maxage=604800');
  expect(await response.json()).toEqual({videoId:'abcdefghijk',revision:objectRow.revision,sourceLang:'ja',targetLang:'zh-Hant',model:objectRow.model,cues:objectCues});
 });
 it('checks visibility before reading object metadata or Storage',async()=>{
  mocks.results.push([]);expect((await request()).status).toBe(404);expect(mocks.readObject).not.toHaveBeenCalled();expect(mocks.select).toHaveBeenCalledOnce();
 });
 it('keeps the inline copy as migration fallback with a short cache',async()=>{
  mocks.results.push([{id:'visible'}],[{...objectRow,cues:objectCues}]);mocks.readObject.mockRejectedValue(new Error('offline'));
  const response=await request();expect(response.status).toBe(200);expect(response.headers.get('x-subtitle-source')).toBe('inline-fallback');expect(response.headers.get('cache-control')).toContain('s-maxage=60');expect((await response.json()).cues).toEqual(objectCues);
 });
 it('never caches an empty success when the only copy is unavailable',async()=>{
  mocks.results.push([{id:'visible'}],[objectRow]);mocks.readObject.mockRejectedValue(new Error('offline'));
  const response=await request();expect(response.status).toBe(503);expect(response.headers.get('cache-control')).toContain('no-store');expect(await response.json()).toEqual({error:'temporarily_unavailable'});
 });
});

describe('fresh authenticated migration proof',()=>{
 const secret='local-only-proof-secret',nonce='11111111-1111-1111-1111-111111111111';
 beforeEach(()=>{vi.clearAllMocks();mocks.results.length=0;mocks.select.mockImplementation(()=>selectChain());vi.stubEnv('INTERNAL_API_SECRET',secret);});
 const proof=(signature=true,time=Date.now())=>{
  const timestamp=String(time);
  return GET(new NextRequest(`https://tsubaki.example/api/subtitles/youtube/abcdefghijk?storage_verification=${nonce}`,{headers:{
   'x-subtitle-verification-time':timestamp,'x-subtitle-verification-signature':signature?verificationSignature('youtube','abcdefghijk',nonce,timestamp,secret):'a'.repeat(64)
  }}),{params:Promise.resolve({platform:'youtube',videoId:'abcdefghijk'})});
 };
 it('echoes the signed nonce after a fresh successful read and prevents all CDN caching',async()=>{
  mocks.results.push([{id:'visible'}],[objectRow]);mocks.readObject.mockResolvedValue({cues:objectCues});
  const response=await proof();expect(response.status).toBe(200);expect(response.headers.get('x-subtitle-verification')).toBe(nonce);
  for(const header of ['cache-control','cdn-cache-control','vercel-cdn-cache-control'])expect(response.headers.get(header)).toContain('no-store');
 });
 it('denies forged or expired challenges before database and object work',async()=>{
  expect((await proof(false)).status).toBe(401);expect((await proof(true,Date.now()-61_000)).status).toBe(401);
  expect(mocks.select).not.toHaveBeenCalled();expect(mocks.readObject).not.toHaveBeenCalled();
 });
 it('a current object failure remains visibly fallback and never returns a cacheable proof',async()=>{
  mocks.results.push([{id:'visible'}],[{...objectRow,cues:objectCues}]);mocks.readObject.mockRejectedValue(Error('offline'));
  const response=await proof();expect(response.headers.get('x-subtitle-source')).toBe('inline-fallback');expect(response.headers.get('cache-control')).toContain('no-store');
 });
});

describe('R2 read-through for private subtitle objects', () => {
  const secret = 'local-only-proof-secret', nonce = '22222222-2222-2222-2222-222222222222';
  beforeEach(() => {
    vi.clearAllMocks(); mocks.results.length = 0; mocks.select.mockImplementation(() => selectChain()); cf.context = null;
    vi.stubEnv('INTERNAL_API_SECRET', secret);
  });
  /** A binding that holds a valid copy of objectCues; returns the matching row. */
  function warmCopy() {
    const body = Buffer.from(JSON.stringify(objectCues));
    const sha = createHash('sha256').update(body).digest('hex');
    const row = { ...objectRow, payloadKey: `v1/${sha}.json`, payloadSha256: sha, payloadBytes: body.byteLength };
    const get = vi.fn(async (key: string) => key === row.payloadKey
      ? { size: body.byteLength, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) } : null);
    const put = vi.fn(async () => undefined);
    cf.context = { env: { SUBTITLE_OBJECTS: { get, put } }, ctx: { waitUntil: vi.fn() } };
    return { row, get, put };
  }
  const proof = (signature = true) => {
    const timestamp = String(Date.now());
    return GET(new NextRequest(`https://tsubaki.example/api/subtitles/youtube/abcdefghijk?storage_verification=${nonce}`, { headers: {
      'x-subtitle-verification-time': timestamp,
      'x-subtitle-verification-signature': signature ? verificationSignature('youtube', 'abcdefghijk', nonce, timestamp, secret) : 'a'.repeat(64),
    } }), { params: Promise.resolve({ platform: 'youtube', videoId: 'abcdefghijk' }) });
  };

  it('serves a verified R2 copy and never reads Supabase Storage', async () => {
    const { row } = warmCopy();
    mocks.results.push([{ id: 'visible' }], [row]);
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-subtitle-source')).toBe('object');
    expect(response.headers.get('x-subtitle-store')).toBe('r2');
    expect(response.headers.get('cache-control')).toContain('s-maxage=604800');
    expect((await response.json()).cues).toEqual(objectCues);
    expect(mocks.readObject).not.toHaveBeenCalled();
  });
  it('without the binding keeps today\'s direct Supabase read', async () => {
    mocks.results.push([{ id: 'visible' }], [objectRow]); mocks.readObject.mockResolvedValue({ cues: objectCues });
    const response = await request();
    expect(response.headers.get('x-subtitle-store')).toBe('origin');
    expect(mocks.readObject).toHaveBeenCalledTimes(1);
  });
  it('a migration proof never accepts the R2 copy: a broken origin stays visibly inline-fallback', async () => {
    const { row, get } = warmCopy();
    mocks.results.push([{ id: 'visible' }], [{ ...row, cues: objectCues }]); mocks.readObject.mockRejectedValue(Error('origin secret missing'));
    const response = await proof();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-subtitle-source')).toBe('inline-fallback');
    expect(response.headers.get('x-subtitle-store')).toBeNull();
    for (const header of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control']) expect(response.headers.get(header)).toContain('no-store');
    expect(get).not.toHaveBeenCalled();
  });
  it('a migration proof for an object-only track with a broken origin is a 503, even with a warm R2 copy', async () => {
    const { row, get } = warmCopy();
    mocks.results.push([{ id: 'visible' }], [row]); mocks.readObject.mockRejectedValue(Error('origin secret missing'));
    const response = await proof();
    expect(response.status).toBe(503);
    expect(get).not.toHaveBeenCalled();
  });
  it('a healthy migration proof reads the origin, does not fill R2, and stays uncacheable', async () => {
    const { row, get, put } = warmCopy();
    mocks.results.push([{ id: 'visible' }], [row]); mocks.readObject.mockResolvedValue({ body: Buffer.from(JSON.stringify(objectCues)), cues: objectCues });
    const response = await proof();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-subtitle-source')).toBe('object');
    expect(response.headers.get('x-subtitle-store')).toBe('origin');
    expect(response.headers.get('x-subtitle-verification')).toBe(nonce);
    for (const header of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control']) expect(response.headers.get(header)).toContain('no-store');
    expect(mocks.readObject).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
  it('hidden streams and forged proofs perform no R2 I/O', async () => {
    const { get, put } = warmCopy();
    mocks.results.push([]);
    expect((await request()).status).toBe(404);
    expect((await proof(false)).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});
