import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Masterchat } from 'masterchat';

const require = createRequire(import.meta.url);
const CommonJsMasterchat = (require('masterchat') as { Masterchat: typeof Masterchat }).Masterchat;
const photo = { thumbnails: [{ url: 'https://example.invalid/avatar.png' }] };
const memberBadge = {
  liveChatAuthorBadgeRenderer: {
    tooltip: 'Member (1 month)',
    customThumbnail: photo,
  },
};

function giftRenderer(badges: unknown[] | undefined, ticker: boolean) {
  return {
    id: 'gift-1',
    ...(ticker ? {} : { timestampUsec: '1789213773000000' }),
    authorExternalChannelId: 'UCgifter',
    header: {
      liveChatSponsorshipsHeaderRenderer: {
        authorName: { simpleText: 'Gift purchaser' },
        authorPhoto: photo,
        primaryText: { runs: [{ text: 'Gifted ' }, { text: '5' }, { text: ' ' }, { text: 'Channel' }] },
        image: photo,
        ...(badges === undefined ? {} : { authorBadges: badges }),
      },
    },
  };
}

function giftAction(badges: unknown[] | undefined, ticker: boolean) {
  const renderer = { liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: giftRenderer(badges, ticker) };
  return ticker
    ? {
        addLiveChatTickerItemAction: {
          durationSec: '10',
          item: {
            liveChatTickerSponsorItemRenderer: {
              id: 'ticker-1',
              authorExternalChannelId: 'UCgifter',
              sponsorPhoto: photo,
              fullDurationSec: 10,
              showItemEndpoint: { showLiveChatItemEndpoint: { renderer } },
            },
          },
        },
      }
    : { addChatItemAction: { item: renderer } };
}

const ordinaryMessage = {
  addChatItemAction: {
    item: {
      liveChatTextMessageRenderer: {
        id: 'message-1',
        timestampUsec: '1789213774000000',
        authorExternalChannelId: 'UCchatter',
        authorName: { simpleText: 'Chatter' },
        authorPhoto: photo,
        message: { runs: [{ text: 'Still here' }] },
        contextMenuEndpoint: { liveChatItemContextMenuEndpoint: { params: 'fixture' } },
      },
    },
  },
};

afterEach(() => vi.restoreAllMocks());

// Exercise both published entry points: the worker build can load the CommonJS
// dependency, while source/test imports use ESM. No YouTube requests are made.
describe.each([['ESM', Masterchat], ['CommonJS', CommonJsMasterchat]] as const)('%s gift parser', (_, Client) => {
  it.each([
    ['missing badges', undefined, undefined],
    ['empty badges', [], undefined],
    ['non-membership badge', [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'VERIFIED' } } }], undefined],
    ['membership badge', [memberBadge], { status: 'Member', since: '1 month', thumbnail: 'https://example.invalid/avatar.png' }],
  ] as const)('preserves a batch with %s in announcements and tickers', async (_name, badges, membership) => {
    const client = new Client('video-id', 'channel-id');
    const post = vi.spyOn(client as unknown as { post: () => Promise<unknown> }, 'post').mockResolvedValue({
      continuationContents: {
        liveChatContinuation: {
          continuations: [{ timedContinuationData: { continuation: 'next-page', timeoutMs: 1000 } }],
          actions: [giftAction(badges ? [...badges] : undefined, false), giftAction(badges ? [...badges] : undefined, true), ordinaryMessage],
        },
      },
    });

    const response = await client.fetch('fixture-continuation');
    expect(response.actions).toHaveLength(3);
    expect(response.actions[0]).toMatchObject({
      type: 'membershipGiftPurchaseAction', id: 'gift-1', amount: 5,
      authorName: 'Gift purchaser', channelName: 'Channel', membership,
    });
    expect(response.actions[1]).toMatchObject({
      type: 'addMembershipTickerAction',
      contents: { id: 'gift-1', amount: 5, membership },
    });
    expect(response.actions[2]).toMatchObject({ type: 'addChatItemAction', id: 'message-1' });
    expect(response.continuation).toEqual({ token: 'next-page', timeoutMs: 1000 });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

const malformedMembership = {
  addChatItemAction: { item: { liveChatMembershipItemRenderer: {
    id: 'bad-membership', timestampUsec: '1789213773000000',
    authorExternalChannelId: 'UCmember', authorName: { simpleText: 'Member' },
    authorPhoto: photo, authorBadges: [memberBadge], empty: true,
    // Observed upstream shape: no duration after the first header run.
    headerPrimaryText: { runs: [{ text: 'Member for ' }] },
  } } },
};

describe.each([['ESM', Masterchat], ['CommonJS', CommonJsMasterchat]] as const)('%s malformed action isolation', (_, Client) => {
  it.each([true, false])('preserves neighbors and continuation in live=%s', async (live) => {
    const client = new Client('video-id', 'channel-id');
    client.isLive = live;
    const actions = [ordinaryMessage, malformedMembership, giftAction(undefined, false)];
    vi.spyOn(client as unknown as { post: () => Promise<unknown> }, 'post').mockResolvedValue({
      continuationContents: { liveChatContinuation: {
        continuations: [{ timedContinuationData: { continuation: 'next-page', timeoutMs: 1000 } }],
        actions: live ? actions : actions.map((action) => ({ replayChatItemAction: { actions: [action] } })),
      } },
    });
    const response = await client.fetch('fixture-continuation');
    expect(response.parseErrors).toBe(1);
    expect(response.actions.map((a) => a.type)).toEqual(['addChatItemAction', 'membershipGiftPurchaseAction']);
    expect(response.continuation).toEqual({ token: 'next-page', timeoutMs: 1000 });
  });
});
