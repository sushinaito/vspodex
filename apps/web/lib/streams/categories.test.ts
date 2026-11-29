import { describe, it, expect } from 'vitest';
import {
  TYPE_CATEGORIES,
  canonicalCategoryValue,
  categoryHref,
  findTypeCategory,
  getCategoryLabel,
  isTypeCategory,
  resolveCategoryStreamTypes,
  suggestCategories,
} from './categories';
import { LOCALES } from '@/lib/i18n';

describe('findTypeCategory', () => {
  it('resolves the Japanese label a card chip actually pushes', () => {
    // `deriveCardGame` returns { label: '雑談', slug: null }, so GameChip
    // pushes `?game=雑談`. If this stops resolving, every 雑談 chip goes back
    // to matching nothing.
    expect(findTypeCategory('雑談')?.streamTypes).toEqual(['chat']);
  });

  it('resolves the canonical ASCII value', () => {
    expect(findTypeCategory('chat')?.value).toBe('chat');
  });

  it('resolves romaji and English aliases', () => {
    expect(findTypeCategory('zatsudan')?.value).toBe('chat');
    expect(findTypeCategory('Just Chatting')?.value).toBe('chat');
    expect(findTypeCategory('KARAOKE')?.value).toBe('karaoke');
    expect(findTypeCategory('watch along')?.value).toBe('watchalong');
  });

  it('matches exactly, never as a substring', () => {
    // A substring test would make a genuine game whose name contains "chat"
    // select every 雑談 stream instead.
    expect(findTypeCategory('Chatting Simulator')).toBeNull();
    expect(findTypeCategory('Karaoke Revolution Party')).toBeNull();
  });

  it('returns null for game values and for empty input', () => {
    expect(findTypeCategory('apex')).toBeNull();
    expect(findTypeCategory('Stardew Valley')).toBeNull();
    expect(findTypeCategory('   ')).toBeNull();
  });
});

describe('resolveCategoryStreamTypes', () => {
  it('maps each type category to its classifier value', () => {
    expect(resolveCategoryStreamTypes('歌枠')).toEqual(['karaoke']);
    expect(resolveCategoryStreamTypes('同時視聴')).toEqual(['watchalong']);
    expect(resolveCategoryStreamTypes('コラボ')).toEqual(['collab']);
    expect(resolveCategoryStreamTypes('その他')).toEqual(['other']);
  });

  it('gives freechat no stream type — it is matched by topic_slug', () => {
    expect(resolveCategoryStreamTypes('freechat')).toEqual([]);
    expect(isTypeCategory('freechat')).toBe(true);
  });

  it('is empty for games, so the caller falls back to the slug arms', () => {
    expect(resolveCategoryStreamTypes('valorant')).toEqual([]);
  });
});

describe('getCategoryLabel', () => {
  it('prefers the localized type label', () => {
    expect(getCategoryLabel('chat', 'en')).toBe('Just chatting');
    expect(getCategoryLabel('zatsudan', 'ja')).toBe('雑談');
    expect(getCategoryLabel('other', 'zh-Hant')).toBe('其他');
  });

  it('falls back to the curated game label', () => {
    expect(getCategoryLabel('apex', 'en')).toBe('Apex Legends');
    expect(getCategoryLabel('sf6', 'en')).toBe('Street Fighter 6');
  });

  it('passes free-form LLM game names through unchanged', () => {
    expect(getCategoryLabel('Stardew Valley', 'en')).toBe('Stardew Valley');
  });
});

describe('canonicalCategoryValue', () => {
  it('folds every alias of a type onto one URL', () => {
    for (const v of ['雑談', 'zatsudan', 'Chat', 'just chatting']) {
      expect(canonicalCategoryValue(v)).toBe('chat');
    }
  });

  it('folds a curated game label onto its slug', () => {
    expect(canonicalCategoryValue('Apex Legends')).toBe('apex');
    expect(canonicalCategoryValue('apex')).toBe('apex');
  });

  it('preserves free-form values, trimming only', () => {
    expect(canonicalCategoryValue('  Stardew Valley ')).toBe('Stardew Valley');
  });
});

describe('suggestCategories', () => {
  it('suggests the type whose alias the query is a prefix of', () => {
    expect(suggestCategories('karaok').map((c) => c.value)).toContain('karaoke');
  });

  it('suggests a curated game from a partial label', () => {
    expect(suggestCategories('apex').map((c) => c.value)).toContain('apex');
    expect(suggestCategories('street fighter').map((c) => c.value)).toContain('sf6');
  });

  it('suggests nothing for an unrelated query', () => {
    expect(suggestCategories('花芽')).toEqual([]);
  });

  it('suggests nothing for empty input', () => {
    expect(suggestCategories('  ')).toEqual([]);
  });
});

/**
 * Guards the fold-both-sides invariant. #755 folded only the query side
 * (hiragana → katakana), which silently killed every hiragana alias in the
 * table — ざつだん stopped reaching 雑談 across the header dropdown, the ⌘K
 * palette, /search AND the category-derived stream-results arm. Nothing above
 * noticed because no case exercised a hiragana TABLE entry. Each spelling
 * here was a real dead alias.
 */
describe('hiragana aliases survive query-side folding', () => {
  const deadSpellings: Array<[query: string, value: string]> = [
    ['ざつだん', 'chat'],
    ['おしゃべり', 'chat'],
    ['うた枠', 'karaoke'],
    ['うたわく', 'karaoke'],
    ['どうじしちょう', 'watchalong'],
  ];

  it.each(deadSpellings)('suggests %s → %s', (query, value) => {
    expect(suggestCategories(query).map((c) => c.value)).toContain(value);
  });

  it.each(deadSpellings)('filters %s → %s', (query, value) => {
    expect(findTypeCategory(query)?.value).toBe(value);
  });

  it('round-trips every alias in the table through the canonical value', () => {
    for (const c of TYPE_CATEGORIES) {
      for (const alias of c.aliases) {
        expect(canonicalCategoryValue(alias)).toBe(c.value);
      }
    }
  });

});

describe('categoryHref', () => {
  it('links to the browse page with the canonical value', () => {
    expect(categoryHref('雑談')).toBe('/streams?game=chat');
  });

  it('percent-encodes values with spaces and reserved characters', () => {
    // Free-form classifier names legitimately carry `/` and `:` — the reason
    // the category travels as a query param rather than a path segment.
    expect(categoryHref('Monster Hunter World: Iceborne')).toBe(
      '/streams?game=Monster%20Hunter%20World%3A%20Iceborne',
    );
    expect(categoryHref('Fate/Grand Order')).toBe('/streams?game=Fate%2FGrand%20Order');
  });

  it('opens the live or upcoming tab when asked', () => {
    expect(categoryHref('雑談', 'live')).toBe('/streams/live?game=chat');
    expect(categoryHref('Stardew Valley', 'upcoming')).toBe('/streams/upcoming?game=Stardew%20Valley');
  });
});

describe('localized labels round-trip through search', () => {
  it('resolves every locale\'s chip label back to its category', () => {
    // #915 localized the chips by UI language but left the alias table
    // Japanese/English-only, so a zh-Hans viewer who typed the 杂谈 they saw
    // on a card got no category hit. Every label a chip can show must be a
    // search alias of the category it labels.
    for (const c of TYPE_CATEGORIES) {
      for (const locale of LOCALES) {
        const label = getCategoryLabel(c.value, locale);
        expect(findTypeCategory(label)?.value, `${locale} label "${label}"`).toBe(c.value);
      }
    }
  });
});
