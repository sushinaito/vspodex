import { describe, expect, it } from 'vitest';
import {
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_PAGE_PATH_LENGTH,
  isFeedbackCategory,
  normalizeFeedbackBody,
  normalizeFeedbackPagePath,
  truncateFeedbackText,
} from './feedback';

describe('feedback helpers', () => {
  it('rejects unknown categories', () => {
    expect(isFeedbackCategory('spam')).toBe(false);
    expect(isFeedbackCategory('')).toBe(false);
    expect(isFeedbackCategory(null)).toBe(false);
  });

  it('trims a valid body', () => {
    expect(normalizeFeedbackBody('  the search box hid live rows  ')).toBe(
      'the search box hid live rows',
    );
  });

  it('rejects empty or oversized bodies before any trim work on a huge paste', () => {
    expect(normalizeFeedbackBody('   ')).toBeNull();
    expect(normalizeFeedbackBody('a'.repeat(MAX_FEEDBACK_BODY_LENGTH + 1))).toBeNull();
    expect(normalizeFeedbackBody('a'.repeat(MAX_FEEDBACK_BODY_LENGTH))).toHaveLength(
      MAX_FEEDBACK_BODY_LENGTH,
    );
  });
});

describe('anonymous feedback helpers', () => {
  it('keeps a plain same-site page path and rejects everything else', () => {
    expect(normalizeFeedbackPagePath('/ja/watch/youtube/abc?t=12')).toBe('/ja/watch/youtube/abc?t=12');
    expect(normalizeFeedbackPagePath('https://evil.example/')).toBeNull();
    expect(normalizeFeedbackPagePath('//evil.example/')).toBeNull();
    expect(normalizeFeedbackPagePath('/'.padEnd(MAX_FEEDBACK_PAGE_PATH_LENGTH + 1, 'x'))).toBeNull();
    expect(normalizeFeedbackPagePath('/a b')).toBeNull();
    expect(normalizeFeedbackPagePath('/<script>')).toBeNull();
    expect(normalizeFeedbackPagePath(42)).toBeNull();
  });

  it('trims, bounds and nulls free-form context', () => {
    expect(truncateFeedbackText('  Mozilla/5.0  ', 5)).toBe('Mozil');
    expect(truncateFeedbackText('   ', 5)).toBeNull();
    expect(truncateFeedbackText(undefined, 5)).toBeNull();
  });
});
