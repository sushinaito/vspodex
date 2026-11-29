/**
 * Browser-safe shapes for the cross-channel chat activity UI.
 *
 * Keep this module free of runtime imports from `@tsukimi/db`: the public
 * activity page consumes these types in a Client Component, and the database
 * package pulls Node-only modules into any bundle that imports it at runtime.
 */
import type { ChatEventType, Platform } from '@tsukimi/db';

export interface ChatActivityEntry {
  channelId: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  messageCount: number;
  streamCount: number;
}

/** Public `/channels/chat` can show visiting chat or a member's own streams. */
export const PUBLIC_CHAT_ACTIVITY_SCOPES = ['others', 'own'] as const;
export type PublicChatActivityScope = (typeof PUBLIC_CHAT_ACTIVITY_SCOPES)[number];

/**
 * Missing/empty `scope` is the historical cross-channel view so existing CDN
 * keys stay valid. Anything else must be an exact known value — this query
 * string is caller-controlled and each distinct value is a CDN cache key.
 */
export function parsePublicChatActivityScope(
  value: string | null,
): PublicChatActivityScope | null {
  if (value == null || value === '') return 'others';
  switch (value) {
    case 'others':
    case 'own':
      return value;
    default:
      return null;
  }
}

export interface ChatActivityMessageView {
  id: string;
  eventType: ChatEventType;
  message: string | null;
  amountMicros: number | null;
  currency: string | null;
  tsEmitted: string;
  tsOffsetSeconds: number | null;
}

export interface ChatActivitySessionView {
  streamId: string;
  title: string;
  platform: Platform;
  platformVideoId: string;
  host: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  latestAt: string;
  messages: ChatActivityMessageView[];
}

export interface ChatActivityLogView {
  channelId: string;
  sessions: ChatActivitySessionView[];
  truncated: boolean;
}

/** The Date-bearing server shape accepted at the RSC / Server Action edge. */
export interface ChatActivityLogSource {
  channelId: string;
  sessions: Array<{
    streamId: string;
    title: string;
    platform: Platform;
    platformVideoId: string;
    host: {
      slug: string;
      displayName: string;
      avatarUrl: string | null;
    };
    latestAt: Date | string;
    messages: Array<{
      id: string;
      eventType: ChatEventType;
      message: string | null;
      amountMicros: number | null;
      currency: string | null;
      tsEmitted: Date | string;
      tsOffsetSeconds: number | null;
    }>;
  }>;
  truncated: boolean;
}

/**
 * Dates are supported by React's server wire format, but explicit ISO strings
 * also make the same object safe for JSON route handlers and ordinary fetch.
 */
export function serializeChatActivityLog(
  log: ChatActivityLogSource,
): ChatActivityLogView {
  return {
    channelId: log.channelId,
    truncated: log.truncated,
    sessions: log.sessions.map((session) => ({
      ...session,
      latestAt: toIso(session.latestAt),
      messages: session.messages.map((message) => ({
        ...message,
        tsEmitted: toIso(message.tsEmitted),
      })),
    })),
  };
}

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}
