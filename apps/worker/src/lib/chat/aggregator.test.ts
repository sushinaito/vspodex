import { describe, expect, it } from 'vitest';
import { RECENT_ACTION_WINDOW, StreamAggregator } from './aggregator';
import type {
  AddChatItemAction,
  AddSuperChatItemAction,
  AddSuperStickerItemAction,
} from 'masterchat';

function chat(authorId: string, ts: Date = new Date()): AddChatItemAction {
  return {
    type: 'addChatItemAction',
    id: `chat-${Math.random()}`,
    timestamp: ts,
    timestampUsec: String(ts.getTime() * 1000),
    message: [{ text: 'hi' }] as never,
    authorName: 'A',
    authorChannelId: authorId,
    authorPhoto: '',
    isOwner: false,
    isModerator: false,
    isVerified: false,
    contextMenuEndpointParams: '',
  };
}

function sc(authorId: string, amount: number, currency: string): AddSuperChatItemAction {
  return {
    type: 'addSuperChatItemAction',
    id: `sc-${Math.random()}`,
    timestamp: new Date(),
    timestampUsec: String(Date.now() * 1000),
    authorName: 'B',
    authorChannelId: authorId,
    authorPhoto: '',
    message: null,
    amount,
    currency,
    color: 'blue' as never,
    significance: 1 as never,
    authorNameTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    timestampColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    headerBackgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    headerTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    bodyBackgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    bodyTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    rawMessage: undefined,
    superchat: {} as never,
  };
}

function sticker(authorId: string, amount: number, currency: string): AddSuperStickerItemAction {
  return {
    type: 'addSuperStickerItemAction',
    id: `sk-${Math.random()}`,
    timestamp: new Date(),
    timestampUsec: String(Date.now() * 1000),
    authorName: 'C',
    authorChannelId: authorId,
    authorPhoto: '',
    stickerUrl: '',
    stickerText: '',
    amount,
    currency,
    stickerDisplayWidth: 0,
    stickerDisplayHeight: 0,
    moneyChipBackgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    moneyChipTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    backgroundColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
    authorNameTextColor: { r: 0, g: 0, b: 0, opacity: 1 } as never,
  };
}

describe('StreamAggregator', () => {
  it('counts total messages and unique chatters from chat actions', () => {
    const agg = new StreamAggregator();
    agg.observe(chat('UCALICE'));
    agg.observe(chat('UCBOB'));
    agg.observe(chat('UCALICE')); // duplicate author
    const snap = agg.snapshot();
    expect(snap.totalMessagesSeen).toBe(3);
    expect(snap.uniqueChattersSeen).toBe(2);
  });

  it('sums SC totals per currency in micros', () => {
    const agg = new StreamAggregator();
    agg.observe(sc('UCBOB', 5, 'USD'));
    agg.observe(sc('UCBOB', 10, 'USD'));
    agg.observe(sc('UCCAROL', 45000, 'JPY'));
    agg.observe(sticker('UCDAN', 2, 'USD'));
    const snap = agg.snapshot();
    expect(snap.scTotalsByCurrency).toEqual({
      USD: 17_000_000,
      JPY: 45_000_000_000,
    });
  });

  it('still counts SCs toward unique chatters and messages', () => {
    const agg = new StreamAggregator();
    agg.observe(sc('UCBOB', 5, 'USD'));
    agg.observe(chat('UCBOB'));
    const snap = agg.snapshot();
    expect(snap.totalMessagesSeen).toBe(2);
    expect(snap.uniqueChattersSeen).toBe(1);
  });

  it('tracks peak messages per minute across bucket rollovers (using action.timestamp)', () => {
    const agg = new StreamAggregator();
    const t0 = new Date('2026-05-14T10:00:30Z');
    // 3 messages in minute 0
    agg.observe(chat('A', t0));
    agg.observe(chat('B', t0));
    agg.observe(chat('C', t0));
    // 2 messages in minute 1
    const t1 = new Date(t0.getTime() + 60_000);
    agg.observe(chat('D', t1));
    agg.observe(chat('E', t1));
    // 5 messages in minute 2 — new peak
    const t2 = new Date(t0.getTime() + 120_000);
    for (const a of ['F', 'G', 'H', 'I', 'J']) agg.observe(chat(a, t2));
    const snap = agg.snapshot();
    expect(snap.peakMessagesPerMinute).toBe(5);
  });

  it('snapshot includes current-minute count even when no rollover yet', () => {
    const agg = new StreamAggregator();
    const t = new Date();
    agg.observe(chat('A', t));
    agg.observe(chat('B', t));
    const snap = agg.snapshot();
    // current minute has 2; never rolled over, so peak should still surface 2
    expect(snap.peakMessagesPerMinute).toBe(2);
  });

  // A rebuilt masterchat client re-delivers actions this aggregator has
  // already counted (a live reload backlog, or a re-read replay page).
  it('counts a re-delivered action once', () => {
    const agg = new StreamAggregator();
    const t = new Date('2026-10-01T00:00:30Z');
    const paid = { ...sc('UCBOB', 5, 'USD'), timestamp: t };
    const msg = chat('UCALICE', t);
    for (const a of [paid, msg, paid, msg]) agg.observe(a);
    expect(agg.snapshot()).toEqual({
      totalMessagesSeen: 2,
      uniqueChattersSeen: 2,
      peakMessagesPerMinute: 2,
      scTotalsByCurrency: { USD: 5_000_000 },
    });
  });

  it('still counts different action types that share an id', () => {
    const agg = new StreamAggregator();
    const paid = sc('UCBOB', 5, 'USD');
    agg.observe(paid);
    agg.observe({ ...paid, type: 'addSuperChatTickerAction' } as never);
    expect(agg.snapshot().totalMessagesSeen).toBe(2);
    expect(agg.snapshot().scTotalsByCurrency).toEqual({ USD: 5_000_000 });
  });

  // A banner's `id` is the pinned message's; `actionId` is the pin itself.
  it('counts each pin of a message once, keyed by the banner actionId', () => {
    const agg = new StreamAggregator();
    const msg = chat('UCALICE');
    const pin = (actionId: string) => ({
      type: 'addBannerAction', actionId, targetId: 'chat-items', id: msg.id,
      authorChannelId: 'UCALICE', timestamp: msg.timestamp,
    }) as never;
    // Message, first pin, re-pin after an unpin, then a re-delivered re-pin.
    for (const a of [msg, pin('pin-1'), pin('pin-2'), pin('pin-2')]) agg.observe(a);
    expect(agg.snapshot().totalMessagesSeen).toBe(3);
  });

  it(`remembers only the last ${RECENT_ACTION_WINDOW} counted actions`, () => {
    const agg = new StreamAggregator();
    const first = chat('UCFIRST');
    agg.observe(first);
    for (let i = 1; i < RECENT_ACTION_WINDOW; i++) agg.observe(chat(`UC${i}`));
    agg.observe(first); // still inside the window
    expect(agg.snapshot().totalMessagesSeen).toBe(RECENT_ACTION_WINDOW);
    agg.observe(chat('UCNEWER'));
    agg.observe(first); // evicted, so memory stays bounded
    expect(agg.snapshot().totalMessagesSeen).toBe(RECENT_ACTION_WINDOW + 2);
  });
});
