// Server/maintenance only. No signing keys, object URLs or tokens reach the browser.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
export const SUBTITLE_BUCKET = 'subtitle-cues-private-v1';
export const MAX_SUBTITLE_BYTES = 8_388_608;
export const hashBody = body => createHash('sha256').update(body).digest('hex');
export function verificationSignature(platform, video, nonce, timestamp, secret) {
  if (!secret || secret.length<16) throw Error('Internal verification authentication unavailable');
  return createHmac('sha256',secret).update(['subtitle-object-proof:v1',platform,video,nonce,timestamp].join('\n')).digest('hex');
}
export function verifyChallenge(request, platform, video, secret=process.env.INTERNAL_API_SECRET, now=Date.now()) {
  const nonce=new URL(request.url).searchParams.get('storage_verification');
  if(nonce===null)return null;
  const timestamp=request.headers.get('x-subtitle-verification-time')??'', signature=request.headers.get('x-subtitle-verification-signature')??'';
  if(!/^[a-f0-9-]{36}$/.test(nonce) || !/^\d{13}$/.test(timestamp) || Math.abs(now-Number(timestamp))>60_000 || !/^[a-f0-9]{64}$/.test(signature))throw Error('Invalid verification challenge');
  const expected=verificationSignature(platform,video,nonce,timestamp,secret);
  if(!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(signature,'hex')))throw Error('Invalid verification signature');
  return nonce;
}
export function descriptor(value) {
  if (!value || !/^[a-f0-9]{64}$/.test(value.payloadSha256 ?? '') ||
      value.payloadKey !== `v1/${value.payloadSha256}.json` ||
      !Number.isSafeInteger(value.payloadBytes) || value.payloadBytes < 2 || value.payloadBytes > MAX_SUBTITLE_BYTES ||
      !Number.isSafeInteger(value.cueCount) || value.cueCount < 1 || value.cueCount > 50_000) {
    throw Error('Invalid subtitle object metadata');
  }
  return value;
}
export function storageConfig(env = process.env, expectedProject) {
  const url = new URL(env.NEXT_PUBLIC_SUPABASE_URL ?? env.SUPABASE_URL ?? 'invalid:');
  if (url.protocol !== 'https:' || !/^[a-z]{20}\.supabase\.co$/.test(url.hostname) || url.port ||
      url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '') ||
      (expectedProject && url.hostname !== `${expectedProject}.supabase.co`)) throw Error('Invalid subtitle storage destination');
  const key = env.SUPABASE_STORAGE_SECRET_KEY;
  if (!key || key.length < 32 || /\s/.test(key)) throw Error('Private subtitle storage is not configured');
  return { origin:url.origin, key };
}
// Storage requests use redirect:'manual': workerd rejects 'error' outright, and
// a 3xx is not `ok`, so a redirect is still refused and never followed.
// Opaque sb_secret keys are not JWTs. The gateway accepts them on apikey.
// Legacy service_role JWTs also provide the Storage Authorization header.
function headers(config) {
  return { apikey:config.key, ...(config.key.startsWith('sb_secret_') ? {} : {Authorization:`Bearer ${config.key}`}) };
}
export async function readBounded(response, maximum) {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    await response.body?.cancel(); throw Error('Subtitle response exceeds bound');
  }
  if (!response.body) throw Error('Missing subtitle response');
  const reader = response.body.getReader();
  const chunks = []; let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maximum) throw Error('Subtitle response exceeds bound');
      chunks.push(next.value);
    }
    return Buffer.concat(chunks,bytes);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export function validateBody(body, metadata) {
  const d = descriptor(metadata);
  if (body.byteLength !== d.payloadBytes || hashBody(body) !== d.payloadSha256) throw Error('Subtitle object integrity failure');
  const cues = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
  if (!Array.isArray(cues) || cues.length !== d.cueCount) throw Error('Subtitle object cue count mismatch');
  return cues;
}
export async function readSubtitleObject(metadata, config = storageConfig(), fetcher = fetch) {
  const d = descriptor(metadata);
  try {
    const response = await fetcher(`${config.origin}/storage/v1/object/authenticated/${SUBTITLE_BUCKET}/${d.payloadKey}`, {
      headers:headers(config), cache:'no-store', redirect:'manual', signal:AbortSignal.timeout(5_000),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error('Object unavailable'); }
    const body = await readBounded(response,d.payloadBytes);
    return { body, cues:validateBody(body,d) };
  } catch { throw Error('Private subtitle object unavailable or invalid'); }
}
export async function verifyPrivateBucket(config, fetcher = fetch) {
  const response = await fetcher(`${config.origin}/storage/v1/bucket/${SUBTITLE_BUCKET}`, {
    headers:headers(config), cache:'no-store', redirect:'manual', signal:AbortSignal.timeout(5_000),
  });
  if (!response.ok) { await response.body?.cancel(); throw Error('Private subtitle bucket unavailable'); }
  const bucket = JSON.parse((await readBounded(response,16_384)).toString('utf8'));
  if (bucket.id !== SUBTITLE_BUCKET || bucket.public !== false || Number(bucket.file_size_limit) > MAX_SUBTITLE_BYTES ||
      !bucket.file_size_limit) throw Error('Subtitle bucket must be private and bounded');
}
export async function uploadVerifiedObject(body, metadata, config, fetcher = fetch) {
  const d = descriptor(metadata); validateBody(body,d);
  const response = await fetcher(`${config.origin}/storage/v1/object/${SUBTITLE_BUCKET}/${d.payloadKey}`, {
    method:'POST', headers:{...headers(config),'Content-Type':'application/json','x-upsert':'false','cache-control':'max-age=31536000'},
    body, redirect:'manual', signal:AbortSignal.timeout(10_000),
  });
  const ok = response.ok || response.status === 409 || response.status === 400;
  // A duplicate is accepted only after a byte/hash-verified read. A 400 for
  // any other reason cannot publish a pointer to a missing/different object.
  await response.body?.cancel();
  if (!ok) throw Error('Subtitle object upload failed');
  await readSubtitleObject(d,config,fetcher);
}
