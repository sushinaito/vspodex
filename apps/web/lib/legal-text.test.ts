import { describe, expect, it } from 'vitest';
import { formatLegalDate, legalGap, legalStop } from './legal-text';

describe('legal text glue', () => {
  it('formats the last-updated day in the page locale without shifting it', () => {
    expect(formatLegalDate('2026-09-24', 'en')).toBe('September 24, 2026');
    expect(formatLegalDate('2026-09-24', 'ja')).toBe('2026年9月24日');
    expect(formatLegalDate('2026-09-24', 'zh-Hant')).toBe('2026年9月24日');
  });

  it('uses CJK punctuation and spacing outside English', () => {
    expect(legalStop('en')).toBe('.');
    expect(legalGap('en')).toBe(' ');
    for (const locale of ['ja', 'zh-Hant', 'zh-Hans'] as const) {
      expect(legalStop(locale)).toBe('。');
      expect(legalGap(locale)).toBe('');
    }
  });
});
