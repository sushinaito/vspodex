/**
 * Shared types + formatters for the chat-highlights panel.
 *
 * Lives in its own module so client components can import without
 * dragging in `@tsukimi/db` (which pulls in `postgres` and Node-only
 * built-ins like `net`, `tls`, `fs`, `perf_hooks` — none of which
 * resolve in the browser bundle). `queries.ts` re-exports these symbols
 * for server callers, so existing imports keep working.
 *
 * Note the `import type` on `@tsukimi/db` enum types — pure type imports
 * are erased at compile time, so the bundler never tries to resolve the
 * DB package from this file.
 */
import type { ChatEventType, ChatIngestStatus } from '@tsukimi/db';
import type { ChatMessagePart } from './message-runs';

export type { ChatMessagePart };

/**
 * The notable-events timeline is capped to the LATEST this-many `chat_event`
 * rows. Lives here (not in queries.ts) because the truncation heuristic
 * below has to know when the timeline is at its cap.
 */
export const TIMELINE_LIMIT = 200;

export interface ChatHighlightsState {
  status: ChatIngestStatus;
  mode: 'live' | 'replay';
  totalMessagesSeen: number;
  uniqueChattersSeen: number;
  peakMessagesPerMinute: number;
  /** Currency code → summed micros, e.g. { "JPY": 45000000000, "USD": 12000000 }. */
  scTotalsByCurrency: Record<string, number>;
  eventsPersisted: number;
  /**
   * Paid rows (superchat / super_sticker / pinned) over the WHOLE stream —
   * the same population the monitor chart's `scCount` buckets count. The
   * timeline only carries the latest TIMELINE_LIMIT rows, so this is what
   * the chart has to be compared against, not the timeline's paid rows.
   */
  paidEventCount: number;
}

export interface RosterAppearance {
  channelId: string;
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  /** Raw SQL returns UTC text; the client hydrates it to a Date. */
  firstSeenAt: Date | string;
  eventCount: number;
}

export interface NotableEvent {
  id: string;
  eventType: ChatEventType;
  authorDisplayName: string;
  authorPhotoUrl: string | null;
  /** Non-null when the chatter matches a roster channel. */
  authorChannel: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  } | null;
  isOwner: boolean;
  isModerator: boolean;
  message: string | null;
  /**
   * Compact custom-emoji runs projected from `raw_json`. Null when the body
   * is plain text (unicode emoji already live in `message` as characters).
   */
  messageParts: ChatMessagePart[] | null;
  /** Super Sticker image. Null for every other event type. */
  stickerUrl: string | null;
  amountMicros: number | null;
  currency: string | null;
  bodyBackgroundColor: string | null;
  tsEmitted: Date;
  /** Seconds from stream start. Null when actual_start_at is unknown. */
  tsOffsetSeconds: number | null;
}

export interface ChatHighlights {
  /** Start of the underlying DB read, retained across serialization/caching. */
  fetchedAtMs?: number;
  state: ChatHighlightsState;
  rosterAppearances: RosterAppearance[];
  notableEvents: NotableEvent[];
}

/**
 * Time-series bundle for the monitor panel's energy-curve chart. One bucket
 * per `bucketSeconds` window over the stream's lifetime so far; the client
 * SVG renders viewers (line), chat-event density (filled area), and paid
 * arrivals (markers) on a shared time axis. `viewers` is null in buckets
 * without a captured snapshot (the worker can miss a window if polling was
 * throttled, the stream wasn't yet polled after this feature shipped, or
 * a YouTube quota guard skipped the cycle).
 */
export interface MonitorSeries {
  /** Start of the underlying DB read, never the time the page renders it. */
  fetchedAtMs?: number;
  durationSeconds: number;
  bucketSeconds: number;
  buckets: {
    offsetSeconds: number;
    scCount: number;
    /** Retained for compat with any older client bundle — the chart now reads viewerSamples. */
    viewers: number | null;
  }[];
  /**
   * Raw viewer-snapshot samples in chronological order. Drawn as a continuous
   * line in the chart so an irregular poll cadence (live tier varies channel
   * by channel, sometimes 30s, sometimes 2-3 min) doesn't break the line into
   * disconnected segments when samples don't fall into every bucket window.
   */
  viewerSamples: { offsetSeconds: number; viewers: number; /** Recording gap, computed before display decimation. */ breakBefore?: boolean }[];
  /** Gap markers were computed on all observations, before display decimation. */
  viewerGapsVerified?: true;
  /** Refuse a misleading plot when exact recording boundaries exceed the point budget. */
  viewerHistoryFragmented?: true;
  /** Whether ANY viewer snapshot exists — used to decide whether to render the viewer series at all. */
  hasViewerSeries: boolean;
}

/**
 * Format a Super-Chat micros amount as a currency string using `Intl.NumberFormat`.
 * Falls back to `"<major> <currency>"` when the runtime rejects the currency
 * code (Intl throws on garbage input).
 */
export function formatScAmount(
  micros: number,
  currency: string,
  locale: string = 'en',
): string {
  const major = micros / 1_000_000;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
    }).format(major);
  } catch {
    return `${major.toFixed(2)} ${currency}`;
  }
}

/**
 * Format `ts_offset_seconds` as `HH:MM:SS` (or `M:SS` when under an hour).
 * Used for click-to-seek chip labels.
 */
/** Paid timeline types — matches the monitor series' `scCount` buckets. */
const PAID_HIGHLIGHT_EVENT_TYPES: ReadonlySet<ChatEventType> = new Set([
  'superchat',
  'super_sticker',
  'pinned',
]);

/**
 * True when the stats chart (or ingest rollup) says paid/mod activity
 * exists but the SC / mods lists didn't arrive.
 *
 * That split is by construction on the watch page: the monitor series is
 * fetched in the pre-shell slot, while the highlight bundle is a streamed-
 * tail read behind `withSlotDeadline`. A Supavisor stall or a saturated
 * 5-socket pool lets the chart land (orange SC bars) and drops the list
 * (`data: null` → "no Super Chats recorded"). Live streams recover via the
 * 30s poll; ended streams used to stay empty until a full refresh.
 *
 * Gated on positive evidence so ended archives with no ingest don't pay an
 * extra API round-trip on every visit. "Evidence" means chat rows: the
 * chart's SC buckets are read from `chat_event`, so they count; viewer
 * snapshots do NOT — they come from the worker's viewer poll, not chat
 * ingest, and ~47 archives with a viewer series but no chat_ingest_state row
 * used to SSR "Loading…", fire the fill fetch, get null again, and only then
 * settle on "no records".
 *
 * Whole-stream vs timeline: `paidEventCount` and `scTotalsByCurrency` span
 * every row of the stream, while `notableEvents` is the LATEST TIMELINE_LIMIT
 * rows. A stream whose Super Chats all predate the last 200 events therefore
 * has whole-stream paid evidence and a paid-free timeline BY CONSTRUCTION;
 * that is not truncation, and flagging it made such streams refetch on every
 * visit.
 */
export function highlightsListLooksIncomplete(
  data: ChatHighlights | null,
  monitor: MonitorSeries | null,
): boolean {
  const monitorHasSc = monitor?.buckets.some((b) => b.scCount > 0) ?? false;
  if (data == null) return monitorHasSc;

  const hasScTotals = Object.values(data.state.scTotalsByCurrency).some((m) => m > 0);
  const streamHasPaid = data.state.paidEventCount > 0 || hasScTotals;
  // Chart counted paid rows that the bundle's own whole-stream count missed —
  // the two disagree about the same table, so the bundle is the stale half.
  if (monitorHasSc && !streamHasPaid) return true;
  if (data.state.eventsPersisted > 0 && data.notableEvents.length === 0) return true;

  const timelinePaidCount = data.notableEvents.filter((e) =>
    PAID_HIGHLIGHT_EVENT_TYPES.has(e.eventType),
  ).length;
  const timelineAtLimit = data.notableEvents.length >= TIMELINE_LIMIT;
  // Paid rows exist, the timeline shows none, and the timeline is NOT full —
  // so the missing rows can't have merely aged out of the window.
  return streamHasPaid && timelinePaidCount === 0 && !timelineAtLimit;
}
