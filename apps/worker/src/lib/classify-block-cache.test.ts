import { describe, expect, it } from 'vitest';
import {
  createClassifyBlockCache,
  createClassifyAttemptCache,
  blockTtlDays,
  DEFAULT_BLOCK_TTL_DAYS,
} from './classify-block-cache';

describe('classifyBlockCache', () => {

  it('evicts the least-recently-used entry past max capacity', () => {
    const cache = createClassifyBlockCache(3);
    cache.markBlocked('s1', 'PROHIBITED_CONTENT');
    cache.markBlocked('s2', 'PROHIBITED_CONTENT');
    cache.markBlocked('s3', 'PROHIBITED_CONTENT');
    expect(cache.size()).toBe(3);

    // Adding a fourth entry should drop s1 (the oldest insertion).
    cache.markBlocked('s4', 'PROHIBITED_CONTENT');
    expect(cache.size()).toBe(3);
    expect(cache.isBlocked('s1')).toBe(false);
    expect(cache.isBlocked('s2')).toBe(true);
    expect(cache.isBlocked('s3')).toBe(true);
    expect(cache.isBlocked('s4')).toBe(true);
  });

  it('refreshes LRU position on isBlocked access', () => {
    const cache = createClassifyBlockCache(3);
    cache.markBlocked('s1', 'PROHIBITED_CONTENT');
    cache.markBlocked('s2', 'PROHIBITED_CONTENT');
    cache.markBlocked('s3', 'PROHIBITED_CONTENT');

    // Touch s1 — it should now be the most-recently-used, so adding a
    // fourth entry evicts s2 (the new LRU), not s1.
    expect(cache.isBlocked('s1')).toBe(true);
    cache.markBlocked('s4', 'PROHIBITED_CONTENT');

    expect(cache.isBlocked('s1')).toBe(true);
    expect(cache.isBlocked('s2')).toBe(false);
    expect(cache.isBlocked('s3')).toBe(true);
    expect(cache.isBlocked('s4')).toBe(true);
  });

  it('refreshes LRU position on re-marking an existing entry', () => {
    const cache = createClassifyBlockCache(3);
    cache.markBlocked('s1', 'PROHIBITED_CONTENT');
    cache.markBlocked('s2', 'PROHIBITED_CONTENT');
    cache.markBlocked('s3', 'PROHIBITED_CONTENT');

    // Re-marking s1 should refresh its position. Adding s4 then evicts s2.
    cache.markBlocked('s1', 'PROHIBITED_CONTENT');
    cache.markBlocked('s4', 'PROHIBITED_CONTENT');

    expect(cache.isBlocked('s1')).toBe(true);
    expect(cache.isBlocked('s2')).toBe(false);
    expect(cache.isBlocked('s3')).toBe(true);
    expect(cache.isBlocked('s4')).toBe(true);
  });
});

/**
 * Lease length for the PERSISTED block row (migration 0033). A `0` or a
 * garbage env value must not be honoured: `expires_at = now() + 0 days` is a
 * lease that has already lapsed, which silently disables the cross-process
 * guard and puts us back to 48 wasted Gemini requests/day per blocked stream.
 */
describe('blockTtlDays', () => {
  it('defaults when the env var is unset or empty', () => {
    expect(blockTtlDays(undefined)).toBe(DEFAULT_BLOCK_TTL_DAYS);
    expect(blockTtlDays('')).toBe(DEFAULT_BLOCK_TTL_DAYS);
  });

  it('honours a positive override', () => {
    expect(blockTtlDays('7')).toBe(7);
    expect(blockTtlDays('0.5')).toBe(0.5);
  });

  it('falls back rather than writing an already-expired lease', () => {
    expect(blockTtlDays('0')).toBe(DEFAULT_BLOCK_TTL_DAYS);
    expect(blockTtlDays('-1')).toBe(DEFAULT_BLOCK_TTL_DAYS);
    expect(blockTtlDays('forever')).toBe(DEFAULT_BLOCK_TTL_DAYS);
    expect(blockTtlDays('Infinity')).toBe(DEFAULT_BLOCK_TTL_DAYS);
  });
});

describe('classifyAttemptCache (cooldown, not blacklist)', () => {

  it('cools down for the window after a failed attempt, then re-allows', () => {
    const cache = createClassifyAttemptCache({ cooldownMs: 1000 });
    const t0 = 10_000;
    cache.markAttempted('s1', t0);
    // Inside the window → skipped.
    expect(cache.isCoolingDown('s1', t0 + 500)).toBe(true);
    // At/after the window → eligible again (CONSERVATIVE: never permanent).
    expect(cache.isCoolingDown('s1', t0 + 1000)).toBe(false);
    expect(cache.isCoolingDown('s1', t0 + 5000)).toBe(false);
  });

  it('drops the entry once the cooldown elapses so attempts do not escalate forever', () => {
    const cache = createClassifyAttemptCache({ cooldownMs: 1000 });
    const t0 = 10_000;
    const first = cache.markAttempted('s1', t0);
    expect(first.attempts).toBe(1);
    // Reading after expiry both returns false AND forgets the entry.
    expect(cache.isCoolingDown('s1', t0 + 2000)).toBe(false);
    expect(cache.size()).toBe(0);
    // A subsequent failure starts a fresh count, not attempts=3.
    const second = cache.markAttempted('s1', t0 + 3000);
    expect(second.attempts).toBe(1);
  });

  it('increments the attempt count when re-marked inside the window', () => {
    const cache = createClassifyAttemptCache({ cooldownMs: 10_000 });
    const t0 = 10_000;
    expect(cache.markAttempted('s1', t0).attempts).toBe(1);
    expect(cache.markAttempted('s1', t0 + 100).attempts).toBe(2);
    expect(cache.markAttempted('s1', t0 + 200).attempts).toBe(3);
  });

  it('re-arms the cooldown window from the most recent attempt', () => {
    const cache = createClassifyAttemptCache({ cooldownMs: 1000 });
    const t0 = 10_000;
    cache.markAttempted('s1', t0);
    // Re-mark near the end of the first window pushes cooldownUntil out.
    cache.markAttempted('s1', t0 + 900);
    expect(cache.isCoolingDown('s1', t0 + 1500)).toBe(true); // still within re-armed window
    expect(cache.isCoolingDown('s1', t0 + 1900)).toBe(false);
  });

  it('evicts the least-recently-used entry past max capacity', () => {
    const cache = createClassifyAttemptCache({ maxEntries: 2, cooldownMs: 10_000 });
    const t0 = 10_000;
    cache.markAttempted('s1', t0);
    cache.markAttempted('s2', t0);
    cache.markAttempted('s3', t0); // evicts s1
    expect(cache.size()).toBe(2);
    expect(cache.isCoolingDown('s1', t0 + 1)).toBe(false); // evicted → eligible
    expect(cache.isCoolingDown('s2', t0 + 1)).toBe(true);
    expect(cache.isCoolingDown('s3', t0 + 1)).toBe(true);
  });
});
