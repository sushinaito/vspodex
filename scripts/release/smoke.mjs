/** Manual, sequential release probe. No retries, redirects, cookies or schedule. */
import { pathToFileURL } from 'node:url';

export function makeProbe({ fetchImpl = fetch, maxRequests = 10, maxBytes = 4 * 1024 * 1024, perResponseBytes = 512 * 1024, timeoutMs = 15_000 } = {}) {
  const usage = { requests: 0, bytes: 0 };
  async function probe(url, { status = 200, kind = 'html', headers } = {}) {
    if (usage.requests >= maxRequests || usage.bytes >= maxBytes) throw new Error('smoke budget exhausted');
    usage.requests += 1; // Failed requests consume budget too.
    const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers });
    const reader = response.body?.getReader();
    const chunks = [];
    let bytes = 0;
    if (reader) {
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          usage.bytes += chunk.value.byteLength;
          if (bytes > perResponseBytes || usage.bytes > maxBytes) {
            await reader.cancel();
            throw new Error('smoke response byte limit exceeded');
          }
          chunks.push(Buffer.from(chunk.value));
        }
      } finally { reader.releaseLock(); }
    }
    if (response.status !== status) throw new Error(`expected HTTP ${status}, received ${response.status}`);
    const body = Buffer.concat(chunks).toString('utf8');
    if (kind === 'html' && (!response.headers.get('content-type')?.includes('text/html') || !/<title>[^<]+<\/title>/i.test(body) || /NEXT_HTTP_ERROR_FALLBACK;500|Application error: a (?:server|client)-side exception/i.test(body))) {
      throw new Error('expected rendered HTML without a framework failure');
    }
    if (kind === 'ready') {
      const ready = JSON.parse(body);
      if (ready.ok !== true || ready.ready !== true || !['running', 'disabled'].includes(ready.chat?.state)) throw new Error('worker is not ready');
    }
    if (kind === 'auth') {
      const settings = JSON.parse(body);
      if (!settings.external || typeof settings.external !== 'object') throw new Error('unexpected Auth settings');
    }
    return { status: response.status, bytes, cache: response.headers.get('x-vercel-cache') };
  }
  return { probe, usage };
}

export async function main(env = process.env) {
  const base = new URL(env.SMOKE_BASE_URL ?? 'http://localhost:3000');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('invalid smoke origin');
  const targets = ['/', '/login', '/channels', '/category', '/search?q=sora'].map(path => ({ name: path, url: new URL(path, base) }));
  targets.push({ name: '404', url: new URL('/__release_smoke_missing__', base), status: 404 });
  if (env.SMOKE_WATCH_PATH) {
    if (!/^\/watch\/(youtube|twitch)\/[\w-]+$/.test(env.SMOKE_WATCH_PATH)) throw new Error('invalid watch path');
    targets.push({ name: 'watch', url: new URL(env.SMOKE_WATCH_PATH, base) });
  }
  if (env.SMOKE_WORKER_URL) targets.push({ name: 'worker readiness', url: new URL('/ready', env.SMOKE_WORKER_URL), kind: 'ready' });
  if (env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY) targets.push({ name: 'Auth settings', url: new URL('/auth/v1/settings', env.NEXT_PUBLIC_SUPABASE_URL), kind: 'auth', headers: { apikey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY } });
  const { probe, usage } = makeProbe();
  let failures = 0;
  for (const { name, url, ...options } of targets) {
    try { console.log(JSON.stringify({ name, ok: true, ...await probe(url, options) })); }
    catch (error) { failures++; console.log(JSON.stringify({ name, ok: false, error: error.message })); }
  }
  console.log(JSON.stringify({ usage, failures, authChecked: targets.some(t => t.kind === 'auth'), workerChecked: targets.some(t => t.kind === 'ready') }));
  return failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
