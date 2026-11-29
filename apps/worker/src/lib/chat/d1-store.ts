import type { AnyD1Database } from 'drizzle-orm/d1';
import { encodeJsonb, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NewChatEvent } from '@tsukimi/db';
import type { ChatSnapshot } from './flush';
import { log } from '../log';
import { captureWorkerError } from '../sentry';
import { CHAT_QUARANTINE_AUTO_MARK, CHAT_QUARANTINE_AUTO_RELEASE, CHAT_QUARANTINE_REMAINING } from '../commands/d1-chat-quarantine';
import { ChatStorageOutcomeUnknownError, ChatStorageQuarantinedError, type ChatStore, type ChatStreamRow, type ChatDormantRow, type ChatWindow, type ChatBackfillArgs } from './store';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
/** Native quarantine visibility for /monitor (memory only).
 * open: durable app_chat_quarantine rows at the last continuous selection (null
 * before the first); held: this process's quarantines not yet in that count (not
 * yet durable, or recorded after it was sent); countedAt: epoch ms of that count. */
export interface ChatQuarantineStatus { open: number | null; held: number; countedAt: number | null }
export type D1ChatStore = ChatStore & { quarantineStatus(): ChatQuarantineStatus };
const TIMEOUT_MS = 5000, COMMAND_BYTES = 1048576, READ_BYTES = 131072, EVENT_CAP = 1000;
const ARCHIVE_READ_BYTES = 1048576, ARCHIVE_ROW_CAP = 10000;
// healOrphans: rows one pass may finish, and how long an 'active' row must have
// gone unwritten. The hour is far above the 5-minute heartbeat of a session
// that is still seeing chat.
const ORPHAN_HEAL_CAP = 100, ORPHAN_STALE_MS = 3600000;
const MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Automatic quarantine release (docs/runbook-d1-chat-quarantine.md): default
// delay, releases of one stream in 24 hours after which its quarantines wait
// the capped delay, that delay (never shorter than the configured one), and
// quarantines one selection may release.
const AUTO_RELEASE_MINUTES = 5, AUTO_RELEASE_PER_DAY = 3, AUTO_RELEASE_CAPPED_MINUTES = 30, AUTO_RELEASE_PER_SELECTION = 2;
/** CHAT_QUARANTINE_AUTO_RELEASE_MINUTES: unset = the default, `off` = never, 1–1440 = that delay. Anything else, empty included, is off. */
function autoReleaseMinutes(value: string | undefined): number | null {
  if (value === undefined) return AUTO_RELEASE_MINUTES;
  if (value === 'off') return null;
  if (/^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 1440) return Number(value);
  log.warn('chat.store: invalid CHAT_QUARANTINE_AUTO_RELEASE_MINUTES; automatic quarantine release is off', { value: value.slice(0, 40), expected: '1-1440 or off' });
  return null;
}
const bytes = (value: string) => new TextEncoder().encode(value).length;
function uuid(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid chat UUID');
}
function stamp(value: unknown): string {
  if (!(value instanceof Date) || !Number.isFinite(value.valueOf())) throw new Error('Invalid chat timestamp');
  const iso = value.toISOString();
  if (!/^\d{4}-/.test(iso) || iso.startsWith('0000')) throw new Error('Invalid chat timestamp year');
  return iso.replace(/\.(\d{3})Z$/, '.$1000Z');
}
function wire(value: unknown): string {
  const json = encodeJsonb(value);
  if (bytes(json) > COMMAND_BYTES) throw new Error('Chat command byte bound exceeded');
  return json;
}
function receipt(value: unknown): { results: Record<string, unknown>[]; changes: number } {
  const v = value as { success?: unknown; results?: unknown; meta?: { changes?: unknown } };
  if (!v || v.success !== true || !Array.isArray(v.results) ||
      v.results.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
      !Number.isSafeInteger(v.meta?.changes) || (v.meta?.changes as number) < 0) {
    throw new Error('Unknown chat acknowledgement');
  }
  return { results: v.results as Record<string, unknown>[], changes: v.meta!.changes as number };
}
const fields = {
  id: 'id', streamId: 'stream_id', actionId: 'action_id', eventType: 'event_type',
  authorChannelId: 'author_channel_id', authorDisplayName: 'author_display_name',
  authorPhotoUrl: 'author_photo_url', authorChannelUuid: 'author_channel_uuid',
  isOwner: 'is_owner', isModerator: 'is_moderator', isVerified: 'is_verified',
  message: 'message', amountMicros: 'amount_micros', currency: 'currency',
  bodyBackgroundColor: 'body_background_color', tsEmitted: 'ts_emitted',
  tsOffsetSeconds: 'ts_offset_seconds', rawJson: 'raw_json', createdAt: 'created_at',
};
function events(rows: NewChatEvent[], streamId?: string): string {
  if (!Array.isArray(rows) || rows.length > EVENT_CAP) throw new Error('Chat event row bound exceeded');
  return wire(rows.map(row => {
    if (!row || typeof row !== 'object') throw new Error('Invalid chat event');
    uuid(row.streamId);
    if (streamId !== undefined && row.streamId !== streamId) throw new Error('Mismatched chat flush stream');
    if (row.id !== undefined) uuid(row.id);
    if (row.authorChannelUuid != null) uuid(row.authorChannelUuid);
    for (const field of ['actionId', 'authorChannelId', 'authorDisplayName'] as const) {
      if (typeof row[field] !== 'string') throw new Error('Invalid chat text');
    }
    for (const field of ['authorPhotoUrl', 'message', 'currency', 'bodyBackgroundColor'] as const) {
      if (row[field] != null && typeof row[field] !== 'string') throw new Error('Invalid chat text');
    }
    for (const field of ['isOwner', 'isModerator', 'isVerified'] as const) {
      if (row[field] !== undefined && typeof row[field] !== 'boolean') throw new Error('Invalid chat boolean');
    }
    if (!['superchat', 'super_sticker', 'pinned', 'owner_message', 'moderator_message', 'roster_member_chat'].includes(row.eventType) ||
        (row.amountMicros != null && !Number.isSafeInteger(row.amountMicros)) ||
        (row.tsOffsetSeconds != null && (!Number.isInteger(row.tsOffsetSeconds) || row.tsOffsetSeconds < -2147483648 || row.tsOffsetSeconds > 2147483647))) {
      throw new Error('Invalid chat type or unsafe integer');
    }
    // Serialize only the typed insert columns, retaining explicit optional values.
    return {
      id: row.id ?? crypto.randomUUID(), streamId: row.streamId, actionId: row.actionId, eventType: row.eventType,
      authorChannelId: row.authorChannelId, authorDisplayName: row.authorDisplayName,
      authorPhotoUrl: row.authorPhotoUrl ?? null, authorChannelUuid: row.authorChannelUuid ?? null,
      isOwner: row.isOwner ?? false, isModerator: row.isModerator ?? false, isVerified: row.isVerified ?? false,
      message: row.message ?? null, amountMicros: row.amountMicros ?? null, currency: row.currency ?? null,
      bodyBackgroundColor: row.bodyBackgroundColor ?? null, tsEmitted: stamp(row.tsEmitted),
      tsOffsetSeconds: row.tsOffsetSeconds ?? null, rawJson: encodeJsonb(row.rawJson),
      createdAt: row.createdAt === undefined ? null : stamp(row.createdAt),
    };
  }));
}
function aggregate(snapshot: ChatSnapshot): string {
  const a = snapshot?.aggregate;
  if (!a || !a.scTotalsByCurrency || typeof a.scTotalsByCurrency !== 'object' || Array.isArray(a.scTotalsByCurrency) ||
      Object.values(a.scTotalsByCurrency).some(value => !Number.isSafeInteger(value))) throw new Error('Invalid chat aggregate');
  for (const field of ['totalMessagesSeen', 'uniqueChattersSeen', 'peakMessagesPerMinute'] as const) {
    if (!Number.isInteger(a[field]) || a[field] < -2147483648 || a[field] > 2147483647) throw new Error('Invalid chat aggregate integer');
  }
  return wire({ ...a, scTotalsByCurrency: encodeJsonb(a.scTotalsByCurrency), lastEventTs: snapshot.lastEventTs === null ? null : stamp(snapshot.lastEventTs) });
}
const INSERT = 'INSERT INTO public__chat_event(' + Object.values(fields).join(',') + ') SELECT ' +
  Object.keys(fields).map(key => key === 'createdAt' ? "coalesce(json_extract(value,'$.createdAt')," + CLOCK + ')' : "json_extract(value,'$." + key + "')").join(',') +
  ' FROM json_each(?) WHERE 1 ON CONFLICT(stream_id,action_id) DO NOTHING RETURNING id';

/** Native storage has no scheduler, environment selection or transport retry.
 * Validation and bounds fail before dispatch. Any failure after the batch is
 * dispatched (transport, deadline, missing or malformed receipt) is a
 * ChatStorageOutcomeUnknownError: the batch may have committed, so no caller
 * resubmits it automatically; ingestion stops for reconciliation. A deadline
 * assertion rolls back the batch without adding persistent guard-row writes.
 *
 * Quarantine (app_chat_quarantine, scripts/d1-migration/chat-schema.mjs): every
 * unknown flush outcome is its own quarantine. The stream is held in this
 * store's memory at once under a new quarantine ID, then one idempotent batch
 * records that quarantine's row and finishes the state in error. Automatic
 * selections exclude a stream with any durable or held quarantine, and
 * activation refuses it, so nothing resets the state to be reconciled until an
 * operator has released every one of its quarantines by ID
 * (docs/runbook-d1-chat-quarantine.md). Another process's open quarantine on
 * the same stream is no resolution: each outcome keeps its own row. A record
 * that fails stays held and is retried at the next continuous selection; the
 * hold itself ends with the process. At most one record request per
 * quarantine is in flight: a selection skips a hold whose attempt has not
 * settled. Every attempt of one hold sends the same ID and time, so it cannot
 * revive its quarantine once it is released (the release marker refuses it).
 *
 * Automatic release: a quarantined batch carries its deadline statement, so
 * once that deadline has passed it has either committed or never will. The
 * continuous selection therefore also lists, in the same statement, up to two
 * due quarantines of streams this process does not hold, and releases each with
 * the operator's release batch (marker, delete by quarantine ID, remaining
 * count). A quarantine is due once older than CHAT_QUARANTINE_AUTO_RELEASE_MINUTES
 * (default 5), or the capped delay when its stream was released 3 times in 24
 * hours. The batch checks the cap again itself, so a release that lands after
 * the selection cannot shorten that delay. A failed or unknown release only
 * logs; the next selection lists the quarantine again while it is still open.
 *
 * Visibility (docs/runbook-d1-chat-quarantine.md): quarantineStatus() is memory
 * only. Its durable count rides the continuous selection's own statement, since
 * every D1 statement or batch is a billed Worker request. With one session at a
 * time, Sentry hears of a stream's first 3 quarantines in 24 hours once each, at
 * the first record attempt, and of the next as one capped event; overlapping
 * sessions can each send one capped event, as nothing reserves it. Later ones
 * send nothing and retries only log, because the 5K/month error quota is shared
 * with the web app. With automatic release off every quarantine sends the
 * regular event. The SDK drops an event identical to the one before it, whatever
 * its fields say, so consecutive regular events can reach Sentry as one;
 * quarantineStatus() is the count to trust. The capped event has its own
 * fingerprint per stream for that reason, so a second stream reaching the cap is
 * not lost.
 */
export function createD1ChatStore(binding: Binding): D1ChatStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native D1 binding is required');
  const autoRelease = autoReleaseMinutes(process.env.CHAT_QUARANTINE_AUTO_RELEASE_MINUTES);
  // The explicit null check matters: Math.max(null, 30) is 30, which would
  // release capped streams while automatic release is off.
  const cappedMinutes = autoRelease === null ? null : Math.max(autoRelease, AUTO_RELEASE_CAPPED_MINUTES);
  const cappedCutoff = (now: number) => cappedMinutes === null ? null : stamp(new Date(now - cappedMinutes * 60000));
  const commit = async (commands: { sql: string; params: unknown[]; maxChanges: number }[], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (commands.reduce((n, c) => n + bytes(encodeJsonb(c.params)), 0) > COMMAND_BYTES) throw new Error('Chat command byte bound exceeded');
    const expires = Date.now() + TIMEOUT_MS;
    const statements = [
      ...commands.map(c => binding.prepare(c.sql).bind(...c.params)),
      binding.prepare("SELECT json(CASE WHEN " + MS + " < ? THEN '1' ELSE 'expired chat commit' END) confirmed").bind(expires),
    ];
    try {
      const result = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.batch(statements), signal);
      if (!Array.isArray(result) || result.length !== commands.length + 1) throw new Error('Unknown chat commit acknowledgement');
      const ack = result.map(receipt), end = ack[ack.length - 1]!;
      if (end.results.length !== 1 || end.results[0]!.confirmed !== '1' ||
          commands.some((c, i) => ack[i]!.changes > c.maxChanges)) throw new Error('Unknown chat commit receipt');
      return ack;
    } catch (cause) {
      throw new ChatStorageOutcomeUnknownError(cause);
    }
  };
  const unknown = (message: string) => new ChatStorageOutcomeUnknownError(new Error(message));
  // Quarantines not yet confirmed in D1 by this process. One hold is one
  // unknown outcome: its stream, ID and time are fixed when it is raised.
  // recent: the stream's release markers of the last 24 hours (capped), read back by its record.
  interface Hold { streamId: string; quarantineId: string; reason: string; quarantinedAt: string; attempt: Promise<Recorded> | null; recent: number }
  type Recorded = 'recorded' | 'released' | 'gone';
  const held = new Set<Hold>();
  let open: number | null = null, countedAt: number | null = null;
  // Recorded by this process but not yet in `open`: each waits for a count sent
  // after its record landed (a count sent earlier may have missed it), so a
  // failed selection never reports a quarantine this process knows of as cleared.
  const uncounted = new Map<Hold, number>();
  let recorded = 0;
  // At most once per quarantine ID. The message is fixed so one Sentry issue groups
  // every quarantine and no cause text can match a benign-error pattern; details are fields.
  const report = (hold: Hold, durable: boolean, failure?: unknown) => captureWorkerError(
    'chat.store: chat stream quarantined after an unknown commit outcome',
    new Error('Chat stream quarantined until an operator releases it'),
    { streamId: hold.streamId, quarantineId: hold.quarantineId, durable, reason: hold.reason,
      ...(failure === undefined ? {} : { recordError: failure instanceof Error ? failure.message : String(failure) }),
      inspect: 'tsukimi-worker chat-quarantine --stream-id ' + hold.streamId, autoReleaseAfterMinutes: autoRelease });
  // Sent instead of the event above, by a quarantine that finds the stream exactly
  // at the cap: the next one, or one per session when sessions overlap, since each
  // reads the count for itself. One Sentry issue per stream: without the fingerprint
  // the SDK would drop a second stream's event as a duplicate of the first.
  const reportCapped = (hold: Hold) => captureWorkerError(
    'chat.store: chat stream reached the automatic quarantine release cap',
    new Error('Chat stream quarantine waits for the capped release delay'),
    { streamId: hold.streamId, quarantineId: hold.quarantineId, cappedAfterMinutes: cappedMinutes,
      inspect: 'tsukimi-worker chat-quarantine --stream-id ' + hold.streamId, autoReleaseAfterMinutes: autoRelease },
    ['chat-quarantine-capped', hold.streamId]);
  const holding = (streamId: string) => {
    for (const hold of held) if (hold.streamId === streamId) return true;
    return false;
  };
  // One idempotent batch: insert this quarantine's own row unless an operator
  // already released this ID; finish the state in error while this quarantine
  // is open (the stream refuses new sessions meanwhile, so no newer session can
  // be overwritten); then read back which applies. Any other open quarantine of
  // the stream is irrelevant here. A stream deleted meanwhile records nothing.
  const record = async (hold: Hold, signal?: AbortSignal): Promise<Recorded> => {
    const { streamId, quarantineId, reason, quarantinedAt } = hold;
    const ack = await commit([
      { sql: 'INSERT INTO app_chat_quarantine(quarantine_id,stream_id,reason,quarantined_at) SELECT ?2,?1,?3,?4 WHERE EXISTS(SELECT 1 FROM public__stream WHERE id=?1) ' +
          'AND NOT EXISTS(SELECT 1 FROM app_chat_quarantine_release WHERE stream_id=?1 AND quarantine_id=?2) ON CONFLICT(quarantine_id) DO NOTHING',
        params: [streamId, quarantineId, reason, quarantinedAt], maxChanges: 1 },
      { sql: "UPDATE public__chat_ingest_state SET status='error',ended_at=?2,updated_at=?2,error_message=?1 WHERE stream_id=?3 " +
          'AND EXISTS(SELECT 1 FROM app_chat_quarantine WHERE quarantine_id=?4 AND stream_id=?3)',
        params: [reason, quarantinedAt, streamId, quarantineId], maxChanges: 1 },
      { sql: 'SELECT EXISTS(SELECT 1 FROM app_chat_quarantine WHERE quarantine_id=?2 AND stream_id=?1) recorded,' +
          'EXISTS(SELECT 1 FROM app_chat_quarantine_release WHERE stream_id=?1 AND quarantine_id=?2) released,EXISTS(SELECT 1 FROM public__stream WHERE id=?1) present,' +
          '(SELECT count(*) FROM(SELECT 1 FROM app_chat_quarantine_release WHERE stream_id=?1 AND released_at>?3 LIMIT ' + (AUTO_RELEASE_PER_DAY + 1) + ')) recent',
        params: [streamId, quarantineId, stamp(new Date(Date.now() - 86400000))], maxChanges: 0 },
    ], signal);
    const rows = ack[2]!.results, row = rows[0];
    if (rows.length !== 1 || !row || [row.recorded, row.released, row.present].some(v => v !== 0 && v !== 1) ||
        !Number.isInteger(row.recent) || (row.recent as number) < 0 || (row.recent as number) > AUTO_RELEASE_PER_DAY + 1) throw unknown('Unknown chat quarantine receipt');
    hold.recent = row.recent as number;
    if (row.recorded === 1) return 'recorded';
    if (row.released === 1) return 'released';
    if (row.present === 0) return 'gone';
    // Neither open nor released for this stream (its ID is taken elsewhere):
    // never a resolution, so the hold stays and the stream stays excluded here.
    throw unknown('Unknown chat quarantine receipt');
  };
  // Joins the hold's attempt in flight, or starts one; never a second request.
  // A definite outcome ends the hold, a failure leaves it for the next selection.
  const settle = (hold: Hold, signal?: AbortSignal): Promise<Recorded> =>
    hold.attempt ??= record(hold, signal).then(outcome => {
      held.delete(hold);
      if (outcome === 'recorded') uncounted.set(hold, ++recorded);
      else {
        log.warn('chat.store: quarantine not recorded; hold ended', {
          streamId: hold.streamId, quarantineId: hold.quarantineId, outcome,
          meaning: outcome === 'released' ? 'an operator already released this quarantine' : 'the stream no longer exists',
        });
      }
      return outcome;
    }).finally(() => { hold.attempt = null; });
  const settleHeld = async (signal: AbortSignal) => {
    for (const hold of [...held]) {
      // Still in flight (its acknowledgement may be slow): the stream stays held
      // for this selection, and no duplicate request can outlive a release.
      if (hold.attempt || !held.has(hold)) continue;
      let outcome: Recorded;
      try {
        outcome = await settle(hold, signal);
      } catch (err) {
        // Still held; the next selection retries. One failure ends this pass.
        log.warn('chat.store: quarantine record retry failed; stream stays held in memory', {
          streamId: hold.streamId, quarantineId: hold.quarantineId, error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (outcome === 'recorded') log.info('chat.store: quarantine recorded durably', { streamId: hold.streamId, quarantineId: hold.quarantineId });
    }
  };
  // Quarantines the continuous selection found due: each is released by the
  // operator's batch, which checks the 24-hour cap and capped delay again
  // (earlier releases in this pass included). A release is never retried here;
  // the next selection lists the quarantine again while it is open. One failure
  // ends the pass.
  interface Due { streamId: string; quarantineId: string }
  const releaseDue = async (due: Due[], signal: AbortSignal) => {
    for (const { streamId, quarantineId } of due) {
      // Held here since the selection was sent.
      if (holding(streamId)) continue;
      let row: Record<string, unknown> | undefined, open: unknown;
      try {
        const ack = await commit([
          { sql: CHAT_QUARANTINE_AUTO_MARK, params: [streamId, quarantineId, stamp(new Date(Date.now() - 86400000)), AUTO_RELEASE_PER_DAY - 1, cappedCutoff(Date.now())], maxChanges: 1 },
          { sql: CHAT_QUARANTINE_AUTO_RELEASE, params: [streamId, quarantineId], maxChanges: 1 },
          { sql: CHAT_QUARANTINE_REMAINING, params: [streamId], maxChanges: 0 },
        ], signal);
        const marked = ack[0]!.results[0], remaining = ack[2]!.results;
        row = ack[1]!.results[0];
        // Both rows come from the same quarantine in one transaction, or neither
        // does; each statement returns one row per change.
        if (ack.slice(0, 2).some(r => r.results.length !== r.changes) || !marked !== !row || remaining.length !== 1 ||
            (row && row.quarantine_id !== quarantineId)) throw new Error('Invalid chat quarantine release receipt');
        open = remaining[0]!.open_quarantines;
      } catch (err) {
        log.warn('chat.store: automatic quarantine release outcome unknown; the next selection retries it if it is still open', {
          streamId, quarantineId, error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      // Already released (by an operator since the selection), or capped and not yet past the delay.
      if (!row) continue;
      log.info('chat.store: quarantine released automatically', {
        streamId, quarantineId, quarantinedAt: row.quarantined_at, afterMinutes: Math.floor((Date.now() - Date.parse(row.quarantined_at as string)) / 60000), openQuarantines: open,
      });
    }
  };
  const decodeDue = (value: unknown): Due[] => {
    const rows: unknown = typeof value === 'string' ? JSON.parse(value) : null;
    if (!Array.isArray(rows) || rows.length > AUTO_RELEASE_PER_SELECTION || rows.some(v => !v || typeof v !== 'object')) throw new Error('Chat selection quarantine receipt failed');
    return rows.map(v => {
      uuid(v.stream_id);
      uuid(v.quarantine_id);
      return { streamId: v.stream_id, quarantineId: v.quarantine_id };
    });
  };
  const insert = (rows: NewChatEvent[], streamId?: string) => ({ sql: INSERT, params: [events(rows, streamId)], maxChanges: rows.length });
  // `also` adds scalar columns to the one receipt row, inside the same statement.
  const read = async (sql: string, params: unknown[], columns: string[], cap: number, signal: AbortSignal, byteCap = READ_BYTES, also = '') => {
    signal.throwIfAborted();
    const projection = columns.map(name => "'" + name + "'," + name).join(',');
    const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(
      'WITH payload AS MATERIALIZED(SELECT json_group_array(json_object(' + projection + ')) wire FROM(' + sql + ')) ' +
      'SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=' + byteCap + ' THEN wire END wire' + also + ' FROM payload',
    ).bind(...params).all(), signal));
    const row = out.results[0];
    if (out.results.length !== 1 || typeof row?.wire !== 'string' || row.bytes !== bytes(row.wire) || (row.bytes as number) > byteCap) throw new Error('Chat selection byte bound/receipt failed');
    const rows: unknown = JSON.parse(row.wire);
    if (!Array.isArray(rows) || rows.length > cap || rows.some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error('Chat selection row bound/receipt failed');
    return { rows: rows as Record<string, unknown>[], row };
  };
  const cutoffs = (window: ChatWindow) => {
    if (!window || [window.leadMinutes, window.lagMinutes].some(v => !Number.isSafeInteger(v) || v < 0)) throw new Error('Invalid chat selection window');
    const now = Date.now();
    return [stamp(new Date(now + window.leadMinutes * 60000)), stamp(new Date(now - window.lagMinutes * 60000)), stamp(new Date(now - 21600000))];
  };
  const decodeStream = (row: Record<string, unknown>): ChatStreamRow => {
    uuid(row.id);
    if (typeof row.platform_video_id !== 'string' || typeof row.youtube_channel_id !== 'string' ||
        (row.actual_start_at !== null && (typeof row.actual_start_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.actual_start_at)))) throw new Error('Invalid chat stream receipt');
    const actualStart = row.actual_start_at === null ? null : new Date(row.actual_start_at as string);
    if (actualStart !== null && !Number.isFinite(actualStart.valueOf())) throw new Error('Invalid chat stream timestamp');
    return { id: row.id, platform_video_id: row.platform_video_id, youtube_channel_id: row.youtube_channel_id, actual_start_at: actualStart };
  };
  const selection = 'SELECT s.id,s.platform_video_id,cpl.platform_channel_id youtube_channel_id,s.actual_start_at';
  const joins = " FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN public__channel_platform_link cpl ON cpl.channel_id=c.id AND cpl.platform='youtube' LEFT JOIN public__chat_ingest_state cis ON cis.stream_id=s.id";
  const visible = " WHERE s.platform='youtube' AND s.is_hidden=0 AND s.is_members_only=0 AND c.is_active=1 AND c.review_status='approved'";
  const unquarantined = ' AND NOT EXISTS(SELECT 1 FROM app_chat_quarantine q WHERE q.stream_id=s.id)';
  // The continuous selection runs every reconcile. With the status test inside
  // an OR, SQLite drove it through (platform, platform_video_id) and walked every
  // YouTube stream (≈155K rows read per call in production). The unary + keeps
  // the planner off that index, and the IN (implied by the status test below)
  // lets it reach rooms through (channel_id, status): same rows, a few hundred reads.
  const liveVisible = visible.replace(" WHERE s.platform='youtube'", " WHERE +s.platform='youtube' AND s.status IN ('live','scheduled')");
  const unheld = (row: ChatStreamRow) => !holding(row.id);
  const columns = ['id', 'platform_video_id', 'youtube_channel_id', 'actual_start_at'];
  return {
    storage: 'd1',
    async archived(args: ChatBackfillArgs, signal) {
      signal.throwIfAborted();
      if (!args || !Number.isSafeInteger(args.sinceDays) || args.sinceDays <= 0 || args.sinceDays > 2147483647 ||
          typeof args.redo !== 'boolean' || (args.streamId !== undefined && typeof args.streamId !== 'string') ||
          (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit <= 0))) {
        throw new Error('Invalid archived chat arguments');
      }
      if (args.streamId) {
        // The existing manual override intentionally bypasses automatic filters.
        const streamId = args.streamId.toLowerCase();
        uuid(streamId);
        const { rows } = await read(selection +
          " FROM public__stream s JOIN public__channel_platform_link cpl ON cpl.channel_id=s.channel_id AND cpl.platform='youtube' WHERE s.id=?",
        [streamId], columns, 1, signal, ARCHIVE_READ_BYTES);
        return rows.map(decodeStream);
      }
      const since = stamp(new Date(Date.now() - args.sinceDays * 86400000));
      // Select the complete target snapshot before any replay HTTP. The extra
      // row detects overflow; never process a silently truncated selection.
      const limit = Math.min(args.limit ?? ARCHIVE_ROW_CAP + 1, ARCHIVE_ROW_CAP + 1);
      const { rows } = await read(selection +
        " FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN public__channel_platform_link cpl ON cpl.channel_id=c.id AND cpl.platform='youtube'" + visible + unquarantined +
        " AND s.status='ended' AND s.has_archive=1 AND s.actual_start_at>=?" +
        (args.redo ? '' : " AND NOT EXISTS(SELECT 1 FROM public__chat_ingest_state cis WHERE cis.stream_id=s.id AND cis.status='completed')") +
        ' ORDER BY s.actual_start_at DESC,s.id LIMIT ?', [since, limit], columns, ARCHIVE_ROW_CAP, signal, ARCHIVE_READ_BYTES);
      return rows.map(decodeStream).filter(unheld);
    },
    async live(promoted, window, signal) {
      signal.throwIfAborted();
      if (!Array.isArray(promoted) || promoted.length > 1000) throw new Error('Chat promotion row bound exceeded');
      for (const id of promoted) uuid(id);
      cutoffs(window); // validate before any I/O; recomputed after the retry below
      // The continuous selection runs every reconcile, so it also retries any
      // quarantine record that has not reached D1 yet.
      await settleHeld(signal);
      const now = Date.now();
      const params = [...cutoffs(window), wire(promoted),
        autoRelease === null ? null : stamp(new Date(now - autoRelease * 60000)),
        wire([...new Set([...held].map(hold => hold.streamId))]), stamp(new Date(now - 86400000)), cappedCutoff(now)];
      // The open-quarantine count and the quarantines due for automatic release
      // ride this statement: no request of their own. Each reads one row per open
      // quarantine (none while nothing is quarantined), and each open quarantine
      // also reads its stream's release markers, up to the third of the last 24
      // hours. Records that landed before it was sent are in it; later ones stay held.
      const sent = recorded;
      const { rows, row } = await read(selection + joins + liveVisible + unquarantined +
        " AND (s.status='live' OR (s.status='scheduled' AND ((s.scheduled_start_at IS NOT NULL AND s.scheduled_start_at<?1 AND s.scheduled_start_at>?2 AND (cis.stream_id IS NULL OR cis.status='active' OR cis.updated_at<?3)) OR s.id IN(SELECT value FROM json_each(?4)))))" +
        " ORDER BY (s.status='live') DESC,s.actual_start_at ASC NULLS LAST,s.id LIMIT 1001", params, columns, 1000, signal, READ_BYTES,
      ',(SELECT count(*) FROM app_chat_quarantine) open_quarantines' +
      // A stream's cap check stops at its third marker of the last 24 hours; at the
      // cap the capped cutoff replaces the usual one (both null while release is off).
      ",CASE WHEN EXISTS(SELECT 1 FROM app_chat_quarantine) THEN(SELECT json_group_array(json_object('stream_id',stream_id,'quarantine_id',quarantine_id)) FROM(" +
        'SELECT q.stream_id,q.quarantine_id FROM app_chat_quarantine q WHERE q.stream_id NOT IN(SELECT value FROM json_each(?6))' +
        ' AND q.quarantined_at<CASE WHEN EXISTS(SELECT 1 FROM app_chat_quarantine_release r WHERE r.stream_id=q.stream_id AND r.released_at>?7 LIMIT 1 OFFSET ' + (AUTO_RELEASE_PER_DAY - 1) + ') THEN ?8 ELSE ?5 END' +
        ' ORDER BY q.quarantined_at,q.quarantine_id LIMIT ' + AUTO_RELEASE_PER_SELECTION + ")) ELSE '[]' END due_quarantines");
      if (!Number.isSafeInteger(row.open_quarantines) || (row.open_quarantines as number) < 0) throw new Error('Chat selection quarantine count receipt failed');
      const due = decodeDue(row.due_quarantines);
      open = row.open_quarantines as number;
      countedAt = Date.now();
      for (const [hold, seq] of uncounted) if (seq <= sent) uncounted.delete(hold);
      const streams = rows.map(decodeStream).filter(unheld);
      // A released stream joins the next selection, 30 seconds later.
      if (due.length) await releaseDue(due, signal);
      return streams;
    },
    async dormant(window, signal) {
      const { rows } = await read(selection + ',cis.status ingest_status' + joins + visible + unquarantined +
        " AND s.status='scheduled' AND (s.scheduled_start_at IS NULL OR s.scheduled_start_at>=?1 OR s.scheduled_start_at<=?2) AND (cis.stream_id IS NULL OR cis.status<>'skipped' OR cis.updated_at<?3)" +
        ' ORDER BY s.scheduled_start_at ASC NULLS LAST,s.id LIMIT 60', cutoffs(window), [...columns, 'ingest_status'], 60, signal);
      return rows.map(row => {
        if (row.ingest_status !== null && !['active', 'completed', 'error', 'skipped'].includes(row.ingest_status as string)) throw new Error('Invalid dormant chat status receipt');
        return { ...decodeStream(row), ingest_status: row.ingest_status } as ChatDormantRow;
      }).filter(unheld);
    },
    async heal(streamId, signal) {
      uuid(streamId);
      const now = stamp(new Date());
      await commit([{ sql: "UPDATE public__chat_ingest_state SET status = 'completed',ended_at=?,updated_at=? WHERE stream_id=? AND status='active'", params: [now, now, streamId], maxChanges: 1 }], signal);
    },
    // Ended and hidden streams never reach dormant(), so this is the only heal of
    // a session cut short on one. One read per sweep, plus one UPDATE only when
    // something qualifies. Keep the literal status tests: the read's is what lets
    // the planner use the partial index chat_ingest_state_active_idx. D1 has no
    // statistics, so chat-storage-runtime.test.mjs pins that plan; a plan that
    // starts from the stream table would walk it every sweep. A stream held here
    // is skipped like a running session, as dormant() skips it: its state row
    // belongs to the record that has not landed.
    //
    // A finished row leaves every later pass and a replay needs its ID, so the IDs
    // are logged before the write: a commit whose acknowledgement is lost cannot
    // take them with it. The read and the write are two requests, so the write
    // checks each row again and leaves one that came back to life.
    async healOrphans(excludeIds, signal) {
      for (const id of excludeIds) uuid(id);
      const now = Date.now(), at = stamp(new Date(now)), stale = stamp(new Date(now - ORPHAN_STALE_MS));
      const streamIds = (rows: Record<string, unknown>[]) => rows.map(row => {
        uuid(row.stream_id);
        return row.stream_id;
      });
      const { rows } = await read('SELECT cis.stream_id FROM public__chat_ingest_state cis JOIN public__stream s ON s.id=cis.stream_id ' +
        "WHERE cis.status='active' AND cis.updated_at<?1 AND (s.status='ended' OR s.is_hidden=1) " +
        'AND cis.stream_id NOT IN(SELECT value FROM json_each(?2)) LIMIT ' + ORPHAN_HEAL_CAP,
      [stale, wire([...new Set([...excludeIds, ...[...held].map(hold => hold.streamId)])])], ['stream_id'], ORPHAN_HEAL_CAP, signal);
      if (!rows.length) return [];
      const candidates = streamIds(rows);
      log.info('chat.store: healing orphan active ingest states', { streamIds: candidates });
      const ack = await commit([{ sql: "UPDATE public__chat_ingest_state SET status='completed'," +
        'ended_at=COALESCE((SELECT s.actual_end_at FROM public__stream s WHERE s.id=public__chat_ingest_state.stream_id),?1),updated_at=?1 ' +
        "WHERE stream_id IN(SELECT value FROM json_each(?3)) AND status='active' AND updated_at<?2 " +
        "AND EXISTS(SELECT 1 FROM public__stream s WHERE s.id=public__chat_ingest_state.stream_id AND (s.status='ended' OR s.is_hidden=1)) RETURNING stream_id",
      params: [at, stale, wire(candidates)], maxChanges: ORPHAN_HEAL_CAP }], signal);
      const { results, changes } = ack[0]!;
      if (results.length !== changes) throw unknown('Unknown chat heal acknowledgement');
      return streamIds(results);
    },
    async active(streamId, mode) {
      uuid(streamId);
      if (mode !== 'live' && mode !== 'replay') throw new Error('Invalid chat ingest mode');
      if (holding(streamId)) throw new ChatStorageQuarantinedError(streamId);
      const now = stamp(new Date());
      // The guarded SELECT yields no row while any quarantine of the stream is
      // open, so neither the insert nor the counter-resetting update can run.
      const ack = await commit([{ sql: "INSERT INTO public__chat_ingest_state(stream_id,mode,status,started_at,ended_at,error_message,total_messages_seen,unique_chatters_seen,peak_messages_per_minute,sc_totals_by_currency,events_persisted) " +
        "SELECT ?1,?2,'active',?3,NULL,NULL,0,0,0,'{}',0 WHERE NOT EXISTS(SELECT 1 FROM app_chat_quarantine WHERE stream_id=?1) " +
        "ON CONFLICT(stream_id) DO UPDATE SET mode=excluded.mode,status='active',started_at=excluded.started_at,ended_at=NULL,error_message=NULL," +
        "total_messages_seen=0,unique_chatters_seen=0,peak_messages_per_minute=0,sc_totals_by_currency='{}',events_persisted=0,updated_at=excluded.started_at", params: [streamId, mode, now], maxChanges: 1 }]);
      // A confirmed receipt with no change is the quarantine, not an unknown outcome.
      if (ack[0]!.changes === 0) throw new ChatStorageQuarantinedError(streamId);
      if (ack[0]!.changes !== 1) throw unknown('Unknown chat active acknowledgement');
    },
    async finish(streamId, status, message) {
      uuid(streamId);
      if (!['completed', 'skipped', 'error'].includes(status) || (status !== 'completed' && typeof message !== 'string')) throw new Error('Invalid chat final state');
      const now = stamp(new Date()), error = status === 'error' ? message!.slice(0, 500) : message;
      await commit([{ sql: 'UPDATE public__chat_ingest_state SET status=?,ended_at=?,updated_at=?' +
        (status === 'completed' ? '' : ',error_message=?') + ' WHERE stream_id=?',
      params: [status, now, now, ...(status === 'completed' ? [] : [error]), streamId], maxChanges: 1 }]);
    },
    async quarantine(streamId, reason) {
      uuid(streamId);
      if (typeof reason !== 'string' || !reason) throw new Error('Invalid chat quarantine reason');
      // Code points, so the 500-character CHECK holds and no surrogate is split.
      const text = Array.from(reason).slice(0, 500).join('');
      // Always a new quarantine, even for a stream already held or recorded: one
      // shared ID would let a single release cover an outcome nobody reviewed.
      const hold: Hold = { streamId, quarantineId: crypto.randomUUID(), reason: text, quarantinedAt: stamp(new Date()), attempt: null, recent: 0 };
      held.add(hold);
      // Not cancelled by the session signal: shutdown must still record it.
      // This first attempt is the only one that can reach Sentry; selections retry it.
      let outcome: Recorded;
      try {
        outcome = await settle(hold);
      } catch (err) {
        report(hold, false, err);
        throw err;
      }
      if (outcome !== 'recorded') return;
      if (autoRelease === null || hold.recent < AUTO_RELEASE_PER_DAY) report(hold, true);
      else if (hold.recent === AUTO_RELEASE_PER_DAY) reportCapped(hold);
    },
    quarantineStatus: () => ({ open, held: held.size + uncounted.size, countedAt }),
    async flush(streamId, rows, snapshot) {
      uuid(streamId);
      if (!Array.isArray(rows)) throw new Error('Invalid chat rows');
      const writes = rows.length ? [insert(rows, streamId)] : [];
      const values = aggregate(snapshot);
      writes.push({ sql: 'UPDATE public__chat_ingest_state SET ' +
        "total_messages_seen=json_extract(?1,'$.totalMessagesSeen'),unique_chatters_seen=json_extract(?1,'$.uniqueChattersSeen'),peak_messages_per_minute=json_extract(?1,'$.peakMessagesPerMinute')," +
        "sc_totals_by_currency=json_extract(?1,'$.scTotalsByCurrency'),last_event_ts=coalesce(json_extract(?1,'$.lastEventTs'),last_event_ts),updated_at=?2" +
        // changes() is the immediately preceding INSERT's direct count, excluding triggers.
        (rows.length ? ',events_persisted=events_persisted+changes()' : '') + ' WHERE stream_id=?3',
      params: [values, stamp(new Date()), streamId], maxChanges: 1 });
      const ack = await commit(writes);
      if (rows.length && ack[0]!.results.length !== ack[0]!.changes) throw unknown('Unknown chat insert acknowledgement');
    },
    async persistEvents(rows) {
      if (!Array.isArray(rows)) throw new Error('Invalid chat rows');
      if (!rows.length) return 0;
      const ack = await commit([insert(rows)]);
      if (ack[0]!.results.length !== ack[0]!.changes) throw unknown('Unknown chat insert acknowledgement');
      return ack[0]!.changes;
    },
    async roster() {
      const out = receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare("WITH payload AS MATERIALIZED(SELECT json_group_array(json_object('channel_id',channel_id,'platform_channel_id',platform_channel_id)) wire FROM(" +
        "SELECT cpl.channel_id,cpl.platform_channel_id FROM public__channel_platform_link cpl JOIN public__channel c ON c.id=cpl.channel_id WHERE cpl.platform='youtube' AND c.is_active=1 AND c.review_status='approved' ORDER BY cpl.channel_id LIMIT 1001)) " +
        'SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=131072 THEN wire END wire FROM payload').all()));
      const row = out.results[0];
      if (out.results.length !== 1 || typeof row?.wire !== 'string' || row.bytes !== bytes(row.wire) || (row.bytes as number) > READ_BYTES) throw new Error('Chat roster byte bound/receipt failed');
      const rows: unknown = JSON.parse(row.wire);
      if (!Array.isArray(rows) || rows.length > 1000 || rows.some(v => !v || typeof v.channel_id !== 'string' || !UUID.test(v.channel_id) || typeof v.platform_channel_id !== 'string')) throw new Error('Chat roster row bound/receipt failed');
      return rows;
    },
  };
}
