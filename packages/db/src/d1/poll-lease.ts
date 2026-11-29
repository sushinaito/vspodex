import type {AnyD1Database} from 'drizzle-orm/d1';
import type {Platform} from '../schema';
import {prepareChannelSnapshot, type ApplySnapshotArgs, type ApplySnapshotResult, type PreparedChannelSnapshot} from './ingest';
import {encodeJsonb} from './values';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
export interface PollIdentity {
  link_id: string;
  channel_id: string;
  platform: Platform;
  platform_channel_id: string;
}
export interface ClaimedPoll {
  owner: string;
  expiresAt: string;
  databaseNow: string;
}
export type PollFailure = 'quota_deferred' | 'adapter_failed' | 'write_failed';
/** `retryEarly` (provider failures only) keeps last_polled_at untouched so the
 * link stays at the head of the due queue, as the PostgreSQL poll does. */
export type PollAttempt = {snapshot: ApplySnapshotArgs} | {outcome: PollFailure; retryEarly?: boolean};
export type OwnedPollResult = {outcome: 'success'; snapshot: ApplySnapshotResult} | {outcome: PollFailure; snapshot: null};
export type PreparedOwnedPoll = PreparedChannelSnapshot;
export const POLL_LEASE_SECONDS = 45;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const failures = new Set<PollFailure>(['quota_deferred', 'adapter_failed', 'write_failed']);
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
function validateIdentity(row: PollIdentity, owner: string) {
  if (!row || !uuid.test(row.link_id) || !uuid.test(row.channel_id) || !uuid.test(owner) ||
      !['youtube', 'twitch'].includes(row.platform) || typeof row.platform_channel_id !== 'string' ||
      !row.platform_channel_id || bytes(row.platform_channel_id) > 2048) throw new Error('Invalid poll identity');
}
const identity = `l.id=? AND l.channel_id=? AND l.platform=? AND l.platform_channel_id=?
  AND c.is_active=1 AND c.review_status='approved'`;
const identityValues = (row: PollIdentity) => [row.link_id, row.channel_id, row.platform, row.platform_channel_id];
async function digest(payload: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(hash)].map(v => v.toString(16).padStart(2, '0')).join('');
}

/** One committed conditional update, before any provider HTTP. Unknown results
 * propagate; repeating a claim neither recovers nor renews an existing lease.
 * All native pollers use leases; D1 cannot hold a transaction across HTTP.
 */
export async function claimPoll(binding: Binding, row: PollIdentity, owner = crypto.randomUUID()): Promise<ClaimedPoll | null> {
  validateIdentity(row, owner);
  const response = await binding.prepare(`UPDATE public__channel_platform_link
    SET poll_lease_owner=?,poll_lease_expires_at=(strftime('%Y-%m-%dT%H:%M:%f',${clock},'+${POLL_LEASE_SECONDS} seconds')||'000Z')
    WHERE id IN (SELECT l.id FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
      WHERE ${identity} AND (l.poll_lease_expires_at IS NULL OR l.poll_lease_expires_at<=${clock})
        AND (l.last_polled_at IS NULL OR l.last_polled_at<(strftime('%Y-%m-%dT%H:%M:%f',${clock},'-'||l.poll_interval_seconds||' seconds')||'000Z')))
    RETURNING poll_lease_owner AS owner,poll_lease_expires_at AS expiresAt,${clock} AS databaseNow`)
    .bind(owner, ...identityValues(row)).all<ClaimedPoll>();
  if (!response.success || !Array.isArray(response.results) || response.results.length > 1) throw new Error('Unknown poll claim outcome');
  const result = response.results[0];
  if (!result) {
    if (response.meta?.changes !== 0) throw new Error('Unknown poll claim outcome');
    return null;
  }
  if (result.owner !== owner || typeof result.expiresAt !== 'string' || typeof result.databaseNow !== 'string') throw new Error('Unknown poll claim outcome');
  return result;
}

/** Prepare once. A known provider/data failure can settle cadence without a
 * snapshot. Never turn an ambiguous write into a new failure command: first
 * reconcile the original command, whose receipt owns its effects.
 */
export async function prepareOwnedPoll(
  row: PollIdentity, owner: string, attempt: PollAttempt,
  options: {id?: string; issuedAt?: Date} = {},
): Promise<PreparedOwnedPoll> {
  validateIdentity(row, owner);
  if (!attempt || typeof attempt !== 'object') throw new Error('Invalid poll attempt');
  const success = 'snapshot' in attempt;
  if (!success && !failures.has(attempt.outcome)) throw new Error('Invalid poll outcome');
  // Absent and false are the same envelope, so existing receipts stay canonical.
  const retryEarly = !success && attempt.retryEarly !== undefined && attempt.retryEarly !== false;
  if (retryEarly && (attempt.retryEarly !== true || attempt.outcome === 'write_failed')) throw new Error('Invalid poll early retry');
  const args = success ? attempt.snapshot : {channelId: row.channel_id, platform: row.platform, streams: [], skipOrphanReconciliation: true};
  if (!args || args.channelId !== row.channel_id || args.platform !== row.platform) throw new Error('Poll snapshot identity mismatch');
  const base = await prepareChannelSnapshot(args, options);
  const poll = {link_id: row.link_id, channel_id: row.channel_id, platform: row.platform, platform_channel_id: row.platform_channel_id, owner, outcome: success ? 'success' : attempt.outcome,
    ...(retryEarly ? {retry_early: true} : {})};
  const payload = encodeJsonb({...JSON.parse(base.payload), poll});
  if (bytes(payload) > 1_048_576) throw new Error('Poll payload exceeds 1 MiB');
  return Object.freeze({id: base.id, requestHash: await digest(payload), payload});
}

/** Fenced ingestion, cadence and release share one atomic batch. The final
 * statement rechecks database time AFTER ingestion, so expiry or any late
 * failure rolls back every effect. Receipt replay does not touch a newer lease.
 */
export async function applyOwnedPoll(binding: Binding, command: PreparedOwnedPoll): Promise<OwnedPollResult | null> {
  if (typeof command.payload !== 'string' || bytes(command.payload) > 1_048_576) throw new Error('Invalid prepared poll payload');
  const input = JSON.parse(command.payload);
  const poll = input.poll;
  if (!poll || !Array.isArray(input.streams) || input.streams.length > 1000) throw new Error('Invalid prepared poll');
  const attempt: PollAttempt = poll.outcome === 'success' ? {snapshot: {...input, streams: input.streams.map((s: Record<string, unknown>) => ({...s,
    scheduledStartAt: s.scheduledStartAt === null ? null : new Date(s.scheduledStartAt as string),
    actualStartAt: s.actualStartAt === null ? null : new Date(s.actualStartAt as string),
    actualEndAt: s.actualEndAt === null ? null : new Date(s.actualEndAt as string),
  }))}} : {outcome: poll.outcome, ...(poll.retry_early === undefined ? {} : {retryEarly: poll.retry_early})};
  const at = new Date(input.issuedAt);
  const canonical = await prepareOwnedPoll(poll, poll.owner, attempt, {id: command.id, issuedAt: at});
  if (canonical.payload !== command.payload || canonical.requestHash !== command.requestHash) throw new Error('Invalid prepared poll payload');
  const expires = new Date(at.valueOf() + 600_000).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  const response = await binding.batch([
    binding.prepare(`DELETE FROM app_ingest_operation WHERE id IN (
      SELECT id FROM app_ingest_operation WHERE expires_at<=${clock} ORDER BY expires_at LIMIT 256)`),
    binding.prepare(`INSERT INTO app_ingest_operation(id,request_hash,input,expires_at,poll)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
        WHERE ${identity} AND l.poll_lease_owner=? AND l.poll_lease_expires_at>${clock})
        OR EXISTS(SELECT 1 FROM app_ingest_operation WHERE id=?)
      ON CONFLICT(id) DO UPDATE SET request_hash=NULL WHERE request_hash<>excluded.request_hash`)
      .bind(command.id, command.requestHash, command.payload, expires, encodeJsonb(poll), ...identityValues(poll), poll.owner, command.id),
    binding.prepare('UPDATE app_ingest_operation SET poll=NULL WHERE id=? AND poll IS NOT NULL').bind(command.id),
    binding.prepare('SELECT request_hash,result,poll FROM app_ingest_operation WHERE id=?').bind(command.id),
  ]);
  if (response.length !== 4 || response.some((r: {success?: boolean}) => !r.success)) throw new Error('Unknown poll outcome; reconcile the original command');
  const receipts = response[3]?.results as Array<{request_hash: string; result: string; poll: string | null}>;
  if (!Array.isArray(receipts) || receipts.length > 1) throw new Error('Unknown poll outcome; reconcile the original command');
  if (!receipts.length) {
    if (response[1]?.meta?.changes !== 0 || response[2]?.meta?.changes !== 0) throw new Error('Unknown poll outcome; reconcile the original command');
    return null;
  }
  const receipt = receipts[0]!;
  if (receipt.request_hash !== command.requestHash || receipt.poll !== null || typeof receipt.result !== 'string') throw new Error('Invalid poll receipt; reconcile the original command');
  const result = JSON.parse(receipt.result);
  if (poll.outcome !== 'success') {
    if (result.outcome !== poll.outcome) throw new Error('Invalid poll failure receipt');
    return {outcome: poll.outcome, snapshot: null};
  }
  for (const key of ['liveCount', 'scheduledCount', 'imminentScheduledCount', 'inserted', 'updated', 'transitions', 'visibleChanges']) {
    if (!Number.isInteger(result[key]) || result[key] < 0 || result[key] > 2000) throw new Error('Invalid poll snapshot receipt');
  }
  return {outcome: 'success', snapshot: result};
}
