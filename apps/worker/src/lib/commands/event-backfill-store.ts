/** One stream as the hashtag/bracket backfill needs it. Timestamps stay the
 * stored microsecond UTC text: they are only compared and ordered. */
export interface BackfillStream {
  id: string;
  channelId: string;
  createdAt: string;
  /** coalesce(actual_start_at, scheduled_start_at, created_at). */
  startAt: string;
  title: string;
  hidden: boolean;
  /** Already attached to an event when the snapshot was read. */
  grouped: boolean;
  gameCanonical: string | null;
}
export interface BackfillEventHit {
  id: string;
  total: number;
  fromHost: number;
}
export interface BackfillPlan {
  /** Event the target already belongs to, read at plan time. */
  memberOf: string | null;
  host: { displayName: string | null; aliases: string[] | null } | null;
  /** Existing events keyed by the event_tag that was asked about. */
  events: Map<string, BackfillEventHit>;
}
export interface NewBackfillEvent {
  id: string;
  /** Slug base; the store picks `base`, `base-2` … `base-999`, else `base-<fallbackSuffix>`. */
  slugBase: string;
  fallbackSuffix: number;
  title: string;
  eventTag: string;
  method: 'hashtag' | 'bracket';
  startsAt: Date;
}

/**
 * Native storage for `detect-events`.
 *
 * `loadStreams` walks the stream table once, newest first, in byte-bounded
 * pages. The PostgreSQL command instead ran one title scan per ungrouped
 * stream and tag; on D1 each of those scans is billed per row, so the peer
 * lookups are answered from this one snapshot.
 *
 * `attach` and `create` are each one atomic batch: the event row, its member
 * rows and the recomputed event window commit together or not at all.
 */
export interface EventBackfillStore {
  eventBackfillStorage: 'd1';
  sweepCollabOverlapEvents(): Promise<number>;
  loadStreams(visit: (rows: BackfillStream[]) => void, signal: AbortSignal): Promise<void>;
  plan(target: { id: string; channelId: string }, eventTags: readonly string[]): Promise<BackfillPlan>;
  attach(eventId: string, streamId: string, reason: string): Promise<void>;
  create(event: NewBackfillEvent, memberIds: readonly string[], reason: string): Promise<void>;
}

export function assertEventBackfillStore(store: EventBackfillStore): void {
  const methods = ['sweepCollabOverlapEvents', 'loadStreams', 'plan', 'attach', 'create'];
  if (store?.eventBackfillStorage !== 'd1'
    || methods.some((key) => typeof (store as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete event backfill store is required');
  }
}
