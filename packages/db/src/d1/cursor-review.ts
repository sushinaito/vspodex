import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from './youtube-admission';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
type Scope = (string | null)[];
export type CursorBatchClaim = { status: 'unavailable' } | { status: 'claimed'; stream_ids: Scope; lease_until: string };
export interface CursorDelivery {deliveryId: string; attemptId: string; batchId: string; url: string; apiKey: string; payload: string; leaseMs: number}
const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
const TIMEOUT_MS = 5000;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function identities(batch: string, owner: string) {
  if (typeof batch !== 'string' || !UUID.test(batch) || typeof owner !== 'string' || !UUID.test(owner)) throw new Error('Invalid Cursor batch identity');
}
function receipt(value: unknown) {
  const v = value as { success?: unknown; results?: unknown; meta?: { changes?: unknown } };
  if (!v || v.success !== true || !Array.isArray(v.results) ||
      v.results.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
      !Number.isSafeInteger(v.meta?.changes) || (v.meta!.changes as number) < 0) throw new Error('Unknown Cursor batch receipt');
  return { rows: v.results as Record<string, unknown>[], changes: v.meta!.changes as number };
}
function scope(value: unknown): Scope {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid Cursor scope receipt');
  const ids: unknown = JSON.parse(value);
  if (!Array.isArray(ids) || !ids.length || ids.length > 64 || ids.some(id => id !== null && (typeof id !== 'string' || !UUID.test(id)))) throw new Error('Invalid Cursor scope receipt');
  return ids;
}
function lease(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('Invalid Cursor lease receipt');
  return value;
}

/** Trusted storage primitives, not an unauthenticated reviewer endpoint.
 * assertOwner is a read/snapshot only; callers must fence their eventual write
 * in the same atomic mutation. Native reviewer write transport remains separate.
 */
export function createD1CursorReviewStore(binding: Binding) {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native Cursor D1 binding is required');
  return {
    storage: 'd1' as const,
    async dispatch(signal?: AbortSignal): Promise<{sent: number; expired: number; pending: number}> {
      signal?.throwIfAborted();
      const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.batch([
        binding.prepare("INSERT INTO app_cursor_dispatch(id,started_ms) SELECT 1,CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE EXISTS(SELECT 1 FROM app_cursor_dispatch_work)"),
        binding.prepare('SELECT coalesce((SELECT sent FROM app_cursor_dispatch),0) sent,coalesce((SELECT expired FROM app_cursor_dispatch),0) expired,(SELECT count(*) FROM app_cursor_delivery_ready) pending'),
        binding.prepare('DELETE FROM app_cursor_dispatch WHERE id=1'),
      ]), signal);
      if (!Array.isArray(result) || result.length !== 3) throw new Error('Unknown Cursor dispatch receipt');
      const out = result.map(receipt), row = out[1]!.rows[0];
      if (out[1]!.rows.length !== 1 || !row || ['sent','expired','pending'].some(key => !Number.isInteger(row[key]) || (row[key] as number) < 0 || (row[key] as number) > 4)) throw new Error('Invalid Cursor dispatch counters');
      return {sent: row.sent as number, expired: row.expired as number, pending: row.pending as number};
    },
    async takeDelivery(signal?: AbortSignal): Promise<CursorDelivery | null> {
      signal?.throwIfAborted();
      const attemptId = crypto.randomUUID();
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "UPDATE app_cursor_delivery SET state='attempted',attempt_id=?,attempted_at=" + CLOCK +
        ' WHERE id=(SELECT id FROM app_cursor_delivery_ready LIMIT 1) RETURNING CAST(id AS TEXT) delivery_id,attempt_id,batch_id,url,api_key,payload,' + CLOCK +
        ' database_now,(SELECT lease_until FROM cursor_review__batches WHERE id=batch_id) lease_until',
      ).bind(attemptId).all(), signal));
      if (out.rows.length === 0 && out.changes === 0) return null;
      const row = out.rows[0];
      if (out.rows.length !== 1 || out.changes !== 1 || !row || row.attempt_id !== attemptId ||
          typeof row.delivery_id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(row.delivery_id) ||
          typeof row.batch_id !== 'string' || !UUID.test(row.batch_id) ||
          typeof row.url !== 'string' || byteLength(row.url)>4096 ||
          !(/^https:\/\/api\.cursor\.com\//.test(row.url) || /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.url)) ||
          typeof row.api_key !== 'string' || byteLength(row.api_key)<11 || byteLength(row.api_key)>8192 || /[\r\n\0]/.test(row.api_key) ||
          typeof row.payload !== 'string' || byteLength(row.payload)>4096) throw new Error('Invalid Cursor delivery receipt; do not send');
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).sort().join(',') !== 'batch_id,protocol,stream_ids' || payload.protocol !== 'tsukimi-cursor-batch/v1' || payload.batch_id !== row.batch_id) throw new Error('Invalid Cursor delivery payload; do not send');
      scope(JSON.stringify(payload.stream_ids));
      const leaseMs = Date.parse(lease(row.lease_until)) - Date.parse(lease(row.database_now));
      if (leaseMs <= TIMEOUT_MS || leaseMs > 1800000) throw new Error('Invalid Cursor delivery lease; do not send');
      return {deliveryId: row.delivery_id, attemptId, batchId: row.batch_id, url: row.url, apiKey: row.api_key, payload: row.payload, leaseMs};
    },
    async finishDelivery(delivery: Pick<CursorDelivery,'deliveryId'|'attemptId'>, httpStatus: number | null): Promise<void> {
      if (!delivery || typeof delivery.deliveryId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(delivery.deliveryId) || !UUID.test(delivery.attemptId) ||
          (httpStatus !== null && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599))) throw new Error('Invalid Cursor delivery outcome');
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "UPDATE app_cursor_delivery SET state='observed',observed_at=" + CLOCK + ",http_status=? WHERE id=CAST(? AS INTEGER) AND attempt_id=? AND state='attempted' RETURNING CAST(id AS TEXT) id",
      ).bind(httpStatus, delivery.deliveryId, delivery.attemptId).all()));
      if (out.changes !== 1 || out.rows.length !== 1 || out.rows[0]!.id !== delivery.deliveryId) throw new Error('Unknown Cursor delivery outcome; do not retry');
    },
    async claim(batch: string, owner: string, signal?: AbortSignal): Promise<CursorBatchClaim> {
      identities(batch, owner);
      signal?.throwIfAborted();
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "UPDATE cursor_review__batches SET owner_id=?,state='running' WHERE id=? AND state='dispatched' AND lease_until>" + CLOCK + ' RETURNING stream_ids,lease_until',
      ).bind(owner, batch).all(), signal));
      if (!out.rows.length && out.changes === 0) return { status: 'unavailable' };
      if (out.rows.length !== 1 || out.changes !== 1) throw new Error('Unknown Cursor claim receipt; retain ownership');
      return { status: 'claimed', stream_ids: scope(out.rows[0]!.stream_ids), lease_until: lease(out.rows[0]!.lease_until) };
    },
    async assertOwner(batch: string, owner: string, signal?: AbortSignal): Promise<Scope> {
      identities(batch, owner);
      signal?.throwIfAborted();
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "SELECT stream_ids FROM cursor_review__batches WHERE id=? AND owner_id=? AND state='running' AND lease_until>" + CLOCK,
      ).bind(batch, owner).all(), signal));
      if (out.rows.length !== 1) throw new Error('Cursor batch ownership missing or expired');
      return scope(out.rows[0]!.stream_ids);
    },
    async finish(batch: string, owner: string, succeeded: boolean, signal?: AbortSignal): Promise<boolean> {
      identities(batch, owner);
      if (typeof succeeded !== 'boolean') throw new Error('Invalid Cursor batch outcome');
      signal?.throwIfAborted();
      const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.batch([
        binding.prepare('UPDATE cursor_review__batches SET state=?,finished_at=' + CLOCK +
          " WHERE id=? AND owner_id=? AND state='running' AND lease_until>" + CLOCK + ' RETURNING id')
          .bind(succeeded ? 'completed' : 'failed', batch, owner),
        binding.prepare('UPDATE cursor_review__groups SET ' + (succeeded ? 'covered_ids=(SELECT live_ids FROM cursor_review__batches WHERE id=?)' : "blocked='review_failed'") +
          ' WHERE changes()=1 AND id=(SELECT group_id FROM cursor_review__batches WHERE id=? AND owner_id=?) RETURNING id')
          .bind(...(succeeded ? [batch] : []), batch, owner),
        binding.prepare("SELECT json(CASE WHEN changes()=0 THEN 'false' WHEN EXISTS(SELECT 1 FROM cursor_review__batches WHERE id=? AND owner_id=? AND lease_until>" + CLOCK + ") THEN 'true' ELSE 'expired Cursor completion' END) confirmed").bind(batch, owner),
      ]), signal);
      if (!Array.isArray(result) || result.length !== 3) throw new Error('Unknown Cursor finish receipt');
      const out = result.map(receipt), value = out[2]!.rows[0]?.confirmed;
      if (out[2]!.rows.length !== 1 || !['true', 'false'].includes(value as string) ||
          out.slice(0, 2).some(row => row.changes !== (value === 'true' ? 1 : 0) || row.rows.length !== row.changes)) throw new Error('Unknown Cursor finish receipt');
      return value === 'true';
    },
  };
}
