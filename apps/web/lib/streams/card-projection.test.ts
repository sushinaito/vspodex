import { describe, it, expect } from 'vitest';
import { deriveCardGame } from './card-projection';

const classifiedAt = new Date('2026-01-01T00:00:00Z');

describe('deriveCardGame', () => {
  it('renders a type chip slug for classified other streams without a game or hashtag', () => {
    expect(
      deriveCardGame({
        streamType: 'other',
        gameCanonical: null,
        resolvedTopicSlug: null,
        topicSlug: null,
        classifiedAt,
        title: '夜中にいきなりさ',
      }),
    ).toEqual({ label: 'other', slug: 'other' });
  });

  it('keeps a title hashtag ahead of the generic other chip', () => {
    expect(
      deriveCardGame({
        streamType: 'other',
        gameCanonical: null,
        resolvedTopicSlug: null,
        topicSlug: null,
        classifiedAt,
        title: '【#ぶいすぽ激ロー】メンバー観戦',
      }),
    ).toEqual({ label: 'ぶいすぽ激ロー', slug: null });
  });

  it('still prefers gameCanonical over the other chip', () => {
    expect(
      deriveCardGame({
        streamType: 'other',
        gameCanonical: 'Mahjong Soul',
        resolvedTopicSlug: null,
        topicSlug: null,
        classifiedAt,
        title: '麻雀大会',
      }),
    ).toEqual({ label: 'Mahjong Soul', slug: null });
  });
});
