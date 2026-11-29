/**
 * Converts a masterchat `Action` into a `chat_event` row, or returns null
 * when the action shouldn't be persisted.
 *
 * Persistence rules (in priority order — first match wins):
 *   1. addSuperChatItemAction    → 'superchat'
 *   2. addSuperStickerItemAction → 'super_sticker'
 *   3. addBannerAction           → 'pinned'
 *   4. addChatItemAction & isOwner       → 'owner_message'
 *   5. addChatItemAction & isModerator   → 'moderator_message'
 *   6. addChatItemAction & membership    → SKIP (member-only "green" messages,
 *                                                excluded by product decision)
 *   7. addChatItemAction & author in roster → 'roster_member_chat'
 *   8. anything else → SKIP
 *
 * Members-only STREAMS are skipped upstream in pool.ts; this filter assumes
 * the action came from a viewable stream.
 */
import type {
  Action,
  AddBannerAction,
  AddChatItemAction,
  AddSuperChatItemAction,
  AddSuperStickerItemAction,
  Color,
} from 'masterchat';
import { formatColor, stringify } from 'masterchat';
import type { ChatEventType, NewChatEvent } from '@tsukimi/db';

export interface FilterContext {
  streamId: string;
  /** From `stream.actual_start_at`. NULL when stream hasn't gone live yet. */
  actualStartAt: Date | null;
  /** Returns our channel.id for a YouTube author id, or null if not in roster. */
  lookupRosterChannel: (youtubeChannelId: string) => string | null;
}

export function filterAction(action: Action, ctx: FilterContext): NewChatEvent | null {
  switch (action.type) {
    case 'addSuperChatItemAction':
      return makeSuperchatEvent(action, ctx);
    case 'addSuperStickerItemAction':
      return makeSuperStickerEvent(action, ctx);
    case 'addBannerAction':
      return makePinnedEvent(action, ctx);
    case 'addChatItemAction':
      return makeChatEvent(action, ctx);
    default:
      return null;
  }
}

function makeSuperchatEvent(
  a: AddSuperChatItemAction,
  ctx: FilterContext,
): NewChatEvent {
  return {
    streamId: ctx.streamId,
    actionId: a.id,
    eventType: 'superchat',
    authorChannelId: a.authorChannelId,
    authorDisplayName: a.authorName ?? '',
    authorPhotoUrl: a.authorPhoto ?? null,
    authorChannelUuid: ctx.lookupRosterChannel(a.authorChannelId),
    isOwner: false,
    isModerator: false,
    isVerified: false,
    message: a.message ? stringify(a.message) : null,
    amountMicros: amountToMicros(a.amount),
    currency: a.currency,
    bodyBackgroundColor: colorToHex(a.bodyBackgroundColor),
    tsEmitted: a.timestamp,
    tsOffsetSeconds: offsetSeconds(a.timestamp, ctx.actualStartAt),
    rawJson: compactPresentation(a),
  };
}

function makeSuperStickerEvent(
  a: AddSuperStickerItemAction,
  ctx: FilterContext,
): NewChatEvent {
  return {
    streamId: ctx.streamId,
    actionId: a.id,
    eventType: 'super_sticker',
    authorChannelId: a.authorChannelId,
    authorDisplayName: a.authorName,
    authorPhotoUrl: a.authorPhoto ?? null,
    authorChannelUuid: ctx.lookupRosterChannel(a.authorChannelId),
    isOwner: false,
    isModerator: false,
    isVerified: false,
    message: a.stickerText || null,
    amountMicros: amountToMicros(a.amount),
    currency: a.currency,
    bodyBackgroundColor: colorToHex(a.backgroundColor),
    tsEmitted: a.timestamp,
    tsOffsetSeconds: offsetSeconds(a.timestamp, ctx.actualStartAt),
    rawJson: compactPresentation(a),
  };
}

function makePinnedEvent(a: AddBannerAction, ctx: FilterContext): NewChatEvent {
  return {
    streamId: ctx.streamId,
    actionId: a.id,
    eventType: 'pinned',
    authorChannelId: a.authorChannelId,
    authorDisplayName: a.authorName,
    authorPhotoUrl: a.authorPhoto ?? null,
    authorChannelUuid: ctx.lookupRosterChannel(a.authorChannelId),
    isOwner: a.isOwner,
    isModerator: a.isModerator,
    isVerified: a.isVerified,
    message: stringify(a.message),
    amountMicros: null,
    currency: null,
    bodyBackgroundColor: null,
    tsEmitted: a.timestamp,
    tsOffsetSeconds: offsetSeconds(a.timestamp, ctx.actualStartAt),
    rawJson: compactPresentation(a),
  };
}

function makeChatEvent(a: AddChatItemAction, ctx: FilterContext): NewChatEvent | null {
  let eventType: ChatEventType;
  let authorUuid: string | null = null;

  if (a.isOwner) {
    eventType = 'owner_message';
  } else if (a.isModerator) {
    eventType = 'moderator_message';
  } else if (a.membership) {
    // Member-only "green" message — excluded by product decision.
    return null;
  } else {
    authorUuid = ctx.lookupRosterChannel(a.authorChannelId);
    if (!authorUuid) return null;
    eventType = 'roster_member_chat';
  }

  return {
    streamId: ctx.streamId,
    actionId: a.id,
    eventType,
    authorChannelId: a.authorChannelId,
    authorDisplayName: a.authorName ?? '',
    authorPhotoUrl: a.authorPhoto ?? null,
    // For owner/mod messages we still try the roster lookup so the watch
    // page can render the matching channel chip when the owner happens to
    // be a roster member (their own stream).
    authorChannelUuid: authorUuid ?? ctx.lookupRosterChannel(a.authorChannelId),
    isOwner: a.isOwner,
    isModerator: a.isModerator,
    isVerified: a.isVerified,
    message: a.message ? stringify(a.message) : null,
    amountMicros: null,
    currency: null,
    bodyBackgroundColor: null,
    tsEmitted: a.timestamp,
    tsOffsetSeconds: offsetSeconds(a.timestamp, ctx.actualStartAt),
    rawJson: compactPresentation(a),
  };
}

/**
 * masterchat returns SC amount as a number in major units of the original
 * currency: 5 for $5.00, 45000 for ¥45000. We store micros = amount × 10^6.
 * Math.round guards against the rare case where masterchat parses something
 * like 1.99 — a JS float that would otherwise produce 1989999.999...
 */
function amountToMicros(amount: number): number {
  return Math.round(amount * 1_000_000);
}

function colorToHex(color: Color | undefined): string | null {
  if (!color) return null;
  try {
    return formatColor(color, 'hex');
  } catch {
    return null;
  }
}

function offsetSeconds(ts: Date, start: Date | null): number | null {
  if (!start) return null;
  // Defensive coercion: postgres-js + Drizzle's raw `sql` template returns
  // timestamptz columns as ISO strings, not Date instances, even when the
  // caller's TS type says Date. We hit this in production with
  // `start.getTime is not a function`. Coerce instead of trusting the type.
  const startMs = start instanceof Date ? start.getTime() : Date.parse(String(start));
  if (Number.isNaN(startMs)) return null;
  const tsMs = ts instanceof Date ? ts.getTime() : Date.parse(String(ts));
  if (Number.isNaN(tsMs)) return null;
  const ms = tsMs - startMs;
  if (ms < 0) return null;
  return Math.floor(ms / 1000);
}

/** Versioned display fields; normal columns retain identity, money and timing.
 * Keep the legacy key names so old and new web readers are compatible.
 */
export function compactPresentation(action: { message?: unknown; stickerUrl?: unknown }): Record<string, unknown> {
  return {
    v: 1,
    ...(Array.isArray(action.message) ? { message: action.message } : {}),
    ...(typeof action.stickerUrl === 'string' ? { stickerUrl: action.stickerUrl } : {}),
  };
}
