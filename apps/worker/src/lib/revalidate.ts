/**
 * Push cache invalidation to the web app after a poll tick that actually
 * changed DB state. Web's home-page `unstable_cache` for `streams` would
 * otherwise hold its 15–30s revalidate window, so a stream that goes live
 * mid-window stays invisible until the cache rolls + AutoRefresh ticks.
 *
 * Fire-and-forget by design: a slow or down web app must NEVER slow the
 * poll loop. Errors are logged at warn and swallowed.
 */
import { createHmac } from 'node:crypto';
import { log } from './log';

const REQUEST_TIMEOUT_MS = 3_000;

let warned = false;
function warnOnce(reason: string) {
  if (warned) return;
  warned = true;
  log.warn('revalidate: disabled', { reason });
}

/**
 * Should a poll tick push the `streams` invalidation?
 *
 * Every push re-bakes every tagged ISR page variant on the web (home and
 * channel directory × locales × HTML/RSC), so pushing on every
 * tick that merely COVERED a live stream burned ~23k ISR writes/day against
 * Vercel's 200k/month quota. The rule:
 *
 * - a visible change (new stream, status transition, title/schedule/category
 *   edit) goes out immediately — go-live latency stays webhook-driven;
 * - stats-only coverage (viewer-count deltas and other card-invisible churn)
 *   is coalesced to at most one push per `floorMs`, which is what keeps the
 *   viewer numbers on cached cards from freezing entirely.
 *
 * Pure and exported for tests.
 */
export function decideStreamsPush(args: {
  visible: boolean;
  covered: boolean;
  lastPushAt: number;
  now: number;
  floorMs: number;
}): boolean {
  if (args.visible) return true;
  if (!args.covered) return false;
  return args.now - args.lastPushAt >= args.floorMs;
}

export async function pushRevalidate(tags: string[]): Promise<void> {
  if (tags.length === 0) return;

  const baseUrl = process.env.PUBLIC_APP_URL;
  const secret = process.env.INTERNAL_API_SECRET;
  if (!baseUrl) return warnOnce('PUBLIC_APP_URL not set');
  if (!secret) return warnOnce('INTERNAL_API_SECRET not set');

  const url = new URL('/api/internal/revalidate', baseUrl).toString();
  const body = JSON.stringify({ tags });
  const sig = createHmac('sha256', secret).update(body).digest('hex');

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tsubaki-signature': `sha256=${sig}`,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warn('revalidate: web rejected', { status: res.status });
    }
  } catch (err) {
    log.warn('revalidate: push failed', { error: err instanceof Error ? err.message : String(err) });
  }
}
