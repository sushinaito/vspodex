import { describe, expect, it } from 'vitest';
import { providerRetryAfterMs } from './retry-after';
describe('provider retry delay', () => {
  it('uses the longest valid body/header hint and preserves fractional seconds', () => {
    expect(providerRetryAfterMs('12', { retry_after: 12.001 })).toBe(12001);
    expect(
      providerRetryAfterMs(null, {
        error: { details: [{ retryDelay: '56s' }] },
      }),
    ).toBe(56000);
    expect(
      providerRetryAfterMs(
        'Sat, 12 Sep 2026 00:02:00 GMT',
        null,
        Date.parse('2026-09-12T00:00:00Z'),
      ),
    ).toBe(120000);
  });
  it.each([NaN, Infinity, -5, '10'])('ignores malformed body values %s', (value) => {
    expect(providerRetryAfterMs(null, { retry_after: value })).toBeNull();
  });
});
