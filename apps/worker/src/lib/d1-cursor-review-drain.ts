import type { AnyD1Database } from 'drizzle-orm/d1';
import { createD1CursorReviewStore } from '@tsukimi/db/d1';
import type { CursorReviewDrain } from './cursor-review-drain';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const HTTP_TIMEOUT_MS = 5000;

/** The source queues pg_net after commit. Native dispatch instead persists the
 * same intent, then admits exactly one delivery attempt before starting HTTP.
 * Queue/HTTP receipts are diagnostics, never proof of a completed review.
 */
export function createD1CursorReviewDrain(
  binding: Binding,
  options: { fetch?: typeof fetch } = {},
): CursorReviewDrain {
  const store = createD1CursorReviewStore(binding);
  const send = options.fetch ?? globalThis.fetch;
  return {
    storage: 'd1',
    async dispatch(signal) {
      const result = await store.dispatch(signal);
      for (let n = 0; n < result.pending; n++) {
        if (signal?.aborted) break;
        const started = performance.now(), wallStarted = Date.now();
        const delivery = await store.takeDelivery(signal);
        if (!delivery) break;
        signal?.throwIfAborted();
        if (Math.max(performance.now() - started, Date.now() - wallStarted) + HTTP_TIMEOUT_MS >= delivery.leaseMs) {
          throw new Error('Cursor delivery lease cannot cover HTTP; do not send');
        }
        const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
        const httpSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let status: number | null = null;
        try {
          const response = await send(delivery.url, {
            method: 'POST', redirect: 'error', signal: httpSignal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + delivery.apiKey },
            body: delivery.payload,
          });
          status = response.status;
          // No response body is needed. Cancel immediately rather than buffering
          // an unbounded provider response or logging private endpoint details.
          void response.body?.cancel().catch(() => {});
        } catch {
          // The original queued POST also has no automatic retry. A timeout or
          // network error is an observed attempt, not a new dispatch authority.
        }
        // Settle the admitted attempt even after shutdown. An unknown settlement
        // is retained; the caller backs off without repeating the external POST.
        await store.finishDelivery(delivery, status);
      }
      return { sent: result.sent, expired: result.expired };
    },
  };
}
