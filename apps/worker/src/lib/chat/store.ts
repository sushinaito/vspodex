import type { ChatIngestMode, NewChatEvent } from '@tsukimi/db';
import type { ChatSnapshot } from './flush';

export type ChatStreamRow = {
  id: string;
  platform_video_id: string;
  youtube_channel_id: string;
  actual_start_at: Date | null;
};
export type ChatDormantRow = ChatStreamRow & { ingest_status: string | null };
export interface ChatWindow { leadMinutes: number; lagMinutes: number }
export interface ChatBackfillArgs {
  streamId?: string;
  sinceDays: number;
  redo: boolean;
  limit?: number;
}

/** A native write was dispatched but its commit outcome is unknown (lost or
 * malformed acknowledgement, transport failure, deadline). It may have
 * committed, so it is never resubmitted automatically: ingestion stops and a
 * flush outcome quarantines the stream until an operator reconciles it.
 * Refusals raised before dispatch are plain errors and keep their existing
 * handling.
 */
export class ChatStorageOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super('Unknown chat commit outcome; reconcile before any retry: ' + (cause instanceof Error ? cause.message : String(cause)), { cause });
    this.name = 'ChatStorageOutcomeUnknownError';
  }
}

/** Definite refusal: the stream's native chat state has at least one
 * quarantine (one per unknown commit outcome) that an operator has not released. */
export class ChatStorageQuarantinedError extends Error {
  constructor(streamId: string) {
    super(`Chat storage for stream ${streamId} is quarantined after an unknown commit outcome; ` +
      `inspect it with: tsukimi-worker chat-quarantine --stream-id ${streamId}, then release each open quarantine with the --release command that report prints for it ` +
      '(each names its quarantine ID; docs/runbook-d1-chat-quarantine.md)');
    this.name = 'ChatStorageQuarantinedError';
  }
}

/** Explicit native dependency; omission retains the existing PostgreSQL path. */
export interface ChatStore {
  readonly storage: 'd1';
  /** Automatic selections exclude quarantined streams; an explicit stream ID is still listed. */
  archived(args: ChatBackfillArgs, signal: AbortSignal): Promise<ChatStreamRow[]>;
  live(promoted: string[], window: ChatWindow, signal: AbortSignal): Promise<ChatStreamRow[]>;
  dormant(window: ChatWindow, signal: AbortSignal): Promise<ChatDormantRow[]>;
  heal(streamId: string, signal: AbortSignal): Promise<void>;
  /** Finishes stale 'active' rows of ended and hidden streams, which no selection
   * reaches: one bounded read, then one batch only if a row qualifies. excludeIds
   * are running sessions; streams this store holds in memory are skipped too. A
   * finished row leaves the default backfill selection, so a replay needs its ID:
   * candidates are logged before the write, and the streams finished are returned. */
  healOrphans(excludeIds: string[], signal: AbortSignal): Promise<string[]>;
  /** Refuses a stream with any open quarantine with ChatStorageQuarantinedError. */
  active(streamId: string, mode: ChatIngestMode): Promise<void>;
  finish(streamId: string, status: 'completed' | 'skipped' | 'error', message?: string): Promise<void>;
  flush(streamId: string, rows: NewChatEvent[], snapshot: ChatSnapshot): Promise<void>;
  /** After an unknown flush outcome: hold the stream for this process at once
   * under a new quarantine ID (one per outcome, never shared with another
   * quarantine of the stream), then record that quarantine and the error state
   * in one idempotent batch. A failed record stays held and is retried by later
   * selections, one request per quarantine at a time, always with the same ID. */
  quarantine(streamId: string, reason: string): Promise<void>;
  persistEvents(rows: NewChatEvent[]): Promise<number>;
  roster(): Promise<{ channel_id: string; platform_channel_id: string }[]>;
}

export function assertChatStore(store: ChatStore | undefined): void {
  if (store !== undefined && (!store || store.storage !== 'd1' ||
      ['active', 'finish', 'flush', 'quarantine', 'persistEvents', 'roster', 'live', 'dormant', 'heal', 'healOrphans', 'archived'].some(name => typeof store[name as keyof ChatStore] !== 'function'))) {
    throw new Error('A complete native chat store is required');
  }
}
