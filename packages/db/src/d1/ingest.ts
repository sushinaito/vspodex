import type {AnyD1Database} from 'drizzle-orm/d1';
import type {ApplySnapshotArgs, ApplySnapshotResult} from '../ingest';
export type {ApplySnapshotArgs, ApplySnapshotResult} from '../ingest';
import {isTwitchSchedulePlaceholder} from '@tsukimi/platform';
import {usablePlatformAvatarUrl} from '../avatar';
import {classifyTopic} from '../topic';
import {youtubeEvidence} from '../youtube-lifecycle';
import {encodeJsonb} from './values';
import {titleObservationHash} from './title-observation';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
type TimeField = 'scheduledStartAt' | 'actualStartAt' | 'actualEndAt';
type WireInput = Omit<ApplySnapshotArgs, 'streams'> & {issuedAt: string;
  streams: Array<Omit<ApplySnapshotArgs['streams'][number], TimeField> & Record<TimeField, string | null>>};
export interface PreparedChannelSnapshot {
  readonly id: string;
  readonly requestHash: string;
  readonly payload: string;
}
const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function timestamp(value: Date | null): string | null {
  if (value === null) return null;
  if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) throw new Error('Invalid snapshot timestamp');
  const iso = value.toISOString();
  if (!/^\d{4}-/.test(iso) || iso.startsWith('0000-')) throw new Error('Snapshot timestamp year out of range');
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}
function text(value: unknown, nullable = true): string | null {
  if (nullable && value === null) return null;
  if (typeof value !== 'string') throw new Error('Invalid snapshot text');
  return value;
}
function operationId(at: Date): string {
  const stamp = at.valueOf().toString(16).padStart(12, '0');
  const random = crypto.randomUUID();
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7' + random.slice(15);
}
function checkOperationId(id: string, at: Date) {
  if (!uuidPattern.test(id) || id[14] !== '7' ||
      id.replaceAll('-', '').slice(0, 12) !== at.valueOf().toString(16).padStart(12, '0')) {
    throw new Error('Snapshot operation id must bind its original issue time');
  }
}
async function hash(payload: string): Promise<string> {
  const value = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(value)].map(v => v.toString(16).padStart(2, '0')).join('');
}

/** Prepare once and keep this command until its outcome is known. UUIDv7 binds
 * the issue time so an expired receipt cannot be replayed with a newer clock.
 * Preparation has no database or provider access.
 */
export async function prepareChannelSnapshot(
  args: ApplySnapshotArgs,
  options: {id?: string; issuedAt?: Date} = {},
): Promise<PreparedChannelSnapshot> {
  const issuedAt = options.issuedAt ?? new Date();
  const issued = timestamp(issuedAt)!;
  const id = options.id ?? operationId(issuedAt);
  checkOperationId(id, issuedAt);
  if (!uuidPattern.test(args.channelId) || !['youtube', 'twitch'].includes(args.platform) ||
      !Array.isArray(args.streams) || args.streams.length > 1000) throw new Error('Invalid snapshot identity or row bound');
  const seen = new Set<string>();
  const streams = args.streams.filter(s => !(args.platform === 'twitch' && s.status === 'scheduled' && isTwitchSchedulePlaceholder(s.platformVideoId))).map(s => {
    const video = text(s.platformVideoId, false)!;
    if (!video || seen.has(video)) throw new Error('Duplicate or empty snapshot video identity');
    seen.add(video);
    if (!['scheduled', 'live', 'ended'].includes(s.status) || typeof s.isMembersOnly !== 'boolean' || typeof s.hasArchive !== 'boolean') {
      throw new Error('Invalid snapshot status or boolean');
    }
    if (s.concurrentViewers !== null && (!Number.isInteger(s.concurrentViewers) || s.concurrentViewers < 0 || s.concurrentViewers > 2_147_483_647)) {
      throw new Error('Invalid snapshot viewer count');
    }
    const title = text(s.title, false)!;
    return {platformVideoId: video, title, titleObservedHash: titleObservationHash(title), description: text(s.description), status: s.status,
      scheduledStartAt: timestamp(s.scheduledStartAt), actualStartAt: timestamp(s.actualStartAt), actualEndAt: timestamp(s.actualEndAt),
      concurrentViewers: s.concurrentViewers, thumbnailUrl: text(s.thumbnailUrl), isMembersOnly: s.isMembersOnly, hasArchive: s.hasArchive,
      gameNameRaw: text(s.gameNameRaw), topicSlug: classifyTopic(s), evidence: youtubeEvidence(s)};
  });
  const meta = args.channelMeta;
  const payload = encodeJsonb({issuedAt: issued, channelId: args.channelId, platform: args.platform, streams,
    skipOrphanReconciliation: args.skipOrphanReconciliation === true,
    channelMeta: {description: meta?.description ? text(meta.description) : null,
      avatarUrl: usablePlatformAvatarUrl(meta?.avatarUrl ? text(meta.avatarUrl) : null),
      bannerUrl: meta?.bannerUrl ? text(meta.bannerUrl) : null}});
  if (byteLength(payload) > 1_048_576) throw new Error('Snapshot payload exceeds 1 MiB');
  return Object.freeze({id, requestHash: await hash(payload), payload});
}

/** All decisions and side effects run under one D1 transaction. No pre-read,
 * optimistic retry, callback transaction, PostgreSQL fallback or notification
 * dispatch. A failed/ambiguous batch propagates; reconcile the SAME command.
 */
export async function applyChannelSnapshot(binding: Binding, command: PreparedChannelSnapshot): Promise<ApplySnapshotResult> {
  if (typeof command.payload !== 'string' || byteLength(command.payload) > 1_048_576) throw new Error('Invalid prepared snapshot payload');
  const input = JSON.parse(command.payload) as WireInput;
  const at = new Date(input.issuedAt);
  if (timestamp(at) !== input.issuedAt || !Array.isArray(input.streams) || input.streams.length > 1000) throw new Error('Invalid prepared snapshot');
  // A matching digest only proves identity, not validity. Reconstruct the
  // canonical command through the same whitelist and value/derived-field gates.
  const canonical = await prepareChannelSnapshot({channelId: input.channelId, platform: input.platform,
    channelMeta: input.channelMeta, skipOrphanReconciliation: input.skipOrphanReconciliation,
    streams: input.streams.map(s => ({...s,
      scheduledStartAt: s.scheduledStartAt === null ? null : new Date(s.scheduledStartAt),
      actualStartAt: s.actualStartAt === null ? null : new Date(s.actualStartAt),
      actualEndAt: s.actualEndAt === null ? null : new Date(s.actualEndAt),
    }))}, {id: command.id, issuedAt: at});
  if (canonical.payload !== command.payload || canonical.requestHash !== command.requestHash) throw new Error('Invalid prepared snapshot payload');
  const results = await binding.batch([
    binding.prepare(`DELETE FROM app_ingest_operation WHERE id IN (
      SELECT id FROM app_ingest_operation WHERE expires_at <= (strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')
      ORDER BY expires_at LIMIT 256)`),
    binding.prepare(`INSERT INTO app_ingest_operation(id,request_hash,input,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET request_hash=NULL WHERE request_hash<>excluded.request_hash`).bind(command.id, command.requestHash, command.payload, timestamp(new Date(at.valueOf() + 600_000))),
    binding.prepare('SELECT result,request_hash FROM app_ingest_operation WHERE id=?').bind(command.id),
  ]);
  const receipt = results[2]?.results?.[0] as {result?: string; request_hash?: string} | undefined;
  if (results.length !== 3 || results.some((r: {success?: boolean}) => !r.success) || receipt?.request_hash !== command.requestHash || typeof receipt.result !== 'string') {
    throw new Error('Unknown snapshot outcome; reconcile the original command');
  }
  const result = JSON.parse(receipt.result) as ApplySnapshotResult;
  for (const key of ['liveCount', 'scheduledCount', 'imminentScheduledCount', 'inserted', 'updated', 'transitions', 'visibleChanges'] as const) {
    if (!Number.isInteger(result[key]) || result[key] < 0 || result[key] > 2000) throw new Error('Invalid snapshot receipt; reconcile the original command');
  }
  return result;
}
