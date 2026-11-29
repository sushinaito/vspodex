/**
 * Chat-event rows from a set of followed channels, restricted to appearances
 * in OTHER channels' streams (so a host's own owner_message spam doesn't fill
 * the feed).
 *
 * Powers the /favorites "Chat activity" section, which is a master-detail
 * log: a rail of followed channels on the left, one channel's full recent
 * chat on the right. That shape needs two different reads, so this module
 * exposes two:
 *
 *   - `listFavoriteChatActivity` — the rail. One aggregate row per channel
 *     (totals + recency), plus the log for the most recently active channel
 *     so the pane is populated on first paint.
 *   - `getFavoriteChatLog` — one channel's log, grouped into stream visits.
 *     Also reached from the client via `getChatLogAction` when the viewer
 *     picks a different channel off the rail.
 *
 * The log is capped at LOG_MESSAGE_LIMIT rather than the old 8-per-channel:
 * the section's whole job is depth, and the cap only exists so a channel with
 * thousands of rows can't blow up the payload. Because the cut is taken from
 * the oldest end, only the LAST visit in a log can be partial — `truncated`
 * says so rather than pretending the log is complete.
 *
 * WINDOW_DAYS bounds both the totals and the scan. The section is framed as
 * recent chat, and an unbounded scan grows without limit as chat_event
 * accumulates.
 *
 * The index `chat_event_author_channel_idx(author_channel_uuid,
 * ts_emitted DESC)` serves both reads.
 *
 * Returns empty when the input list is empty (skip the round trip) or if the
 * chat_event table doesn't exist yet (pre-0022 deploys — log and degrade
 * rather than crash the page).
 */
import { getDb, sql, type ChatEventType, type Platform } from '@tsukimi/db';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ChatActivityStore} from '@/lib/chat/d1-activity-store';

const WINDOW_DAYS = 90;
const LOG_MESSAGE_LIMIT = 150;

export interface ChatActivityMessage {
  id: string;
  eventType: ChatEventType;
  message: string | null;
  amountMicros: number | null;
  currency: string | null;
  tsEmitted: Date;
  /** Seconds from stream start. Null on ~half the corpus (no actual_start_at). */
  tsOffsetSeconds: number | null;
}

/** One appearance in one stream — the log's grouping unit. */
export interface ChatActivitySession {
  streamId: string;
  title: string;
  platform: Platform;
  platformVideoId: string;
  host: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  /** Timestamp of this visit's newest message — what the visit is sorted by. */
  latestAt: Date;
  /** Ascending, so the visit reads in the order it happened. */
  messages: ChatActivityMessage[];
}

export interface ChatActivityLog {
  channelId: string;
  sessions: ChatActivitySession[];
  /** True when the cap cut the log short — the oldest visit shown is partial. */
  truncated: boolean;
}

/** One rail entry: a followed channel that has chatted somewhere else. */
export interface ChatActivityChannel {
  channelId: string;
  messageCount: number;
  streamCount: number;
  latestAt: Date;
}

export interface FavoriteChatActivity {
  channels: ChatActivityChannel[];
  /** Log for `channels[0]`, so the detail pane isn't empty on first paint. */
  initialLog: ChatActivityLog | null;
}

const EMPTY: FavoriteChatActivity = { channels: [], initialLog: null };

export async function listFavoriteChatActivity(
  channelIds: string[],
): Promise<FavoriteChatActivity> {
  if (channelIds.length === 0) return EMPTY;
  try {
    const channels = await fetchChannels(channelIds);
    if (channels.length === 0) return EMPTY;
    const initialLog = await fetchLog(channels[0]!.channelId);
    return { channels, initialLog };
  } catch (err) {
    console.warn('favorite chat activity: query failed; hiding section', {
      error: err instanceof Error ? err.message : String(err),
    });
    return EMPTY;
  }
}

export async function getFavoriteChatLog(
  channelId: string,
): Promise<ChatActivityLog | null> {
  try {
    return await fetchLog(channelId);
  } catch (err) {
    console.warn('favorite chat log: query failed', {
      channelId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function fetchChannels(channelIds: string[]): Promise<ChatActivityChannel[]> {
  const native=getNativeWebStore(createD1ChatActivityStore);
  if(native)return native.favoriteChannels(channelIds);
  const dbi = getDb();
  // postgres.js encodes a bare JS array as a ROW, which then fails the
  // `::uuid[]` cast with "cannot cast type record to uuid[]". Build an
  // explicit IN-list of `${id}::uuid` placeholders so each value is bound
  // as a scalar.
  const idList = sql.join(
    channelIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await dbi.execute<{
    channel_id: string;
    message_count: number;
    stream_count: number;
    latest_at: Date;
  }>(sql`
    SELECT
      ce.author_channel_uuid        AS channel_id,
      count(*)                      AS message_count,
      count(DISTINCT ce.stream_id)  AS stream_count,
      max(ce.ts_emitted)            AS latest_at
    FROM chat_event ce
    JOIN stream s ON s.id = ce.stream_id
    WHERE ce.author_channel_uuid IN (${idList})
      AND ce.author_channel_uuid <> s.channel_id
      AND s.is_hidden = false
      AND ce.ts_emitted > now() - (${WINDOW_DAYS} * INTERVAL '1 day')
    GROUP BY ce.author_channel_uuid
    ORDER BY max(ce.ts_emitted) DESC
  `);

  // count() is bigint, which postgres.js hydrates as a string; raw execute
  // also hands back timestamps as strings on derived columns. Coerce both
  // rather than trusting the declared types.
  return rows.map((r) => ({
    channelId: r.channel_id,
    messageCount: Number(r.message_count),
    streamCount: Number(r.stream_count),
    latestAt: toDate(r.latest_at),
  }));
}

async function fetchLog(channelId: string): Promise<ChatActivityLog> {
  const native=getNativeWebStore(createD1ChatActivityStore);
  if(native)return native.favoriteLog(channelId);
  const dbi = getDb();
  // One row over the cap, so a full page tells us there is more behind it.
  const rows = await dbi.execute<{
    id: string;
    event_type: ChatEventType;
    message: string | null;
    amount_micros: number | string | null;
    currency: string | null;
    ts_emitted: Date;
    ts_offset_seconds: number | string | null;
    stream_id: string;
    stream_title: string;
    stream_platform: Platform;
    stream_video_id: string;
    host_slug: string;
    host_display_name: string;
    host_avatar_url: string | null;
  }>(sql`
    SELECT
      ce.id,
      ce.event_type,
      ce.message,
      ce.amount_micros,
      ce.currency,
      ce.ts_emitted,
      ce.ts_offset_seconds,
      s.id                AS stream_id,
      s.title             AS stream_title,
      s.platform          AS stream_platform,
      s.platform_video_id AS stream_video_id,
      host_c.slug         AS host_slug,
      host_c.display_name AS host_display_name,
      host_c.avatar_url   AS host_avatar_url
    FROM chat_event ce
    JOIN stream s       ON s.id = ce.stream_id
    JOIN channel host_c ON host_c.id = s.channel_id
    WHERE ce.author_channel_uuid = ${channelId}::uuid
      AND ce.author_channel_uuid <> s.channel_id
      AND s.is_hidden = false
      AND ce.ts_emitted > now() - (${WINDOW_DAYS} * INTERVAL '1 day')
    ORDER BY ce.ts_emitted DESC
    LIMIT ${LOG_MESSAGE_LIMIT + 1}
  `);

  const truncated = rows.length > LOG_MESSAGE_LIMIT;
  const kept = truncated ? rows.slice(0, LOG_MESSAGE_LIMIT) : rows;

  // Rows arrive newest-first. Group by stream, preserving that order for the
  // visits themselves, then flip each visit's messages so a session reads in
  // the order it happened.
  const byStream = new Map<string, ChatActivitySession>();
  for (const r of kept) {
    const tsEmitted = toDate(r.ts_emitted);
    let session = byStream.get(r.stream_id);
    if (!session) {
      session = {
        streamId: r.stream_id,
        title: r.stream_title,
        platform: r.stream_platform,
        platformVideoId: r.stream_video_id,
        host: {
          slug: r.host_slug,
          displayName: r.host_display_name,
          avatarUrl: r.host_avatar_url,
        },
        latestAt: tsEmitted,
        messages: [],
      };
      byStream.set(r.stream_id, session);
    }
    session.messages.push({
      id: r.id,
      eventType: r.event_type,
      message: r.message,
      amountMicros: toNullableNumber(r.amount_micros),
      currency: r.currency,
      tsEmitted,
      tsOffsetSeconds: toNullableNumber(r.ts_offset_seconds),
    });
  }

  const sessions = [...byStream.values()];
  for (const s of sessions) s.messages.reverse();

  return { channelId, sessions, truncated };
}

/**
 * Raw `execute` hydrates timestamps as strings on derived/projected columns
 * (the type-OID round-trip isn't always preserved), so a declared `Date` can
 * arrive as a string and blow up on `.getTime()`.
 */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableNumber(value: number | string | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
