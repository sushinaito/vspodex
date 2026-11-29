import { describe, expect, it } from 'vitest';
import { isSubtitleFeedbackReason } from './feedback';

describe('subtitle feedback validation', () => {
  it('accepts only the fixed reason vocabulary', () => {
    expect(isSubtitleFeedbackReason('translation')).toBe(true);
    expect(isSubtitleFeedbackReason('timing')).toBe(true);
    expect(isSubtitleFeedbackReason('write whatever I want')).toBe(false);
  });
});
