/**
 * Public, quota-bounded reads for VSpo members' comments. Default scope is
 * OTHER members' streams — mixing owner chat into that rail would drown out
 * the rarer visiting appearances. `own` is an opt-in twin: same 30-day /
 * 50-row bounds, same index, same CDN route, but
 * `author_channel_uuid = stream.channel_id` and free-chat rooms excluded so
 * the window is spent on actual broadcasts.
 *
 * Both queries are served only through one CDN-cacheable GET handler. The
 * rail returns one compact row per visible channel plus its initially visible
 * log; later logs are fetched lazily for the one channel a visitor opens. No
 * raw chat JSON or author photos leave Postgres, and the 30-day / 50-message
 * bounds keep result egress fixed.
 */
import {
  getDb,
  sql,
  visibleChannelWhere,
  visibleStreamWhere,
  type ChatEventType,
  type Platform,
} from '@tsukimi/db';
import type {
  ChatActivityEntry,
  ChatActivityLogView,
  ChatActivitySessionView,
  PublicChatActivityScope,
} from './activity-shared';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ChatActivityStore} from './d1-activity-store';

export const PUBLIC_CHAT_ACTIVITY_WINDOW_DAYS = 30;
export const PUBLIC_CHAT_ACTIVITY_LOG_LIMIT = 50;

export async function listPublicChatActivity(
  scope: PublicChatActivityScope = 'others',
): Promise<ChatActivityEntry[]> {
  const native=getNativeWebStore(createD1ChatActivityStore);
  if(native)return native.publicList(scope);
  const db = getDb();
  const rows = await db.execute<{
    channel_id: string;
    slug: string;
    display_name: string;
    avatar_url: string | null;
    message_count: number | string;
    stream_count: number | string;
  }>(sql`
    SELECT
      author_c.id                         AS channel_id,
      author_c.slug,
      author_c.display_name,
      author_c.avatar_url,
      COALESCE(activity.message_count, 0) AS message_count,
      COALESCE(activity.stream_count, 0)  AS stream_count
    FROM channel author_c
    LEFT JOIN LATERAL (
      SELECT
        count(*)::int                     AS message_count,
        count(DISTINCT ce.stream_id)::int AS stream_count,
        max(ce.ts_emitted)                 AS latest_at
      FROM chat_event ce
      JOIN stream s       ON s.id = ce.stream_id
      JOIN channel host_c ON host_c.id = s.channel_id
      WHERE ce.author_channel_uuid = author_c.id
        AND ${authorMatchSql(scope)}
        AND ${sql.raw(visibleStreamWhere('s', 'host_c'))}
        AND ce.ts_emitted > now() - (${PUBLIC_CHAT_ACTIVITY_WINDOW_DAYS} * INTERVAL '1 day')
    ) activity ON TRUE
    WHERE ${sql.raw(visibleChannelWhere('author_c'))}
    ORDER BY activity.latest_at DESC NULLS LAST,
             lower(author_c.display_name),
             author_c.id
  `);

  return rows.map((row) => ({
    channelId: row.channel_id,
    slug: row.slug,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    messageCount: Number(row.message_count),
    streamCount: Number(row.stream_count),
  }));
}

export async function getPublicChatActivityLog(
  slug: string,
  scope: PublicChatActivityScope = 'others',
): Promise<ChatActivityLogView | null> {
  const native=getNativeWebStore(createD1ChatActivityStore);
  if(native)return native.publicLog(slug,scope);
  const db = getDb();
  const rows = await db.execute<PublicLogRow>(sql`
    SELECT
      author_c.id          AS channel_id,
      recent.event_id,
      recent.event_type,
      recent.message,
      recent.amount_micros,
      recent.currency,
      recent.ts_emitted,
      recent.ts_offset_seconds,
      recent.stream_id,
      recent.stream_title,
      recent.stream_platform,
      recent.stream_video_id,
      recent.host_slug,
      recent.host_display_name,
      recent.host_avatar_url
    FROM channel author_c
    LEFT JOIN LATERAL (
      SELECT
        ce.id                AS event_id,
        ce.event_type,
        ce.message,
        ce.amount_micros,
        ce.currency,
        ce.ts_emitted,
        ce.ts_offset_seconds,
        s.id                 AS stream_id,
        s.title              AS stream_title,
        s.platform           AS stream_platform,
        s.platform_video_id  AS stream_video_id,
        host_c.slug          AS host_slug,
        host_c.display_name  AS host_display_name,
        host_c.avatar_url    AS host_avatar_url
      FROM chat_event ce
      JOIN stream s       ON s.id = ce.stream_id
      JOIN channel host_c ON host_c.id = s.channel_id
      WHERE ce.author_channel_uuid = author_c.id
        AND ${authorMatchSql(scope)}
        AND ${sql.raw(visibleStreamWhere('s', 'host_c'))}
        AND ce.ts_emitted > now() - (${PUBLIC_CHAT_ACTIVITY_WINDOW_DAYS} * INTERVAL '1 day')
      ORDER BY ce.ts_emitted DESC
      LIMIT ${PUBLIC_CHAT_ACTIVITY_LOG_LIMIT + 1}
    ) recent ON TRUE
    WHERE author_c.slug = ${slug}
      AND ${sql.raw(visibleChannelWhere('author_c'))}
    ORDER BY recent.ts_emitted DESC NULLS LAST
  `);

  const first = rows[0];
  if (!first) return null;

  const eventRows = rows.filter(hasEvent);
  const truncated = eventRows.length > PUBLIC_CHAT_ACTIVITY_LOG_LIMIT;
  const kept = truncated
    ? eventRows.slice(0, PUBLIC_CHAT_ACTIVITY_LOG_LIMIT)
    : eventRows;

  // Events arrive newest-first. Keep stream visits in newest-first order,
  // then reverse only the messages inside each visit so the chat reads in
  // the order it happened.
  const byStream = new Map<string, ChatActivitySessionView>();
  for (const row of kept) {
    const tsEmitted = toIso(row.ts_emitted);
    let session = byStream.get(row.stream_id);
    if (!session) {
      session = {
        streamId: row.stream_id,
        title: row.stream_title,
        platform: row.stream_platform,
        platformVideoId: row.stream_video_id,
        host: {
          slug: row.host_slug,
          displayName: row.host_display_name,
          avatarUrl: row.host_avatar_url,
        },
        latestAt: tsEmitted,
        messages: [],
      };
      byStream.set(row.stream_id, session);
    }
    session.messages.push({
      id: row.event_id,
      eventType: row.event_type,
      message: row.message,
      amountMicros: toNullableNumber(row.amount_micros),
      currency: row.currency,
      tsEmitted,
      tsOffsetSeconds: toNullableNumber(row.ts_offset_seconds),
    });
  }

  const sessions = [...byStream.values()];
  for (const session of sessions) session.messages.reverse();

  return { channelId: first.channel_id, sessions, truncated };
}

interface PublicLogRow {
  [key: string]: unknown;
  channel_id: string;
  event_id: string | null;
  event_type: ChatEventType | null;
  message: string | null;
  amount_micros: number | string | null;
  currency: string | null;
  ts_emitted: Date | string | null;
  ts_offset_seconds: number | string | null;
  stream_id: string | null;
  stream_title: string | null;
  stream_platform: Platform | null;
  stream_video_id: string | null;
  host_slug: string | null;
  host_display_name: string | null;
  host_avatar_url: string | null;
}

type PublicEventRow = PublicLogRow & {
  event_id: string;
  event_type: ChatEventType;
  ts_emitted: Date | string;
  stream_id: string;
  stream_title: string;
  stream_platform: Platform;
  stream_video_id: string;
  host_slug: string;
  host_display_name: string;
};

function hasEvent(row: PublicLogRow): row is PublicEventRow {
  return (
    row.event_id !== null
    && row.event_type !== null
    && row.ts_emitted !== null
    && row.stream_id !== null
    && row.stream_title !== null
    && row.stream_platform !== null
    && row.stream_video_id !== null
    && row.host_slug !== null
    && row.host_display_name !== null
  );
}

function authorMatchSql(scope: PublicChatActivityScope) {
  switch (scope) {
    case 'own':
      // 24/7 フリチャ rooms would spend the 50-row cap on dormant owner
      // chat; the toggle is for a member talking on their own broadcast.
      return sql`ce.author_channel_uuid = s.channel_id AND s.topic_slug IS DISTINCT FROM 'freechat'`;
    case 'others':
      return sql`ce.author_channel_uuid <> s.channel_id`;
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function toNullableNumber(value: number | string | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
