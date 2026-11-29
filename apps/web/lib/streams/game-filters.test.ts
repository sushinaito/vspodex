import { describe, expect, it } from 'vitest';
import {
  buildAllBranchesHref,
  clearBranchHref,
  buildFeedHref,
  isGameFilterSlug,
  readBranchParam,
  readGameParam,
} from './game-filters';

describe('game filter param helpers', () => {
  it('accepts only exact known game filter slugs', () => {
    expect(isGameFilterSlug('apex')).toBe(true);
    expect(isGameFilterSlug('rainbow-six')).toBe(true);
    expect(isGameFilterSlug('Apex')).toBe(false);
    expect(isGameFilterSlug('')).toBe(false);
    expect(isGameFilterSlug(null)).toBe(false);
  });

  it('reads the first branch param and normalizes case', () => {
    expect(readBranchParam('jp')).toBe('JP');
    expect(readBranchParam('EN')).toBe('EN');
    expect(readBranchParam(['en', 'jp'])).toBe('EN');
    expect(readBranchParam('kr')).toBeNull();
    expect(readBranchParam(undefined)).toBeNull();
  });

  it('passes through any non-empty game param verbatim', () => {
    // Curated slugs round-trip unchanged …
    expect(readGameParam('sf6')).toBe('sf6');
    expect(readGameParam(['minecraft', 'apex'])).toBe('minecraft');
    // … and so does anything else, since the chip can now ferry free-form
    // labels (LLM gameCanonical, hashtag tags) as filter values too.
    expect(readGameParam('SF6')).toBe('SF6');
    expect(readGameParam('Stardew Valley')).toBe('Stardew Valley');
    expect(readGameParam('ぶいすぽ激ロー')).toBe('ぶいすぽ激ロー');
    // Whitespace trims to nothing → null; truly absent → null.
    expect(readGameParam('  ')).toBeNull();
    expect(readGameParam(undefined)).toBeNull();
  });
});

describe('buildFeedHref', () => {
  it('adds branch and game params while preserving unrelated params', () => {
    expect(
      buildFeedHref('/streams?range=3d', {
        branch: 'JP',
        game: 'apex',
      }),
    ).toBe('/streams?range=3d&branch=jp&game=apex');
  });

  it('replaces existing branch and game params', () => {
    expect(
      buildFeedHref('/?branch=en&game=valorant', {
        branch: 'JP',
        game: 'minecraft',
      }),
    ).toBe('/?branch=jp&game=minecraft');
  });

  it('removes branch and game params when filters are cleared', () => {
    expect(
      buildFeedHref('/favorites?branch=jp&game=apex&view=list', {
        branch: null,
        game: null,
      }),
    ).toBe('/favorites?view=list');
  });

  it('returns the bare path when the last query params are removed', () => {
    expect(
      buildFeedHref('/channels?branch=jp&game=apex', {
        branch: null,
        game: null,
      }),
    ).toBe('/channels');
  });
});

describe('buildAllBranchesHref', () => {
  it('turns the branch filter off explicitly so a saved preference cannot re-apply it', () => {
    expect(buildAllBranchesHref(null)).toBe('/?branch=all');
    expect(readBranchParam('all')).toBeNull();
  });

  it('keeps an active game filter', () => {
    expect(buildAllBranchesHref('Apex Legends')).toBe('/?branch=all&game=Apex+Legends');
  });
});

describe('clearBranchHref', () => {
  it('turns the branch off explicitly only when a saved preference would re-apply it', () => {
    expect(clearBranchHref(null, true)).toBe('/?branch=all');
    expect(clearBranchHref('Apex Legends', true)).toBe('/?branch=all&game=Apex+Legends');
  });

  it('keeps the static home when the branch only came from the URL', () => {
    expect(clearBranchHref(null, false)).toBe('/');
    expect(clearBranchHref('Apex Legends', false)).toBe('/?game=Apex+Legends');
  });
});
