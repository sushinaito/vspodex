import type {AnyD1Database} from 'drizzle-orm/d1';
import {prepareChannelSnapshot, type PreparedChannelSnapshot, type ApplySnapshotArgs, type ApplySnapshotResult} from './ingest';
import type {PollIdentity} from './poll-lease';
import {encodeJsonb} from './values';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const identity = 'id=? AND channel_id=? AND platform=? AND platform_channel_id=?';
export async function prepareWebsubSnapshot(row: PollIdentity, args: ApplySnapshotArgs, options: {id?: string; issuedAt?: Date} = {}): Promise<PreparedChannelSnapshot> {
  if (!row || !uuid.test(row.link_id) || !uuid.test(row.channel_id) || row.platform !== 'youtube' || typeof row.platform_channel_id !== 'string' || !row.platform_channel_id || bytes(row.platform_channel_id) > 2048 || args.channelId !== row.channel_id || args.platform !== row.platform) throw new Error('WebSub snapshot identity mismatch');
  const base = await prepareChannelSnapshot(args, options);
  const websub = {link_id: row.link_id, channel_id: row.channel_id, platform: row.platform, platform_channel_id: row.platform_channel_id};
  const payload = encodeJsonb({...JSON.parse(base.payload), websub});
  if (bytes(payload) > 1_048_576) throw new Error('WebSub snapshot exceeds 1 MiB');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Object.freeze({id: base.id, payload, requestHash: [...new Uint8Array(hash)].map(v => v.toString(16).padStart(2, '0')).join('')});
}

/** Inline callback snapshots coexist with a poll lease. They publish cadence
 * atomically, without releasing that lease or claiming a successful full poll.
 * Retain the exact prepared command to reconcile an uncertain acknowledgement.
 */
export async function applyWebsubSnapshot(binding: Binding, command: PreparedChannelSnapshot): Promise<ApplySnapshotResult | null> {
  if (typeof command.payload !== 'string' || bytes(command.payload) > 1_048_576) throw new Error('Invalid prepared WebSub snapshot');
  const input = JSON.parse(command.payload);
  if (!input.websub || !Array.isArray(input.streams) || input.streams.length > 1000) throw new Error('Invalid prepared WebSub snapshot');
  const at = new Date(input.issuedAt);
  const canonical = await prepareWebsubSnapshot(input.websub, {...input, streams: input.streams.map((s: Record<string, unknown>) => ({...s,
    scheduledStartAt: s.scheduledStartAt === null ? null : new Date(s.scheduledStartAt as string),
    actualStartAt: s.actualStartAt === null ? null : new Date(s.actualStartAt as string),
    actualEndAt: s.actualEndAt === null ? null : new Date(s.actualEndAt as string),
  }))}, {id: command.id, issuedAt: at});
  if (canonical.payload !== command.payload || canonical.requestHash !== command.requestHash) throw new Error('Invalid prepared WebSub payload');
  const w = input.websub;
  const expires = new Date(at.valueOf() + 600_000).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  const results = await binding.batch([
    binding.prepare(`DELETE FROM app_ingest_operation WHERE id IN (
      SELECT id FROM app_ingest_operation WHERE expires_at<=${clock} ORDER BY expires_at LIMIT 256)`),
    binding.prepare(`INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,websub)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM public__channel_platform_link WHERE ${identity})
        OR EXISTS(SELECT 1 FROM app_ingest_operation WHERE id=?)
      ON CONFLICT(id) DO UPDATE SET request_hash=NULL WHERE request_hash<>excluded.request_hash`)
      .bind(command.id, command.requestHash, command.payload, expires, encodeJsonb(w), w.link_id, w.channel_id, w.platform, w.platform_channel_id, command.id),
    binding.prepare('UPDATE app_ingest_operation SET websub=NULL WHERE id=? AND websub IS NOT NULL').bind(command.id),
    binding.prepare('SELECT request_hash,result,websub FROM app_ingest_operation WHERE id=?').bind(command.id),
  ]);
  if (results.length !== 4 || results.some((r: {success?: boolean}) => !r.success)) throw new Error('Unknown WebSub snapshot outcome');
  const rows = results[3]?.results as Array<{request_hash: string; result: string; websub: string | null}>;
  if (!Array.isArray(rows) || rows.length > 1) throw new Error('Unknown WebSub snapshot outcome');
  if (!rows.length) {
    if (results[1]?.meta?.changes !== 0 || results[2]?.meta?.changes !== 0) throw new Error('Unknown WebSub snapshot outcome');
    return null;
  }
  const receipt = rows[0]!;
  if (receipt.request_hash !== command.requestHash || receipt.websub !== null || typeof receipt.result !== 'string') throw new Error('Invalid WebSub snapshot receipt');
  const result = JSON.parse(receipt.result);
  for (const key of ['liveCount', 'scheduledCount', 'imminentScheduledCount', 'inserted', 'updated', 'transitions', 'visibleChanges']) {
    if (!Number.isInteger(result[key]) || result[key] < 0 || result[key] > 2000) throw new Error('Invalid WebSub snapshot counters');
  }
  return result;
}
