import type {AnyD1Database} from 'drizzle-orm/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {
  createD1Db, createYouTubeAdmission, addYouTubeQuotaUsage,
  readYouTubeQuotaUnitsUsed, withD1YouTubeCommit,
} from '@tsukimi/db/d1';
import {resolveYouTubeDailyQuotaLimit} from '@tsukimi/platform';
import type {NativeWebBinding} from '@/lib/db/native-web-context';

const utf8 = new TextEncoder();

/** One existing quota operation per RPC. A receipt error never permits a retry. */
export function createNativeWebQuota(binding: NativeWebBinding) {
  const validate = (receipts: unknown, count: number) => {
    if (!Array.isArray(receipts) || receipts.length !== count
      || utf8.encode(JSON.stringify(receipts)).byteLength > 16384
      || receipts.some(r => !r || r.success !== true || !Array.isArray(r.results) || r.results.length > 1
        || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0
        || !Number.isSafeInteger(r.meta?.rows_written) || r.meta.rows_written < 0
        || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0)) {
      throw Error('Invalid native web quota receipt; outcome may have committed');
    }
  };
  const raw = new WeakMap<object, ReturnType<NativeWebBinding['prepare']>>();
  const wrap = (statement: ReturnType<NativeWebBinding['prepare']>): ReturnType<NativeWebBinding['prepare']> => {
    const result = {
      bind(...params: unknown[]) {
        if (utf8.encode(JSON.stringify(params)).byteLength > 4096) throw Error('Native web quota input exceeds4KiB');
        return wrap(statement.bind(...params));
      },
      async all() {
        const receipt = await statement.all(); validate([receipt], 1);
        if (receipt.meta.rows_written !== 0) throw Error('Native web quota read unexpectedly wrote rows');
        return receipt;
      },
      async run() { const receipt = await statement.run(); validate([receipt], 1); return receipt; },
    } as ReturnType<NativeWebBinding['prepare']>;
    raw.set(result, statement); return result;
  };
  const checked = {
    prepare: (query: string) => wrap(binding.prepare(query)),
    async batch(statements: Parameters<NativeWebBinding['batch']>[0]) {
      if (statements.length < 1 || statements.length > 3) throw Error('Invalid native web quota batch');
      const receipts = await binding.batch(statements.map(s => {
        const statement = raw.get(s); if (!statement) throw Error('Foreign native quota statement'); return statement;
      }));
      validate(receipts, statements.length); return receipts;
    },
  } as NativeWebBinding;
  const db = createD1Db(checked as AnyD1Database);
  const admit = createYouTubeAdmission(checked, resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT));
  return {
    admit,
    read: (day: string) => withD1YouTubeCommit(5000, () => readYouTubeQuotaUnitsUsed(db, day), currentQueryAbortSignal()),
    // An already-dispatched legacy success must survive caller cancellation.
    record: (day: string, suffix: string, units: number) => withD1YouTubeCommit(5000, () => addYouTubeQuotaUsage(db, day, suffix, units)),
  };
}
