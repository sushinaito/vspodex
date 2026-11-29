import { readRows, uuid, writeBatch, type CommandBinding } from './d1-receipt';

export interface ChatQuarantineState {
  status: string;
  mode: string;
  totalMessagesSeen: number;
  uniqueChattersSeen: number;
  peakMessagesPerMinute: number;
  scTotalsByCurrency: Record<string, number>;
  eventsPersisted: number;
  lastEventTs: string | null;
  startedAt: string;
  endedAt: string | null;
  errorMessage: string | null;
}
/** One quarantine: one unknown commit outcome, named by the worker's quarantine ID. */
export interface ChatQuarantineRecord {
  quarantineId: string;
  reason: string;
  quarantinedAt: string;
}
export interface ChatQuarantineRelease extends ChatQuarantineRecord {
  releasedAt: string;
}
export interface ChatQuarantineReleased extends ChatQuarantineRelease {
  /** Open quarantines the stream still has, counted in the release batch. */
  openQuarantines: number;
}
/** Most open quarantines one report lists; `openQuarantines` counts them all. */
export const CHAT_QUARANTINE_LISTED = 20;
export interface ChatQuarantineReport {
  streamId: string;
  /** The stream's open quarantines, oldest first, at most CHAT_QUARANTINE_LISTED. */
  quarantines: ChatQuarantineRecord[];
  /** Every open quarantine of the stream; it stays blocked while this is above zero. */
  openQuarantines: number;
  /** The quarantine named by inspect's `quarantineId`, while it is open for this stream (listed or not). */
  requested: ChatQuarantineRecord | null;
  /** The quarantine named by inspect's `quarantineId`, when an operator already released it. */
  released: ChatQuarantineRelease | null;
  /** chat_ingest_state, whose counters are per session (they are not the stream total). */
  state: ChatQuarantineState | null;
  /** chat_event rows stored for the stream across every session. */
  storedEvents: number;
}

/**
 * Native storage for `chat-quarantine`. `inspect` is one bounded read: the
 * stream's open quarantines (a page of CHAT_QUARANTINE_LISTED, oldest first,
 * and their total), its state, its own chat_event count (one index range) and,
 * given a quarantine ID, whether that quarantine is open or already released.
 * `release` is one atomic batch that deletes only the quarantine with the
 * given ID, leaving a release marker for it, and counts what remains open, so
 * a repeated release is a no-op and can never delete another quarantine.
 * Neither touches the chat state or events. The daemon never calls them; its
 * automatic release (createD1ChatStore) sends the same three statements, with
 * its cap checked inside the batch (CHAT_QUARANTINE_AUTO_MARK below).
 */
export interface ChatQuarantineStore {
  chatQuarantineStorage: 'd1';
  inspect(streamId: string, signal?: AbortSignal, quarantineId?: string): Promise<ChatQuarantineReport | null>;
  release(streamId: string, quarantineId: string, signal?: AbortSignal): Promise<ChatQuarantineReleased | null>;
}

// ?1 is the stream throughout, so no subquery is correlated.
const INSPECT = `SELECT s.id stream_id,
 (SELECT json_group_array(json_object('quarantine_id',quarantine_id,'reason',reason,'quarantined_at',quarantined_at)) FROM
  (SELECT quarantine_id,reason,quarantined_at FROM app_chat_quarantine WHERE stream_id=?1 ORDER BY quarantined_at,quarantine_id LIMIT ${CHAT_QUARANTINE_LISTED})) listed,
 (SELECT count(*) FROM app_chat_quarantine WHERE stream_id=?1) open_quarantines,
 q.quarantine_id requested_id,q.reason requested_reason,q.quarantined_at requested_quarantined_at,
 r.quarantine_id released_id,r.reason released_reason,r.quarantined_at released_quarantined_at,r.released_at,
 cis.status,cis.mode,cis.total_messages_seen,cis.unique_chatters_seen,
 cis.peak_messages_per_minute,cis.sc_totals_by_currency,cis.events_persisted,cis.last_event_ts,cis.started_at,cis.ended_at,cis.error_message,
 (SELECT count(*) FROM public__chat_event e WHERE e.stream_id=?1) stored_events
 FROM public__stream s LEFT JOIN app_chat_quarantine q ON q.quarantine_id=?2 AND q.stream_id=s.id
 LEFT JOIN app_chat_quarantine_release r ON r.stream_id=s.id AND r.quarantine_id=?2
 LEFT JOIN public__chat_ingest_state cis ON cis.stream_id=s.id WHERE s.id=?1`;
// Each reason is at most 500 characters, so the page stays far below this.
const INSPECT_BYTES = 131072;
// The marker is written only from the row being deleted, in the same batch.
export const CHAT_QUARANTINE_MARK = `INSERT INTO app_chat_quarantine_release(stream_id,quarantine_id,reason,quarantined_at,released_at)
 SELECT stream_id,quarantine_id,reason,quarantined_at,(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z') FROM app_chat_quarantine
 WHERE stream_id=?1 AND quarantine_id=?2 ON CONFLICT(stream_id,quarantine_id) DO NOTHING RETURNING released_at`;
export const CHAT_QUARANTINE_RELEASE = 'DELETE FROM app_chat_quarantine WHERE stream_id=?1 AND quarantine_id=?2 RETURNING quarantine_id,reason,quarantined_at';
export const CHAT_QUARANTINE_REMAINING = 'SELECT count(*) open_quarantines FROM app_chat_quarantine WHERE stream_id=?1';
// Automatic release (createD1ChatStore) sends the same batch with two more
// conditions: the marker is written only while the stream has no ?4-th marker
// (0-based offset) released after ?3 or this quarantine is older than ?5 (the
// capped delay's cutoff), and the delete runs only once this quarantine's marker
// exists, so a marker refused by that cap deletes nothing.
export const CHAT_QUARANTINE_AUTO_MARK = `INSERT INTO app_chat_quarantine_release(stream_id,quarantine_id,reason,quarantined_at,released_at)
 SELECT stream_id,quarantine_id,reason,quarantined_at,(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z') FROM app_chat_quarantine
 WHERE stream_id=?1 AND quarantine_id=?2 AND (NOT EXISTS(SELECT 1 FROM app_chat_quarantine_release WHERE stream_id=?1 AND released_at>?3 LIMIT 1 OFFSET ?4) OR quarantined_at<?5)
 ON CONFLICT(stream_id,quarantine_id) DO NOTHING RETURNING released_at`;
export const CHAT_QUARANTINE_AUTO_RELEASE = 'DELETE FROM app_chat_quarantine WHERE stream_id=?1 AND quarantine_id=?2 ' +
  'AND EXISTS(SELECT 1 FROM app_chat_quarantine_release WHERE stream_id=?1 AND quarantine_id=?2) RETURNING quarantine_id,reason,quarantined_at';

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Invalid chat quarantine receipt');
  return value;
};
const count = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid chat quarantine receipt');
  return value;
};
const optional = (value: unknown): string | null => value === null ? null : text(value);
const listed = (value: unknown, open: number): ChatQuarantineRecord[] => {
  const rows: unknown = JSON.parse(text(value));
  if (!Array.isArray(rows) || rows.length !== Math.min(open, CHAT_QUARANTINE_LISTED)) throw new Error('Invalid chat quarantine receipt');
  return rows.map((row: Record<string, unknown> | null) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid chat quarantine receipt');
    return { quarantineId: uuid(row.quarantine_id), reason: text(row.reason), quarantinedAt: text(row.quarantined_at) };
  }).sort((a, b) => a.quarantinedAt < b.quarantinedAt ? -1 : a.quarantinedAt > b.quarantinedAt ? 1
    : a.quarantineId < b.quarantineId ? -1 : a.quarantineId > b.quarantineId ? 1 : 0);
};

export function createD1ChatQuarantineStore(binding: CommandBinding): ChatQuarantineStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native D1 binding is required');
  return {
    chatQuarantineStorage: 'd1',
    async inspect(streamId, signal, quarantineId) {
      const [row] = await readRows(binding, INSPECT, [uuid(streamId), quarantineId === undefined ? null : uuid(quarantineId)], { maxRows: 1, maxBytes: INSPECT_BYTES, signal });
      if (!row) return null;
      const totals: unknown = row.status === null ? null : JSON.parse(text(row.sc_totals_by_currency));
      if (totals !== null && (!totals || typeof totals !== 'object' || Array.isArray(totals))) throw new Error('Invalid chat quarantine receipt');
      const open = count(row.open_quarantines);
      return {
        streamId: text(row.stream_id),
        quarantines: listed(row.listed, open),
        openQuarantines: open,
        requested: row.requested_id === null ? null : {
          quarantineId: uuid(row.requested_id), reason: text(row.requested_reason), quarantinedAt: text(row.requested_quarantined_at),
        },
        released: row.released_id === null ? null : {
          quarantineId: uuid(row.released_id), reason: text(row.released_reason),
          quarantinedAt: text(row.released_quarantined_at), releasedAt: text(row.released_at),
        },
        state: row.status === null ? null : {
          status: text(row.status), mode: text(row.mode),
          totalMessagesSeen: count(row.total_messages_seen), uniqueChattersSeen: count(row.unique_chatters_seen),
          peakMessagesPerMinute: count(row.peak_messages_per_minute), scTotalsByCurrency: totals as Record<string, number>,
          eventsPersisted: count(row.events_persisted), lastEventTs: optional(row.last_event_ts),
          startedAt: text(row.started_at), endedAt: optional(row.ended_at), errorMessage: optional(row.error_message),
        },
        storedEvents: count(row.stored_events),
      };
    },
    async release(streamId, quarantineId, signal) {
      const params = [uuid(streamId), uuid(quarantineId)];
      const [mark, removed, remaining] = await writeBatch(binding, [
        { sql: CHAT_QUARANTINE_MARK, params, maxRows: 1 }, { sql: CHAT_QUARANTINE_RELEASE, params, maxRows: 1 }, { sql: CHAT_QUARANTINE_REMAINING, params: [params[0]!], maxRows: 1 },
      ], signal);
      const marker = mark!.results[0], row = removed!.results[0];
      // Both rows come from the same quarantine in one transaction, or neither does.
      if (!marker !== !row || remaining!.results.length !== 1) throw new Error('Invalid chat quarantine release receipt; outcome unknown');
      if (!row) return null;
      if (uuid(row.quarantine_id) !== quarantineId) throw new Error('Invalid chat quarantine release receipt; outcome unknown');
      return {
        quarantineId, reason: text(row.reason), quarantinedAt: text(row.quarantined_at), releasedAt: text(marker!.released_at),
        openQuarantines: count(remaining!.results[0]!.open_quarantines),
      };
    },
  };
}

export function assertChatQuarantineStore(store: ChatQuarantineStore | undefined): asserts store is ChatQuarantineStore {
  if (store?.chatQuarantineStorage !== 'd1' || typeof store.inspect !== 'function' || typeof store.release !== 'function') {
    throw new Error('Chat quarantine requires the native D1 backend; PostgreSQL chat ingestion records no quarantine');
  }
}
