import { describe, expect, it } from 'vitest';
import {
  parsePublicChatActivityScope,
  serializeChatActivityLog,
} from './activity-shared';

describe('serializeChatActivityLog', () => {
  it('turns every server timestamp into an ISO string', () => {
    const log = serializeChatActivityLog({
      channelId: 'channel-1',
      truncated: false,
      sessions: [{
        streamId: 'stream-1',
        title: 'Free chat',
        platform: 'youtube',
        platformVideoId: 'video-1',
        host: {
          slug: 'host',
          displayName: 'Host',
          avatarUrl: null,
        },
        latestAt: new Date('2026-09-03T03:02:01.000Z'),
        messages: [{
          id: 'event-1',
          eventType: 'moderator_message',
          message: 'hello',
          amountMicros: null,
          currency: null,
          tsEmitted: new Date('2026-09-03T03:01:00.000Z'),
          tsOffsetSeconds: 42,
        }],
      }],
    });

    expect(log.sessions[0]?.latestAt).toBe('2026-09-03T03:02:01.000Z');
    expect(log.sessions[0]?.messages[0]?.tsEmitted).toBe('2026-09-03T03:01:00.000Z');
  });
});

describe('parsePublicChatActivityScope', () => {
  it('treats a missing or empty value as the historical cross-channel view', () => {
    expect(parsePublicChatActivityScope(null)).toBe('others');
    expect(parsePublicChatActivityScope('')).toBe('others');
  });

  it('accepts the two known scopes and rejects anything else', () => {
    expect(parsePublicChatActivityScope('others')).toBe('others');
    expect(parsePublicChatActivityScope('own')).toBe('own');
    expect(parsePublicChatActivityScope('all')).toBeNull();
    expect(parsePublicChatActivityScope('OWN')).toBeNull();
  });
});
