/**
 * Server-side registration hook.
 *
 * The dynamic imports are the point: Sentry must initialize before the modules
 * it patches are loaded, so the per-runtime config lives in its own file and is
 * imported here rather than being inlined. This is Sentry's documented pattern
 * for Next.js.
 */
import type * as Sentry from '@sentry/nextjs';

import { isDestinationStreamClosedEarlyError } from '@/lib/sentry-shared';

/**
 * Cloudflare Workers (OpenNext) report NEXT_RUNTIME 'nodejs', but the Node
 * Sentry SDK's OpenTelemetry instrumentation targets real Node, not workerd.
 * Server-side capture stays off there until a Workers SDK is wired in;
 * browser reporting is unaffected.
 */
function isCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    if (!isCloudflareWorkers()) await import('./sentry.server.config');
    const { ensureYouTubeQuotaTracking } = await import('./lib/youtube/quota');
    ensureYouTubeQuotaTracking();
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

/**
 * Captures unhandled server-side request errors Next.js surfaces.
 *
 * Next 16.3's Node RSC pipe reports a client-aborted stream as
 * `Error("The destination stream closed early.")` (vercel/next.js#96704).
 * That is expected disconnect behaviour, not a render failure — drop it
 * before Sentry.captureRequestError so it never spends the org quota.
 * Cause-chain wraps still go through beforeSend on server/edge.
 */
export async function onRequestError(
  error: Parameters<typeof Sentry.captureRequestError>[0],
  request: Parameters<typeof Sentry.captureRequestError>[1],
  errorContext: Parameters<typeof Sentry.captureRequestError>[2],
) {
  if (isCloudflareWorkers() || isDestinationStreamClosedEarlyError(error)) return;
  const { captureRequestError } = await import('@sentry/nextjs');
  captureRequestError(error, request, errorContext);
}
