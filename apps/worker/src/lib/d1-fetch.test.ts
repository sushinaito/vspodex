import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { createD1Fetch, d1AgentOptions, D1_KEEP_ALIVE_MS } from './d1-fetch';

// Node's default fetch closes an idle connection after about 4s. Status
// claims and polls run about 30s apart, so most D1 requests opened a new
// connection, and new connections carried the 0.65-1.1s pre-Worker delay
// (2026-10-08, output/yt-status-frame-misses-2026-10-08 FINDING.md §5.2).
const servers: Server[] = [];
const timers = new Set<ReturnType<typeof setTimeout>>();
afterEach(async () => {
  for (const t of timers) clearTimeout(t); timers.clear();
  await Promise.all(servers.splice(0).map(s => new Promise(resolve => { s.closeAllConnections(); s.close(resolve); })));
});

/** A server with a long idle allowance that sends no Keep-Alive timeout hint,
 * so connection reuse is decided by the client's own idle timeout. Records the
 * socket that served each request. */
async function listen(handler?: (req: import('node:http').IncomingMessage, res: ServerResponse) => void) {
  const ids = new WeakMap<Socket, number>(); let next = 0;
  const served: number[] = [];
  const server = createServer((req, res) => {
    served.push(ids.get(req.socket)!);
    // An explicit Connection header suppresses Node's automatic `Keep-Alive: timeout=` hint.
    res.setHeader('Connection', 'keep-alive');
    if (handler) return handler(req, res);
    res.setHeader('content-type', 'application/json'); res.end('{"ok":true}');
  });
  server.keepAliveTimeout = 120_000;
  server.on('connection', socket => { ids.set(socket, ++next); });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, connections: () => next, served };
}
const post = async (f: typeof fetch, url: string) => { const r = await f(url, { method: 'POST', body: '{}' }); await r.text(); return r.status; };

describe('dedicated D1 keep-alive fetch', () => {
  it('configures the pool from the keep-alive constant', () => {
    expect(D1_KEEP_ALIVE_MS).toBe(60_000);
    expect(d1AgentOptions()).toEqual({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 60_000, connections: 8, maxRequestsPerClient: 500 });
  });

  it('keeps an idle connection that an unconfigured client drops (negative control)', async () => {
    const ours = await listen(), control = await listen();
    const d1Fetch = createD1Fetch();
    const plainAgent = new Agent();
    const controlFetch = ((input: string, init?: RequestInit) => undiciFetch(input, { ...(init as object), dispatcher: plainAgent })) as unknown as typeof fetch;
    expect(await post(d1Fetch, ours.url)).toBe(200);
    expect(await post(controlFetch, control.url)).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 6_500));
    expect(await post(d1Fetch, ours.url)).toBe(200);
    expect(await post(controlFetch, control.url)).toBe(200);
    expect(ours.served).toEqual([1, 1]);
    expect(control.served).toEqual([1, 2]);
  }, 20_000);

  it('closes a connection after its request allowance (and not without one)', async () => {
    const limited = await listen(), unlimited = await listen();
    const capped = createD1Fetch({ connections: 1, maxRequestsPerClient: 2 });
    const roomy = createD1Fetch({ connections: 1, maxRequestsPerClient: 1_000 });
    for (let i = 0; i < 4; i++) { expect(await post(capped, limited.url)).toBe(200); expect(await post(roomy, unlimited.url)).toBe(200); }
    // undici marks a socket for closure once its counter reaches the allowance: A,A,A then B.
    expect(limited.served).toEqual([1, 1, 1, 2]);
    expect(unlimited.served).toEqual([1, 1, 1, 1]);
  });

  it('keeps the remote client fetch contract: redirects fail closed and aborts reject', async () => {
    const target = await listen((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: '/landing' }); res.end(); return; }
      if (req.url === '/landing') { res.end('landed'); return; }
      const t = setTimeout(() => { res.end('{"ok":true}'); }, 2_000); timers.add(t);
    });
    const d1Fetch = createD1Fetch();
    await expect(d1Fetch(target.url + 'redirect', { redirect: 'error' })).rejects.toThrow();
    expect(target.served).toHaveLength(1); // the redirect target was never requested
    // Only the rejection is asserted: the aborted request need not reach the server first.
    await expect(d1Fetch(target.url, { signal: AbortSignal.timeout(100) })).rejects.toThrow();
  });
});
