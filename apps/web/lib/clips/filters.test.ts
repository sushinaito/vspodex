import { describe, expect, it } from 'vitest';
import {
  clipMatchesLanguage,
  clipMatchesShorts,
  defaultLanguageParamForLocale,
  languageParamToFilter,
  resolveClipRange,
  clipRangeDays,
  CLIP_RANGE_PARAMS,
  clipFavoritesToggleHref,
  talentClipsHref,
} from './filters';

describe('clip filter hrefs', () => {
  const base = parseClipArchiveFilters({ member: 'hinano', page: '3' });

  it('widens time and language when switching into favourites', () => {
    const url = new URL(clipFavoritesToggleHref(base, { language: 'ja', shorts: 'no', favorites: false }), 'https://x');
    expect(url.searchParams.get('favorites')).toBe('1');
    expect(url.searchParams.get('range')).toBe('all');
    expect(url.searchParams.get('lang')).toBe('all');
    expect(url.searchParams.get('member')).toBe('hinano');
    expect(url.searchParams.get('shorts')).toBe('no');
    expect(url.searchParams.get('page')).toBeNull();
  });

  it('keeps the current filters when switching out of favourites', () => {
    const url = new URL(clipFavoritesToggleHref(base, { language: 'ja', shorts: 'all', favorites: true }), 'https://x');
    expect(url.searchParams.get('favorites')).toBeNull();
    expect(url.searchParams.get('range')).toBe('7d');
    expect(url.searchParams.get('lang')).toBe('ja');
  });

  it('links a talent to all of their clips', () => {
    expect(talentClipsHref('hinano')).toBe('/clips?member=hinano&range=all&lang=all');
  });
});

it('keeps bare and malformed ranges bounded while allowing explicit all-time', () => {
  for (const value of [undefined, null, '', 'invalid', 'ALL', '999d']) expect(resolveClipRange(value)).toBe('7d');
  expect(clipRangeDays(resolveClipRange(undefined))).toBe(7);
  expect(clipRangeDays(resolveClipRange('all'))).toBeUndefined();
  expect(CLIP_RANGE_PARAMS.map((value) => clipRangeDays(resolveClipRange(value))))
    .toEqual([undefined, 3, 7, 30, 90, 180, 365]);
});

describe('defaultLanguageParamForLocale', () => {
  it('maps Japanese and English UI locales to the matching clip language', () => {
    expect(languageParamToFilter(defaultLanguageParamForLocale('ja'))).toEqual(['ja']);
    expect(languageParamToFilter(defaultLanguageParamForLocale('en'))).toEqual(['en']);
  });

  it('accepts both written-Chinese variants for either Chinese UI locale', () => {
    expect(languageParamToFilter(defaultLanguageParamForLocale('zh-Hant'))).toEqual([
      'zh-Hant',
      'zh-Hans',
    ]);
    expect(languageParamToFilter(defaultLanguageParamForLocale('zh-Hans'))).toEqual([
      'zh-Hant',
      'zh-Hans',
    ]);
  });
});

// The client-side twin of the SQL filter — the watch panel filters loaded rows
// rather than re-querying, so these must agree with languageParamToFilter.
describe('clipMatchesLanguage', () => {
  it('accepts every clip under "all", unclassified ones included', () => {
    expect(clipMatchesLanguage('ja', 'all')).toBe(true);
    expect(clipMatchesLanguage(null, 'all')).toBe(true);
  });

  it('collapses both Chinese scripts under the single zh option', () => {
    expect(clipMatchesLanguage('zh-Hant', 'zh')).toBe(true);
    expect(clipMatchesLanguage('zh-Hans', 'zh')).toBe(true);
    expect(clipMatchesLanguage('ja', 'zh')).toBe(false);
  });

  it('excludes unclassified clips from any specific language', () => {
    expect(clipMatchesLanguage(null, 'ja')).toBe(false);
  });
});

describe('clipMatchesShorts', () => {
  it('keeps both formats under "all"', () => {
    expect(clipMatchesShorts(true, 'all')).toBe(true);
    expect(clipMatchesShorts(false, 'all')).toBe(true);
  });

  it('splits the two formats', () => {
    expect(clipMatchesShorts(true, 'only')).toBe(true);
    expect(clipMatchesShorts(false, 'only')).toBe(false);
    expect(clipMatchesShorts(true, 'no')).toBe(false);
    expect(clipMatchesShorts(false, 'no')).toBe(true);
  });
});
import { parseClipArchiveFilters, buildClipHref } from './filters';
import { CLEAR_ARCHIVE_TIME, withArchiveFilter } from '@/lib/streams/archive-filters';

describe('shared archive state for clips', () => {
  it('keeps the seven-day default, legacy members, and explicit all-time removal', () => {
    const state = parseClipArchiveFilters({ talent: 'talent', page: '3' });
    expect(state).toMatchObject({ range: '7d', members: ['talent'], page: 3 });
    const href = buildClipHref(withArchiveFilter(state, CLEAR_ARCHIVE_TIME), { language: 'zh', shorts: 'only', favorites: true });
    const params = Object.fromEntries(new URL(href, 'https://example.com').searchParams);
    expect(params).toEqual({ lang: 'zh', shorts: 'only', favorites: '1', range: 'all', member: 'talent' });
    expect(parseClipArchiveFilters(params)).toMatchObject({ range: null, page: 1, members: ['talent'] });
  });
  it('reuses custom/year precedence, validation, multi-select and its selection limit', () => {
    expect(parseClipArchiveFilters({ range: '7d', year: '2025' })).toMatchObject({ range: null, year: 2025 });
    expect(parseClipArchiveFilters({ year: '2025', from: '2026-01-01', to: '2026-01-31', member: 'a,b,a' }))
      .toMatchObject({ range: null, year: null, from: '2026-01-01', to: '2026-01-31', members: ['a', 'b'] });
    expect(parseClipArchiveFilters({ from: '2026-02-31', to: '2026-03-01' })).toMatchObject({ range: '7d', from: null });
    expect(parseClipArchiveFilters({ member: Array.from({ length: 100 }, (_, i) => `m-${i}`).join(',') }).members.length).toBeLessThan(100);
  });
});
