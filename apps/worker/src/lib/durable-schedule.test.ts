import { describe, it, expect } from 'vitest';
import { mostRecentSlot } from './durable-schedule';

const AT = { hour: 8, minute: 30 };

describe('mostRecentSlot', () => {
  it('returns today’s slot once the time has passed', () => {
    const slot = mostRecentSlot(new Date('2026-08-01T09:00:00Z'), AT);
    expect(slot.toISOString()).toBe('2026-08-01T08:30:00.000Z');
  });

  it('returns yesterday’s slot before the time arrives', () => {
    const slot = mostRecentSlot(new Date('2026-08-01T08:00:00Z'), AT);
    expect(slot.toISOString()).toBe('2026-07-31T08:30:00.000Z');
  });

  it('treats the boundary itself as claimable', () => {
    const slot = mostRecentSlot(new Date('2026-08-01T08:30:00Z'), AT);
    expect(slot.toISOString()).toBe('2026-08-01T08:30:00.000Z');
  });

  it('rolls back across a year boundary', () => {
    const slot = mostRecentSlot(new Date('2026-01-01T00:05:00Z'), AT);
    expect(slot.toISOString()).toBe('2025-12-31T08:30:00.000Z');
  });

  // Two ticks inside the same day must resolve to the identical slot, or the
  // claim predicate (worker_job_run.slot_at < EXCLUDED.slot_at) would let the
  // job re-run on every interval instead of once.
  it('is stable across ticks within one slot period', () => {
    const a = mostRecentSlot(new Date('2026-08-01T08:31:00Z'), AT);
    const b = mostRecentSlot(new Date('2026-08-01T20:00:00Z'), AT);
    expect(a.getTime()).toBe(b.getTime());
  });
});
