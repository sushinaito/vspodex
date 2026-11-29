/**
 * Per-stream in-memory counters maintained from the chat firehose.
 *
 * We see every action passing through masterchat (not just the ones we
 * persist) and bump counters accordingly. The snapshot is flushed to
 * chat_ingest_state every few seconds. Live and replay ingest both feed it;
 * each session starts from zero (see the caveat in ingest.ts).
 */
import type { Action } from 'masterchat';

/**
 * How many recently counted actions we remember, so a re-delivered action is
 * not counted twice within one ingest run. A rebuilt masterchat client
 * re-delivers a bounded overlap: a live reload starts with a backlog of recent
 * chat (57 actions, 34 of them messages, on a 24/7 public stream measured
 * 2026-10-01), and a resumed replay re-reads at most the page it was on
 * (~50 actions, ~100 for the first page). ~130 bytes per id, so ~260 KiB per
 * ingest at the cap.
 */
export const RECENT_ACTION_WINDOW = 2_000;

export interface AggregateSnapshot {
  totalMessagesSeen: number;
  uniqueChattersSeen: number;
  peakMessagesPerMinute: number;
  /** Currency → summed micros, e.g. { "JPY": 45000000000, "USD": 12000000 }. */
  scTotalsByCurrency: Record<string, number>;
}

export class StreamAggregator {
  private totalMessagesSeen = 0;
  private uniqueChatters = new Set<string>();
  private currentMinuteBucket = -1;
  private currentMinuteCount = 0;
  private peakMessagesPerMinute = 0;
  private scTotalsByCurrency = new Map<string, number>();
  /** Insertion-ordered, so the first key is the oldest. */
  private recentActions = new Set<string>();

  /**
   * Observe an action. The bucket clock comes from `action.timestamp` when
   * present (otherwise falls back to `nowMs`). Sourcing from the action
   * timestamp lets replay-mode ingest reconstruct the original real-time
   * msg/min distribution rather than reflecting how fast we iterated.
   */
  observe(action: Action, nowMs: number = Date.now()): void {
    // Every action with an author counts as a "message seen" for the
    // firehose-level metrics, including SC/sticker.
    const hasAuthor =
      'authorChannelId' in action && typeof action.authorChannelId === 'string';
    const isPaid =
      action.type === 'addSuperChatItemAction' ||
      action.type === 'addSuperStickerItemAction';
    if (!hasAuthor && !isPaid) return;
    if (this.isRepeat(action)) return;

    if (hasAuthor) {
      const authorId = (action as { authorChannelId: string }).authorChannelId;
      this.uniqueChatters.add(authorId);
      this.totalMessagesSeen += 1;
      const ts =
        'timestamp' in action && action.timestamp instanceof Date
          ? action.timestamp.getTime()
          : nowMs;
      this.bumpMinute(ts);
    }

    if (isPaid) {
      const micros = Math.round(action.amount * 1_000_000);
      const prev = this.scTotalsByCurrency.get(action.currency) ?? 0;
      this.scTotalsByCurrency.set(action.currency, prev + micros);
    }
  }

  /**
   * True when this exact action was counted recently, recording it otherwise.
   * Keyed by type as well as id: a ticker can carry the id of the paid message
   * it points at, and those were always counted separately. A banner's `id` is
   * the pinned message's, so a re-pin would collide; its own identity is
   * `actionId`.
   */
  private isRepeat(action: Action): boolean {
    const id =
      action.type === 'addBannerAction'
        ? action.actionId
        : 'id' in action
          ? action.id
          : undefined;
    if (typeof id !== 'string') return false;
    const key = `${action.type}:${id}`;
    if (this.recentActions.has(key)) return true;
    this.recentActions.add(key);
    if (this.recentActions.size > RECENT_ACTION_WINDOW) {
      this.recentActions.delete(this.recentActions.values().next().value!);
    }
    return false;
  }

  private bumpMinute(now: number): void {
    const bucket = Math.floor(now / 60_000);
    if (bucket !== this.currentMinuteBucket) {
      this.peakMessagesPerMinute = Math.max(
        this.peakMessagesPerMinute,
        this.currentMinuteCount,
      );
      this.currentMinuteBucket = bucket;
      this.currentMinuteCount = 0;
    }
    this.currentMinuteCount += 1;
  }

  snapshot(): AggregateSnapshot {
    return {
      totalMessagesSeen: this.totalMessagesSeen,
      uniqueChattersSeen: this.uniqueChatters.size,
      peakMessagesPerMinute: Math.max(
        this.peakMessagesPerMinute,
        this.currentMinuteCount,
      ),
      scTotalsByCurrency: Object.fromEntries(this.scTotalsByCurrency),
    };
  }
}
