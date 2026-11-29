import { expect, it } from 'vitest';
import { backgroundQuotaLimit, decidePollQuota } from './poll-quota';

it('holds 300 units aside from the background allowance at every supported limit', () => {
  expect(backgroundQuotaLimit(60000)).toBe(50680);
  expect(backgroundQuotaLimit(10000)).toBe(3180);
  expect(backgroundQuotaLimit(6000)).toBe(0);
});

it('paces only non-comment usage and keeps its existing midnight headroom', () => {
  const input = { unitsUsed: 50780, backgroundUnitsUsed: 50480, limit: 60000,
    mode: 'normal' as const, usageDate: '2026-09-28' };
  const capacity = { now: new Date('2026-09-29T06:30:00Z'), batch: 8, tickMs: 30000 };
  const decision = decidePollQuota(input, capacity);
  expect(decision.backgroundLimit).toBe(50680);
  expect(decision.rolloverReserveUnits).toBe(144);
  expect(decision.remainingUnits).toBe(56);
  expect(decidePollQuota({ ...input, backgroundUnitsUsed: 50680 }, capacity).pollsPerTick).toBe(0);
});
