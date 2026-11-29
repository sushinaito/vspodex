// Local integration for forced transitive upgrades; no external requests.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
const workerRequire = createRequire(new URL('../../apps/worker/package.json', import.meta.url));
const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { Masterchat, AbortError } = await import(pathToFileURL(workerRequire.resolve('masterchat')).href);
const axios = createRequire(workerRequire.resolve('masterchat'))('axios');
const sharp = createRequire(webRequire.resolve('next/package.json'))('sharp');

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  assert.equal(req.method, 'POST');
  assert.equal(JSON.parse(body).continuation, 'fixture-continuation');
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ continuationContents: { liveChatContinuation: { actions: [], continuations: [{ timedContinuationData: { continuation: 'fixture-next', timeoutMs: 1000 } }] } } }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const client = axios.create({ timeout: 4000, proxy: false });
  client.interceptors.request.use(config => {
    assert.equal(new URL(config.url).hostname, 'www.youtube.com');
    config.url = `http://127.0.0.1:${server.address().port}/chat`;
    return config;
  });
  const chat = new Masterchat('fixture-video', 'fixture-channel', { mode: 'live', axiosInstance: client });
  const result = await chat.fetch('fixture-continuation');
  assert.deepEqual(result.actions, []);
  assert.equal(result.error, null);
  // Exercise the cancellation contract used by Masterchat's active listener.
  client.interceptors.request.use(config => ({ ...config, signal: AbortSignal.abort() }));
  await assert.rejects(chat.fetch('fixture-continuation'), AbortError);
  const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#4f46e5' } }).png().toBuffer();
  const webp = await sharp(png).resize(8, 8).webp().toBuffer();
  const metadata = await sharp(webp).metadata();
  assert.equal(metadata.width, 8);
  assert.equal(metadata.format, 'webp');
  console.log(`PASS: masterchat HTTP JSON + cancellation (axios ${axios.VERSION}); Next sharp ${sharp.versions.sharp} PNG resize/WebP.`);
} finally { await new Promise(resolve => server.close(resolve)); }
