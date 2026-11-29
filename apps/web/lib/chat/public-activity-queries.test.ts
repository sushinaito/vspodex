import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('@tsukimi/db', () => {
  const sql = Object.assign(
    () => ({}),
    { raw: () => ({}) },
  );
  return {
    currentNativeStorageScope: () => undefined,
    getDb: () => db,
    sql,
    visibleChannelWhere: () => 'visible-channel',
    visibleStreamWhere: () => 'visible-stream',
  };
});

import {
  getPublicChatActivityLog,
  listPublicChatActivity,
  PUBLIC_CHAT_ACTIVITY_LOG_LIMIT,
} from './public-activity-queries';

describe('public chat activity queries', () => {
  beforeEach(() => {
    db.execute.mockReset();
  });

  it('returns a compact, number-normalized channel rail', async () => {
    db.execute.mockResolvedValueOnce([{
      channel_id: 'channel-1',
      slug: 'member',
      display_name: 'Member',
      avatar_url: 'https://example.com/avatar.png',
      message_count: '12',
      stream_count: '3',
    }]);

    await expect(listPublicChatActivity()).resolves.toEqual([{
      channelId: 'channel-1',
      slug: 'member',
      displayName: 'Member',
      avatarUrl: 'https://example.com/avatar.png',
      messageCount: 12,
      streamCount: 3,
    }]);
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it('accepts the own-channel scope without changing the rail shape', async () => {
    db.execute.mockResolvedValueOnce([{
      channel_id: 'channel-1',
      slug: 'member',
      display_name: 'Member',
      avatar_url: null,
      message_count: 4,
      stream_count: 1,
    }]);

    await expect(listPublicChatActivity('own')).resolves.toEqual([{
      channelId: 'channel-1',
      slug: 'member',
      displayName: 'Member',
      avatarUrl: null,
      messageCount: 4,
      streamCount: 1,
    }]);
  });

  it('returns an empty log for a visible member with no cross-channel rows', async () => {
    db.execute.mockResolvedValueOnce([emptyLogRow('channel-1')]);

    await expect(getPublicChatActivityLog('member')).resolves.toEqual({
      channelId: 'channel-1',
      sessions: [],
      truncated: false,
    });
  });

  it('caps a log and restores chronological order inside each stream visit', async () => {
    const newestFirst = Array.from(
      { length: PUBLIC_CHAT_ACTIVITY_LOG_LIMIT + 1 },
      (_, index) => eventRow(index),
    );
    db.execute.mockResolvedValueOnce(newestFirst);

    const log = await getPublicChatActivityLog('member');

    expect(log?.truncated).toBe(true);
    expect(log?.sessions).toHaveLength(1);
    expect(log?.sessions[0]?.messages).toHaveLength(PUBLIC_CHAT_ACTIVITY_LOG_LIMIT);
    expect(log?.sessions[0]?.messages[0]?.id).toBe('event-49');
    expect(log?.sessions[0]?.messages.at(-1)?.id).toBe('event-0');
    expect(log?.sessions[0]?.messages[0]?.amountMicros).toBe(1_000_000);
  });
});

function emptyLogRow(channelId: string) {
  return {
    channel_id: channelId,
    event_id: null,
    event_type: null,
    message: null,
    amount_micros: null,
    currency: null,
    ts_emitted: null,
    ts_offset_seconds: null,
    stream_id: null,
    stream_title: null,
    stream_platform: null,
    stream_video_id: null,
    host_slug: null,
    host_display_name: null,
    host_avatar_url: null,
  };
}

function eventRow(index: number) {
  const timestamp = new Date(Date.UTC(2026, 8, 3, 12, 0, 0) - index * 1_000);
  return {
    channel_id: 'channel-1',
    event_id: `event-${index}`,
    event_type: 'superchat',
    message: `message-${index}`,
    amount_micros: '1000000',
    currency: 'JPY',
    ts_emitted: timestamp,
    ts_offset_seconds: String(100 - index),
    stream_id: 'stream-1',
    stream_title: 'Collab stream',
    stream_platform: 'youtube',
    stream_video_id: 'video-1',
    host_slug: 'host',
    host_display_name: 'Host',
    host_avatar_url: null,
  };
}
