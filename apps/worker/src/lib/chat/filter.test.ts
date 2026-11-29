import { describe, expect, it } from 'vitest';
import { filterAction } from './filter';
import type { FilterContext } from './filter';
import type {
  AddBannerAction,
  AddChatItemAction,
  AddSuperChatItemAction,
  AddSuperStickerItemAction,
} from 'masterchat';

const STREAM_ID = '00000000-0000-0000-0000-000000000001';
const STREAM_START = new Date('2026-05-14T10:00:00Z');

function makeCtx(rosterMatches: Record<string, string> = {}): FilterContext {
  return {
    streamId: STREAM_ID,
    actualStartAt: STREAM_START,
    lookupRosterChannel: (id) => rosterMatches[id] ?? null,
  };
}

const baseChat = {
  type: 'addChatItemAction' as const,
  id: 'chat-1',
  timestamp: new Date('2026-05-14T10:05:00Z'),
  timestampUsec: '1747216200000000',
  message: [{ text: 'hello world' }] as Array<{ text: string }>,
  authorName: 'Alice',
  authorChannelId: 'UCALICE',
  authorPhoto: 'https://yt.example/alice.jpg',
  isOwner: false,
  isModerator: false,
  isVerified: false,
  contextMenuEndpointParams: 'cmp',
};

describe('filterAction', () => {
  describe('AddChatItemAction', () => {
    it('skips non-roster, non-mod, non-owner messages', () => {
      const action = { ...baseChat } as unknown as AddChatItemAction;
      expect(filterAction(action, makeCtx())).toBeNull();
    });

    it('skips member-only "green" messages even when author is roster', () => {
      const action = {
        ...baseChat,
        membership: { status: 'NEW_MEMBER' } as unknown,
      } as unknown as AddChatItemAction;
      // Even with a roster match, membership-tagged messages are excluded.
      expect(
        filterAction(action, makeCtx({ UCALICE: 'roster-uuid-alice' })),
      ).toBeNull();
    });

    it('persists owner messages with isOwner flag', () => {
      const action = { ...baseChat, isOwner: true } as unknown as AddChatItemAction;
      const result = filterAction(action, makeCtx());
      expect(result?.eventType).toBe('owner_message');
      expect(result?.isOwner).toBe(true);
    });

    it('persists moderator messages with isModerator flag', () => {
      const action = {
        ...baseChat,
        isModerator: true,
      } as unknown as AddChatItemAction;
      const result = filterAction(action, makeCtx());
      expect(result?.eventType).toBe('moderator_message');
      expect(result?.isModerator).toBe(true);
    });

    it('persists roster-member chat when author is in roster', () => {
      const action = { ...baseChat } as unknown as AddChatItemAction;
      const result = filterAction(
        action,
        makeCtx({ UCALICE: 'roster-uuid-alice' }),
      );
      expect(result).not.toBeNull();
      expect(result?.eventType).toBe('roster_member_chat');
      expect(result?.authorChannelUuid).toBe('roster-uuid-alice');
      expect(result?.message).toBe('hello world');
    });

    it('owner wins over membership flag (own stream)', () => {
      const action = {
        ...baseChat,
        isOwner: true,
        membership: { status: 'OWNER' } as unknown,
      } as unknown as AddChatItemAction;
      const result = filterAction(action, makeCtx());
      expect(result?.eventType).toBe('owner_message');
    });
  });

  describe('AddSuperChatItemAction', () => {
    const baseSc: AddSuperChatItemAction = {
      type: 'addSuperChatItemAction',
      id: 'sc-1',
      timestamp: new Date('2026-05-14T11:30:00Z'),
      timestampUsec: '1747221000000000',
      authorName: 'Bob',
      authorChannelId: 'UCBOB',
      authorPhoto: 'https://yt.example/bob.jpg',
      message: [{ text: 'thanks for the stream' }] as never,
      amount: 5,
      currency: 'USD',
      color: 'blue' as never,
      significance: 1 as never,
      authorNameTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      timestampColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      headerBackgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      headerTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      bodyBackgroundColor: { r: 30, g: 136, b: 229, opacity: 1 } as never,
      bodyTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      rawMessage: undefined,
      superchat: {} as never,
    };

    it('persists with amount in micros and original currency', () => {
      const result = filterAction(baseSc, makeCtx());
      expect(result?.eventType).toBe('superchat');
      expect(result?.amountMicros).toBe(5_000_000);
      expect(result?.currency).toBe('USD');
    });

    it('handles JPY without fractional units', () => {
      const jpySc = { ...baseSc, amount: 45000, currency: 'JPY' };
      const result = filterAction(jpySc, makeCtx());
      expect(result?.amountMicros).toBe(45_000_000_000);
      expect(result?.currency).toBe('JPY');
    });

    it('handles fractional amounts via Math.round to avoid float drift', () => {
      const oddSc = { ...baseSc, amount: 1.99, currency: 'USD' };
      const result = filterAction(oddSc, makeCtx());
      expect(result?.amountMicros).toBe(1_990_000);
    });

    it('resolves roster author when SC sender is a roster member', () => {
      const result = filterAction(
        baseSc,
        makeCtx({ UCBOB: 'roster-uuid-bob' }),
      );
      expect(result?.authorChannelUuid).toBe('roster-uuid-bob');
      expect(result?.eventType).toBe('superchat');
    });
  });

  describe('AddSuperStickerItemAction', () => {
    const baseSticker: AddSuperStickerItemAction = {
      type: 'addSuperStickerItemAction',
      id: 'sticker-1',
      timestamp: new Date('2026-05-14T11:35:00Z'),
      timestampUsec: '1747221300000000',
      authorName: 'Carol',
      authorChannelId: 'UCCAROL',
      authorPhoto: 'https://yt.example/carol.jpg',
      stickerUrl: 'https://yt.example/sticker.png',
      stickerText: 'GG',
      amount: 10,
      currency: 'USD',
      stickerDisplayWidth: 100,
      stickerDisplayHeight: 100,
      moneyChipBackgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      moneyChipTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
      backgroundColor: { r: 200, g: 100, b: 50, opacity: 1 } as never,
      authorNameTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    };

    it('persists super stickers with stickerText as message', () => {
      const result = filterAction(baseSticker, makeCtx());
      expect(result?.eventType).toBe('super_sticker');
      expect(result?.message).toBe('GG');
      expect(result?.amountMicros).toBe(10_000_000);
    });
  });

  describe('AddBannerAction (pinned)', () => {
    const basePinned: AddBannerAction = {
      type: 'addBannerAction',
      actionId: 'banner-1',
      targetId: 'chat-pinned-1',
      id: 'banner-1',
      title: [{ text: 'Pinned by mod' }] as never,
      message: [{ text: 'Read the rules in description' }] as never,
      timestamp: new Date('2026-05-14T10:30:00Z'),
      timestampUsec: '1747218600000000',
      authorName: 'Mod McMod',
      authorChannelId: 'UCMOD',
      authorPhoto: 'https://yt.example/mod.jpg',
      isOwner: false,
      isModerator: true,
      isVerified: false,
      viewerIsCreator: false,
    };

    it('persists pinned messages', () => {
      const result = filterAction(basePinned, makeCtx());
      expect(result?.eventType).toBe('pinned');
      expect(result?.message).toBe('Read the rules in description');
      expect(result?.isModerator).toBe(true);
    });
  });

  describe('ts_offset_seconds', () => {
    it('computes seconds from stream actual_start_at', () => {
      const action = { ...baseChat, isOwner: true } as unknown as AddChatItemAction;
      const result = filterAction(action, makeCtx());
      // baseChat.timestamp = stream_start + 5 minutes
      expect(result?.tsOffsetSeconds).toBe(300);
    });

    it('is null when stream actual_start_at is null', () => {
      const action = { ...baseChat, isOwner: true } as unknown as AddChatItemAction;
      const result = filterAction(action, {
        streamId: STREAM_ID,
        actualStartAt: null,
        lookupRosterChannel: () => null,
      });
      expect(result?.tsOffsetSeconds).toBeNull();
    });

    it('is null when timestamp is before actual_start_at (clock skew guard)', () => {
      const action = {
        ...baseChat,
        isOwner: true,
        timestamp: new Date('2026-05-14T09:59:00Z'), // before stream start
      } as unknown as AddChatItemAction;
      const result = filterAction(action, makeCtx());
      expect(result?.tsOffsetSeconds).toBeNull();
    });
  });
});

describe('compact presentation compatibility', () => {
  it('preserves custom emoji runs and normal identity/timing fields', () => {
    const message = [{ text: 'hello ' }, { emoji: { emojiId: 'custom', shortcuts: [':custom:'], image: { thumbnails: [{ url: 'https://example.invalid/emoji.png' }] }, isCustomEmoji: true } }];
    const action = { ...baseChat, isOwner: true, message, unusedDiagnostic: 'x'.repeat(10_000) } as unknown as AddChatItemAction;
    const row = filterAction(action, makeCtx())!;
    expect(row.rawJson).toEqual({ v: 1, message });
    expect(row).toMatchObject({ actionId: action.id, authorDisplayName: 'Alice', tsEmitted: action.timestamp, tsOffsetSeconds: 300 });
    expect(JSON.stringify(row.rawJson).length).toBeLessThan(JSON.stringify(action).length / 10);
  });

  it('preserves sticker URL, label, amount, currency, color and timestamp without the upstream payload', () => {
    const action = {
      type: 'addSuperStickerItemAction', id: 'sticker-compact', authorChannelId: 'UCpaid', authorName: 'Paid',
      timestamp: new Date('2026-05-14T10:01:00Z'), amount: 45000, currency: 'JPY',
      stickerUrl: 'https://example.invalid/sticker.png', stickerText: 'GG',
      backgroundColor: { r: 30, g: 136, b: 229, opacity: 255 },
    } as AddSuperStickerItemAction;
    const row = filterAction(action, makeCtx())!;
    expect(row.rawJson).toEqual({ v: 1, stickerUrl: action.stickerUrl });
    expect(row).toMatchObject({ message: 'GG', amountMicros: 45_000_000_000, currency: 'JPY', bodyBackgroundColor: '#1e88e5ff', tsEmitted: action.timestamp, tsOffsetSeconds: 60 });
  });
});
