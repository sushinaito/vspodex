import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { DailyJobSpec, DailyJobStore } from './durable-schedule';

type Binding = Pick<AnyD1Database, 'prepare'>;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const TIMEOUT_MS = 5000;
const DEFAULT_RETRY_AFTER_MS = 90 * 60_000;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const canonical = (date: Date) => date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');

function retrySeconds(job: DailyJobSpec): number {
  const value = Math.round((job.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS) / 1000);
  if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new Error('Invalid daily-job recovery interval');
  }
  return value;
}

function receiptRows(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') throw new Error('Unknown daily-job receipt; do not retry');
  const response = value as { success?: unknown; results?: unknown };
  if (response.success !== true || !Array.isArray(response.results) || response.results.length > 1 ||
      response.results.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('Unknown daily-job receipt; do not retry');
  }
  return response.results as Record<string, unknown>[];
}

/** No environment lookup, connection or setup query. The full transfer must
 * preserve worker_job_run before this store is selected at daemon startup.
 * Every method is one atomic statement using the existing job-name key.
 */
export function createD1DailyJobStore(binding: Binding): DailyJobStore {
  if (!binding || typeof binding.prepare !== 'function') {
    throw new Error('A native D1 database binding is required');
  }
  return {
    storage: 'd1',
    async claim(job, slot, signal) {
      const seconds = retrySeconds(job);
      const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        `INSERT INTO public__worker_job_run
          (job_name, slot_at, last_started_at, last_status, last_error, updated_at)
         VALUES (?, ?, ${CLOCK}, 'running', NULL, ${CLOCK})
         ON CONFLICT (job_name) DO UPDATE SET
          slot_at = excluded.slot_at,
          last_started_at = excluded.last_started_at,
          last_status = 'running',
          last_error = NULL,
          updated_at = excluded.updated_at
         WHERE public__worker_job_run.slot_at < excluded.slot_at
            OR (public__worker_job_run.slot_at = excluded.slot_at
                AND public__worker_job_run.last_status = 'running'
                AND public__worker_job_run.last_started_at <
                  (strftime('%Y-%m-%dT%H:%M:%f', ${CLOCK}, (-?) || ' seconds') || '000Z'))
         RETURNING last_started_at AS claimed_at`,
      ).bind(job.name, canonical(slot), seconds).all<{ claimed_at: string }>(), signal);
      const rows = receiptRows(result);
      if (rows.length === 0) return null;
      const claimedAt = rows[0]?.claimed_at;
      if (typeof claimedAt !== 'string' || !timestamp.test(claimedAt)) {
        throw new Error('Unknown daily-job claim receipt; do not run or retry');
      }
      return claimedAt;
    },
    async finish(name, slot, claimedAt, status, error, signal) {
      if (!timestamp.test(claimedAt) || (status !== 'ok' && status !== 'failed')) {
        throw new Error('Invalid daily-job completion');
      }
      const message = error == null ? null : error instanceof Error ? error.message : String(error);
      const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        `UPDATE public__worker_job_run
            SET last_status = ?, last_finished_at = ${CLOCK}, last_error = ?, updated_at = ${CLOCK}
          WHERE job_name = ? AND slot_at = ? AND last_started_at = ? AND last_status = 'running'
          RETURNING job_name`,
      ).bind(status, message, name, canonical(slot), claimedAt).all<{ job_name: string }>(), signal);
      const rows = receiptRows(result);
      if (rows.length === 1 && rows[0]?.job_name !== name) {
        throw new Error('Unknown daily-job completion receipt; do not retry');
      }
      return rows.length === 1;
    },
  };
}
