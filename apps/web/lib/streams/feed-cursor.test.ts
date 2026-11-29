import { describe, expect, it } from 'vitest';
import { readFeedCursor, writeFeedCursor } from './feed-cursor';

const ID = '00000000-0000-4000-8000-000000000001';

describe('feed cursor', () => {
  it('accepts Date values and ISO strings from a cached result', () => {
    expect(writeFeedCursor(new Date('2026-09-05T12:00:00Z'), ID)).toBe(writeFeedCursor('2026-09-05T12:00:00.000Z', ID));
  });
  it('accepts legacy timestamp-only links and the first array value', () => {
    expect(readFeedCursor(['2026-09-05T12:00:00Z', 'bad'])).toEqual({ at: '2026-09-05T12:00:00.000Z' });
  });
  it.each([
    '', 'bad', 'x'.repeat(129),
    `2026-02-30T12:00:00Z|${ID}`,
    `2026-09-05T25:00:00Z|${ID}`,
    `2026-09-05T12:00:00.1234567Z|${ID}`,
    `2026-09-05T12:00:00+99:00|${ID}`,
    '2026-09-05T12:00:00Z|not-a-uuid',
    `2026-09-05T12:00:00Z|${ID}|extra`,
  ])('rejects malformed input %s', (value) => { expect(readFeedCursor(value)).toBeUndefined(); });
});
