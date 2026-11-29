import { createRemoteD1 } from '@tsukimi/db/d1/remote';

/**
 * The error a real D1 remote call raises, with its failure receipt, for one
 * outcome: `transport` (the connection failed), `gateway` (a 503 page instead
 * of the bridge), `unreachable` (the bridge's own 503: D1 gave it no answer),
 * `database` (D1 rejected the statement with a fixed diagnostic), `undiagnosed`
 * (D1 rejected it with none), `shared-denied` (the one fixed business refusal),
 * `cut-off` (the connection dropped while the response body was being read) or
 * `forbidden` (the bridge refused the request).
 */
export async function remoteD1Error(outcome: 'transport' | 'gateway' | 'unreachable' | 'database' | 'undiagnosed' | 'shared-denied' | 'cut-off' | 'forbidden'): Promise<Error> {
  const binding = createRemoteD1({
    url: 'https://staging.vspodex.app/api/internal/d1', namespace: 'local-test', secret: 'a'.repeat(64),
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (outcome === 'transport') throw new TypeError('fetch failed');
      if (outcome === 'gateway') return new Response('<html>Service Unavailable</html>', { status: 503, headers: { 'content-type': 'text/html' } });
      if (outcome === 'forbidden') return new Response('forbidden', { status: 403 });
      if (outcome === 'cut-off') {
        const body = new ReadableStream({ pull: controller => controller.error(new TypeError('terminated')) });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const envelope = { version: 1, id: headers.get('x-d1-request-id'), namespace: headers.get('x-d1-namespace'), ok: false };
      if (outcome === 'unreachable') return Response.json({ ...envelope, error: 'unreachable' }, { status: 503 });
      if (outcome === 'undiagnosed') return Response.json({ ...envelope, error: 'database' }, { status: 500 });
      if (outcome === 'shared-denied') return Response.json({ ...envelope, error: 'shared-denied' }, { status: 500 });
      return Response.json({ ...envelope, error: 'database', diagnostic: 'external_identity_unique' }, { status: 500 });
    },
  });
  try {
    await binding.prepare('SELECT 1').first();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the remote call to fail');
}
