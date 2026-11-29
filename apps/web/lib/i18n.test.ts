import { describe, it, expect } from 'vitest';
import {
  detectLocaleFromAcceptLanguage,
  detectLocaleFromCountry,
  detectLocaleFromHeaders,
  parseLocale,
  pickBestLocale,
} from './i18n';

describe('parseLocale', () => {
  it('accepts each supported locale', () => {
    expect(parseLocale('zh-Hant')).toBe('zh-Hant');
    expect(parseLocale('zh-Hans')).toBe('zh-Hans');
    expect(parseLocale('en')).toBe('en');
    expect(parseLocale('ja')).toBe('ja');
  });

  it('rejects unknown values, wrong types, and casing variants', () => {
    expect(parseLocale('ko')).toBeNull();
    expect(parseLocale('zh')).toBeNull();
    expect(parseLocale('EN')).toBeNull();
    expect(parseLocale(undefined)).toBeNull();
    expect(parseLocale(null)).toBeNull();
    expect(parseLocale(42)).toBeNull();
  });
});

describe('detectLocaleFromAcceptLanguage', () => {
  it('returns null for empty / missing input', () => {
    expect(detectLocaleFromAcceptLanguage(null)).toBeNull();
    expect(detectLocaleFromAcceptLanguage('')).toBeNull();
  });

  it('maps simple language tags to supported locales', () => {
    expect(detectLocaleFromAcceptLanguage('ja')).toBe('ja');
    expect(detectLocaleFromAcceptLanguage('en-US')).toBe('en');
    expect(detectLocaleFromAcceptLanguage('zh-TW')).toBe('zh-Hant');
    expect(detectLocaleFromAcceptLanguage('zh-CN')).toBe('zh-Hans');
    expect(detectLocaleFromAcceptLanguage('zh-Hant-HK')).toBe('zh-Hant');
    expect(detectLocaleFromAcceptLanguage('zh-Hans-SG')).toBe('zh-Hans');
  });

  it('treats bare zh as Traditional Chinese (matches DEFAULT_LOCALE)', () => {
    // Documents the deliberate choice: bare `zh` is ambiguous, and we resolve
    // it to zh-Hant to stay consistent with the platform default. Modern
    // browsers send a region/script subtag, so this rarely fires in practice.
    expect(detectLocaleFromAcceptLanguage('zh')).toBe('zh-Hant');
  });

  it('honors q-value ordering', () => {
    expect(detectLocaleFromAcceptLanguage('en;q=0.5, ja;q=0.9')).toBe('ja');
    expect(detectLocaleFromAcceptLanguage('zh-CN;q=0.6, zh-TW;q=0.9')).toBe('zh-Hant');
  });

  it('preserves source order when q-values tie', () => {
    expect(detectLocaleFromAcceptLanguage('ja, en')).toBe('ja');
    expect(detectLocaleFromAcceptLanguage('en, ja')).toBe('en');
  });

  it('skips entries with q=0 and unsupported languages', () => {
    expect(detectLocaleFromAcceptLanguage('ko;q=1.0, en;q=0.5')).toBe('en');
    expect(detectLocaleFromAcceptLanguage('en;q=0, ja;q=0.5')).toBe('ja');
    expect(detectLocaleFromAcceptLanguage('*')).toBeNull();
  });

  it('treats malformed q values as filtered out', () => {
    expect(detectLocaleFromAcceptLanguage('en;q=, ja;q=0.5')).toBe('ja');
    expect(detectLocaleFromAcceptLanguage('en;q=abc, ja;q=0.5')).toBe('ja');
  });

  it('returns null when nothing in the header is supported', () => {
    expect(detectLocaleFromAcceptLanguage('ko, vi')).toBeNull();
  });
});

describe('pickBestLocale', () => {
  it('falls back to DEFAULT_LOCALE (zh-Hant) for null / empty / whitespace', () => {
    expect(pickBestLocale(null)).toBe('zh-Hant');
    expect(pickBestLocale('')).toBe('zh-Hant');
    expect(pickBestLocale('   ')).toBe('zh-Hant');
  });

  it('returns the matched supported locale when one is present', () => {
    expect(pickBestLocale('ja')).toBe('ja');
    expect(pickBestLocale('ja,en;q=0.5')).toBe('ja');
    expect(pickBestLocale('zh-CN')).toBe('zh-Hans');
    expect(pickBestLocale('zh-TW')).toBe('zh-Hant');
    expect(pickBestLocale('en-US,en;q=0.9')).toBe('en');
  });

  it('falls back to en when header is parseable but has no supported tag', () => {
    expect(pickBestLocale('ko, vi')).toBe('en');
    expect(pickBestLocale('*')).toBe('en');
  });
});

describe('detectLocaleFromCountry', () => {
  it('returns null for empty or malformed country codes', () => {
    expect(detectLocaleFromCountry(null)).toBeNull();
    expect(detectLocaleFromCountry('')).toBeNull();
    expect(detectLocaleFromCountry('USA')).toBeNull();
    expect(detectLocaleFromCountry('1')).toBeNull();
  });

  it('maps Japan to ja', () => {
    expect(detectLocaleFromCountry('JP')).toBe('ja');
    expect(detectLocaleFromCountry('jp')).toBe('ja');
  });

  it('maps Traditional-Chinese regions to zh-Hant', () => {
    expect(detectLocaleFromCountry('TW')).toBe('zh-Hant');
    expect(detectLocaleFromCountry('HK')).toBe('zh-Hant');
    expect(detectLocaleFromCountry('MO')).toBe('zh-Hant');
  });

  it('maps mainland China to zh-Hans', () => {
    expect(detectLocaleFromCountry('CN')).toBe('zh-Hans');
  });

  it('maps Singapore and Malaysia to en (English/Malay dominate; zh-CN Accept-Language still wins earlier)', () => {
    expect(detectLocaleFromCountry('SG')).toBe('en');
    expect(detectLocaleFromCountry('MY')).toBe('en');
  });

  it('falls back to en for unmapped countries', () => {
    expect(detectLocaleFromCountry('US')).toBe('en');
    expect(detectLocaleFromCountry('DE')).toBe('en');
    expect(detectLocaleFromCountry('KR')).toBe('en');
  });
});

describe('detectLocaleFromHeaders', () => {
  function headers(entries: Record<string, string | null>): Pick<Headers, 'get'> {
    return {
      get(name: string) {
        const value = entries[name.toLowerCase()];
        return value ?? null;
      },
    };
  }

  it('prefers Accept-Language over country', () => {
    const result = detectLocaleFromHeaders(
      headers({ 'accept-language': 'ja', 'x-vercel-ip-country': 'TW' }),
    );
    expect(result).toBe('ja');
  });

  it('falls back to country when Accept-Language has no supported locale', () => {
    const result = detectLocaleFromHeaders(
      headers({ 'accept-language': 'ko, vi', 'x-vercel-ip-country': 'TW' }),
    );
    expect(result).toBe('zh-Hant');
  });

  it('returns null when neither header yields a locale', () => {
    const result = detectLocaleFromHeaders(
      headers({ 'accept-language': 'ko', 'x-vercel-ip-country': null }),
    );
    expect(result).toBeNull();
  });
});
