import type { AnyD1Database } from 'drizzle-orm/d1';
import { currentQueryAbortSignal, visibleStreamWhere } from '@tsukimi/db';
import { createD1Db, withD1YouTubeCommit } from '@tsukimi/db/d1';

export type PublicReadBinding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const utf8 = new TextEncoder();

/** Preserve the shared moderation predicate and PostgreSQL's case-sensitive LIKE. */
export function nativeVisibleStreamWhere(stream: string, channel: string): string {
  return visibleStreamWhere(stream, channel).replace(" LIKE 'schedule:%'", " GLOB 'schedule:*'");
}
export function nativePublicIdentity(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw Error('Invalid public-read identity');
  return value.toLowerCase();
}

/** One bounded, read-only batch; a failed/unknown response is never replayed. */
export function createNativePublicRead(binding: PublicReadBinding) {
  createD1Db(binding as AnyD1Database);
  return async <T>(sql: string, params: (string | number | null)[], maxRows: number): Promise<T[]> => {
    if (utf8.encode(JSON.stringify(params)).byteLength > 65536) throw Error('Public-read input exceeds64KiB');
    return withD1YouTubeCommit(5000, async () => {
      const receipts = await binding.batch([binding.prepare(sql).bind(...params)]);
      if (!Array.isArray(receipts) || receipts.length !== 1 || utf8.encode(JSON.stringify(receipts)).byteLength > 131072) throw Error('Invalid or over-bound public-read receipt');
      const r = receipts[0]!;
      if (r.success !== true || !Array.isArray(r.results) || r.results.length > maxRows
        || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0 || r.meta?.rows_written !== 0
        || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0) throw Error('Invalid public-read receipt');
      return r.results as T[];
    }, currentQueryAbortSignal());
  };
}
