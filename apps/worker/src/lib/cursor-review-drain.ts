import { sql } from '@tsukimi/db';
import { db, type WorkerDb } from './db';
import { log } from './log';

export const CURSOR_REVIEW_INTERVAL_MS = 30_000;
const FAILURE_BACKOFF_MS = 5 * 60_000;
let retryAt = 0;
export interface CursorReviewDrain {
  storage: 'd1';
  dispatch(signal?: AbortSignal): Promise<{ sent: number; expired: number }>;
}
const nativeRetryAt = new WeakMap<CursorReviewDrain, number>();

/** Native dispatch also waits for ready reviewers: a v2 run stops at
 * ready=false, so a batch sent then spends a Cursor run and its group ends
 * lease_expired. PostgreSQL mode passes no status; the flag alone decides. */
export function cursorBatchDispatchEnabled(reviewers?: { ready: boolean }): boolean {
  return process.env.CURSOR_REVIEW_BATCH_ENABLED === 'true' && (reviewers === undefined || reviewers.ready === true);
}

/** Off means zero DB calls, including before migration 0074 is installed. */
export async function drainCursorReviews(options: {
  signal?: AbortSignal;
  database?: WorkerDb;
  store?: CursorReviewDrain;
  now?: () => number;
} = {}): Promise<{ sent: number; expired: number }> {
  const empty = { sent: 0, expired: 0 };
  const now = options.now ?? Date.now;
  if (process.env.CURSOR_REVIEW_BATCH_ENABLED !== 'true' || options.signal?.aborted || now() < (options.store ? nativeRetryAt.get(options.store) ?? 0 : retryAt)) return empty;
  try {
    if (options.store) return await options.store.dispatch(options.signal);
    const rows = await (options.database ?? db()).execute(sql`select cursor_review.dispatch_ready() as result`);
    const result = (rows as unknown as Array<{ result: typeof empty }>)[0]?.result;
    if (!result) throw new Error('Missing Cursor batch dispatch result');
    return result;
  } catch {
    if (options.store) nativeRetryAt.set(options.store, now() + FAILURE_BACKOFF_MS);
    else retryAt = now() + FAILURE_BACKOFF_MS;
    // Never log SQL driver parameters: dispatch state includes a private URL/key.
    log.warn('cursor review drain failed; backing off for five minutes');
    return empty;
  }
}
