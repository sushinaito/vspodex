import type { AnyD1Database } from 'drizzle-orm/d1';
import type { NotificationOutcome } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { PendingCandidate } from './discord-notify';
import { NotificationStorageError, type NotificationStore } from './notification-store';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const TIMEOUT_MS = 5000, LEASE_MS = 30000, READ_BYTES = 131072, ROW_CAP = 1000;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
function receipt(value: unknown) {
  const v = value as { success?: unknown; results?: unknown; meta?: { changes?: unknown } };
  if (!v || v.success !== true || !Array.isArray(v.results) ||
      v.results.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
      !Number.isSafeInteger(v.meta?.changes) || (v.meta!.changes as number) < 0) {
    throw new NotificationStorageError('Unknown notification receipt');
  }
  return { results: v.results as Record<string, unknown>[], changes: v.meta!.changes as number };
}
function timestamp(value: unknown): Date {
  if (typeof value !== 'string' || !STAMP.test(value)) throw new NotificationStorageError('Invalid notification timestamp receipt');
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) throw new NotificationStorageError('Invalid notification timestamp receipt');
  return date;
}
const fields = {
  id: 'n.id', kind: 'n.kind', attempts: 'n.attempts', createdAt: 'n.created_at',
  streamTitle: 's.title', platform: 's.platform', platformVideoId: 's.platform_video_id',
  thumbnailUrl: 's.thumbnail_url', scheduledStartAt: 's.scheduled_start_at', isHidden: 's.is_hidden',
  channelName: 'c.display_name', channelSlug: 'c.slug', channelAvatarUrl: 'c.avatar_url', accentColor: 'c.accent_color',
};

/** Short D1 ownership replaces the source's transaction held across HTTP.
 * This cannot remove the external-POST/settlement crash window. Unknown writes
 * retain their lease, and are never converted into another outcome command.
 */
export function createD1NotificationStore(binding: Binding): NotificationStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native D1 notification binding is required');
  return {
    storage: 'd1',
    async select(limit, signal) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid notification limit');
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        'WITH payload AS MATERIALIZED(SELECT json_group_array(json_object(' + Object.keys(fields).map(key => "'" + key + "'," + key).join(',') + ')) wire FROM(' +
        'SELECT ' + Object.entries(fields).map(([key, sql]) => sql + ' AS ' + key).join(',') +
        ' FROM public__notification_outbox n JOIN public__stream s ON s.id=n.stream_id JOIN public__channel c ON c.id=s.channel_id WHERE n.settled_at IS NULL ORDER BY n.created_at,n.id LIMIT ?)) ' +
        'SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=131072 THEN wire END wire FROM payload',
      ).bind(Math.min(limit, ROW_CAP + 1)).all(), signal));
      const row = out.results[0];
      if (out.results.length !== 1 || typeof row?.wire !== 'string' || row.bytes !== bytes(row.wire) || (row.bytes as number) > READ_BYTES) throw new NotificationStorageError('Notification selection bound/receipt failed');
      const rows: unknown = JSON.parse(row.wire);
      if (!Array.isArray(rows) || rows.length > ROW_CAP) throw new NotificationStorageError('Notification row bound/receipt failed');
      return rows.map((v: Record<string, unknown>) => {
        if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !UUID.test(v.id) ||
            !['live', 'scheduled'].includes(v.kind as string) || !['youtube', 'twitch'].includes(v.platform as string) ||
            !Number.isInteger(v.attempts) || (v.attempts as number) < 0 || (v.attempts as number) > 2147483647 ||
            ![0, 1].includes(v.isHidden as number) ||
            ['streamTitle', 'platformVideoId', 'channelName', 'channelSlug'].some(key => typeof v[key] !== 'string') ||
            ['thumbnailUrl', 'channelAvatarUrl', 'accentColor'].some(key => v[key] !== null && typeof v[key] !== 'string')) {
          throw new NotificationStorageError('Invalid notification candidate receipt');
        }
        return { ...v, createdAt: timestamp(v.createdAt), scheduledStartAt: v.scheduledStartAt === null ? null : timestamp(v.scheduledStartAt), isHidden: Boolean(v.isHidden) } as PendingCandidate;
      });
    },
    async withClaim(id, deliver, signal) {
      signal?.throwIfAborted();
      if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid notification UUID');
      const owner = crypto.randomUUID(), started = performance.now(), wallStarted = Date.now();
      const ack = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        "INSERT INTO app_notification_claim(notification_id,owner,expires_at) SELECT id,?,(strftime('%Y-%m-%dT%H:%M:%f'," + CLOCK + ",'+30 seconds') || '000Z') FROM public__notification_outbox WHERE id=? AND settled_at IS NULL " +
        'ON CONFLICT(notification_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE app_notification_claim.expires_at<=' + CLOCK +
        ' RETURNING owner,expires_at,' + CLOCK + ' database_now,(SELECT attempts FROM public__notification_outbox WHERE id=notification_id) attempts',
      ).bind(owner, id).all(), signal));
      if (!ack.results.length && ack.changes === 0) return null;
      const claim = ack.results[0];
      if (ack.results.length !== 1 || ack.changes !== 1 || claim?.owner !== owner ||
          !Number.isInteger(claim.attempts) || (claim.attempts as number) < 0 || (claim.attempts as number) > 2147483647) {
        throw new NotificationStorageError('Unknown notification claim receipt; retain ownership');
      }
      const expiresAt = timestamp(claim.expires_at), databaseNow = timestamp(claim.database_now);
      if (expiresAt.valueOf() - databaseNow.valueOf() !== LEASE_MS) throw new NotificationStorageError('Invalid notification lease receipt');
      // Subtract the complete round trip conservatively, without trusting the
      // Node wall clock to agree with database time. Taking the larger elapsed
      // clock also rejects stale ownership after a host suspension or forward
      // wall-clock adjustment; a backward adjustment cannot extend the lease.
      let decided = false;
      const finish = async (outcome: NotificationOutcome | null, message: string | null) => {
        if (decided) throw new NotificationStorageError('Notification outcome already attempted');
        decided = true;
        try {
          if ((outcome !== null && !['sent', 'skipped_stale', 'skipped_hidden', 'failed'].includes(outcome)) ||
              (message !== null && (typeof message !== 'string' || bytes(message) > 16384))) throw new Error('Invalid notification outcome');
          const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.batch([
            binding.prepare('UPDATE public__notification_outbox SET attempts=attempts+1,last_error=?,outcome=?,settled_at=' + (outcome === null ? 'NULL' : CLOCK) +
              ' WHERE id=? AND settled_at IS NULL AND attempts=? AND EXISTS(SELECT 1 FROM app_notification_claim WHERE notification_id=? AND owner=? AND expires_at>' + CLOCK + ') RETURNING id')
              .bind(message, outcome, id, claim.attempts, id, owner),
            binding.prepare('DELETE FROM app_notification_claim WHERE notification_id=? AND owner=? AND expires_at>' + CLOCK + ' AND changes()=1 RETURNING owner').bind(id, owner),
            binding.prepare("SELECT json(CASE WHEN changes()=1 AND ?>" + CLOCK + " THEN '1' ELSE 'notification ownership expired' END) confirmed").bind(claim.expires_at),
          ]));
          if (!Array.isArray(result) || result.length !== 3) throw new Error('Unknown notification settlement');
          const rows = result.map(receipt);
          if (rows[0]!.changes !== 1 || rows[0]!.results.length !== 1 || rows[0]!.results[0]!.id !== id ||
              rows[1]!.changes !== 1 || rows[1]!.results.length !== 1 || rows[1]!.results[0]!.owner !== owner ||
              rows[2]!.results.length !== 1 || rows[2]!.results[0]!.confirmed !== '1') throw new Error('Unknown notification settlement receipt');
        } catch (cause) {
          throw new NotificationStorageError('Unknown native notification settlement; retain ownership', { cause });
        }
      };
      try {
        return await deliver({
          attempts: claim.attempts as number,
          beforeSend(timeoutMs) {
            signal?.throwIfAborted();
            if (decided || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TIMEOUT_MS ||
                Math.max(performance.now() - started, Date.now() - wallStarted) + timeoutMs + TIMEOUT_MS >= LEASE_MS) {
              throw new NotificationStorageError('Notification lease cannot cover HTTP and settlement');
            }
          },
          settle: finish,
          retry: message => finish(null, message),
        });
      } finally {
        if (!decided) {
          // No outcome was attempted (e.g. no webhook). Never clear another
          // owner, and never release after an ambiguous outcome command.
          const released = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
            'DELETE FROM app_notification_claim WHERE notification_id=? AND owner=? RETURNING owner',
          ).bind(id, owner).all()));
          if (released.changes > 1 || released.results.length !== released.changes ||
              released.results.some(row => row.owner !== owner)) throw new NotificationStorageError('Unknown notification release receipt');
        }
      }
    },
    async prune(before) {
      if (!(before instanceof Date) || !Number.isFinite(before.valueOf())) throw new Error('Invalid notification retention cutoff');
      const cutoff = before.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
      receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
        'DELETE FROM public__notification_outbox WHERE settled_at IS NOT NULL AND settled_at<?',
      ).bind(cutoff).run()));
    },
  };
}
