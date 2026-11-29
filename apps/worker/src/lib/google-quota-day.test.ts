import { describe, expect, it } from 'vitest';
import { googleQuotaDayKey, nextGoogleQuotaResetIso } from './google-quota-day';

describe('Google Pacific quota boundary', () => {
  it.each([
    ['2026-09-12T06:59:59.999Z', '2026-09-11', '2026-09-12T07:00:00.000Z'],
    ['2026-09-12T07:00:00.000Z', '2026-09-12', '2026-09-13T07:00:00.000Z'],
    ['2026-01-01T07:59:59.999Z', '2025-12-31', '2026-01-01T08:00:00.000Z'],
    ['2026-01-01T08:00:00.000Z', '2026-01-01', '2026-01-02T08:00:00.000Z'],
    ['2026-03-08T08:00:00.000Z', '2026-03-08', '2026-03-09T07:00:00.000Z'],
    ['2026-03-08T10:30:00.000Z', '2026-03-08', '2026-03-09T07:00:00.000Z'],
    ['2026-11-01T07:00:00.000Z', '2026-11-01', '2026-11-02T08:00:00.000Z'],
    ['2026-11-01T09:30:00.000Z', '2026-11-01', '2026-11-02T08:00:00.000Z'],
  ])('maps %s to its day and next actual midnight', (at, day, reset) => {
    expect(googleQuotaDayKey(Date.parse(at))).toBe(day);
    expect(nextGoogleQuotaResetIso(Date.parse(at))).toBe(reset);
  });
});
