import { currentQueryAbortSignal } from '@tsukimi/db';
import { reserveYouTubeComments, type YouTubeCommentsClaim } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';

const utf8 = new TextEncoder();

/** One committed comment admission per cache miss: eligibility, the private
 * 300/day allowance and the shared YouTube debit commit in a single batch.
 * A receipt that cannot be trusted throws; the caller must not dispatch, and
 * nothing here retries or refunds a debit that may already have committed.
 */
export function createD1YouTubeCommentsStore(binding: NativeWebBinding) {
  const checked: NativeWebBinding = {
    prepare: sql => binding.prepare(sql),
    async batch<T>(statements: Parameters<NativeWebBinding['batch']>[0]) {
      const receipts = await binding.batch<T>(statements);
      if (!Array.isArray(receipts) || receipts.length !== statements.length
        || utf8.encode(JSON.stringify(receipts)).length > 16 * 1024
        || receipts.some(r => r?.success !== true || !Array.isArray(r.results) || r.results.length > 1
          || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0
          || !Number.isSafeInteger(r.meta?.rows_written) || r.meta.rows_written < 0
          || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0)
        || receipts.reduce((n, r) => n + r.meta.rows_read, 0) > 20000
        || receipts.reduce((n, r) => n + r.meta.rows_written, 0) > 2000) {
        throw Error('Invalid comments admission receipt; do not dispatch or retry');
      }
      return receipts;
    },
  };
  return {
    reserve(video: string, keySuffix: string, dailyLimit: number): Promise<YouTubeCommentsClaim> {
      return reserveYouTubeComments(checked, video, keySuffix, dailyLimit, currentQueryAbortSignal());
    },
  };
}
