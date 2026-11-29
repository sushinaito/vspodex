import { sql, type SQL } from 'drizzle-orm';
import { PlatformError, admissionStartedAt, YouTubeDispatchAuthorization, type YouTubeAdmission,
  decodeYouTubeAdmission } from '@tsukimi/platform';
import type { SqlExecutor } from './youtube-quota';
import { withQueryDeadline } from './query-deadline';

interface TransactionRoot {
  transaction<T>(run: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

/** Root client only: a savepoint inside a poll transaction is not a commit.
 * Parameterized execute() can resolve at CommandComplete before implicit
 * commit. Await the outer explicit transaction (including COMMIT) before any
 * receipt or write acknowledgement escapes. Never put provider HTTP inside it.
 */
export function executeYouTubeCommit(
  root: () => TransactionRoot, query: SQL, timeoutMs: number, signal?: AbortSignal,
) {
  return withQueryDeadline(timeoutMs, () => root().transaction(async tx => tx.execute(query)), { signal });
}

/** Pass a root DB factory, never a poll transaction. Await includes COMMIT. */
export function createYouTubeAdmission(root: () => TransactionRoot, dailyLimit: number): YouTubeAdmission {
  return async (request, signal) => {
    if (request.attempts !== 1) throw new Error('Background admission authorizes one immediate request');
    signal?.throwIfAborted();
    const started = admissionStartedAt();
    const rows = await executeYouTubeCommit(root, sql`SELECT youtube_dispatch_receipt(admit_youtube_request(
      ${request.bucket},'background',${request.keySuffix},${dailyLimit}::integer)) AS permit`, 1000, signal);
    signal?.throwIfAborted();
    const wire = rows[0]?.permit;
    if (!wire) throw new PlatformError('YouTube quota admission unavailable or exhausted', undefined, 'quota_exceeded');
    return new YouTubeDispatchAuthorization(decodeYouTubeAdmission(wire, request), started);
  };
}
