import { Agent, fetch as undiciFetch } from 'undici';

/** Idle keep-alive for D1 remote connections. Longer than the ~30s status and
 * poll cadence so the sockets stay warm between ticks, and below Cloudflare's
 * documented 400s HTTP/1.1 client idle limit to reduce idle-expiry races.
 * Connections can still close early; request failures must propagate without
 * replay (the remote client never retries). */
export const D1_KEEP_ALIVE_MS = 60_000;

/** Agent options for the D1 pool. The overrides are test seams only. */
export function d1AgentOptions(overrides: { maxRequestsPerClient?: number; connections?: number } = {}) {
  return {
    keepAliveTimeout: D1_KEEP_ALIVE_MS,
    keepAliveMaxTimeout: D1_KEEP_ALIVE_MS,
    connections: overrides.connections ?? 8,
    maxRequestsPerClient: overrides.maxRequestsPerClient ?? 500,
  };
}

/**
 * The D1 remote client's dedicated fetch. Node's default fetch drops an idle
 * connection after about 4s, so most D1 requests used to open a new one, and
 * new connections carried a 0.65-1.1s delay before the web Worker started
 * (2026-10-08: behind most "Database operation exceeded 1000ms" errors).
 *
 * undici's own fetch and Agent are used together; Node's bundled undici is not
 * mixed with this one. A connection is closed once it has served
 * `maxRequestsPerClient` requests, so a socket that landed on a slow ingress
 * route does not stay pinned.
 */
export function createD1Fetch(overrides: { maxRequestsPerClient?: number; connections?: number } = {}): typeof fetch {
  const agent = new Agent(d1AgentOptions(overrides));
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent })) as unknown as typeof fetch;
}
