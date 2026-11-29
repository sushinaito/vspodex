import { describe, expect, it } from 'vitest';
import {
  createModelExhaustionRegistry,
  type ExhaustionRecord,
} from './model-exhaustion';

const NOW = Date.UTC(2026, 4, 29, 12, 0, 0); // 2026-05-29T12:00:00Z
const NEXT_DAY = Date.UTC(2026, 4, 30, 7, 0, 0); // exact next Pacific midnight

describe('modelExhaustionRegistry', () => {
  it('mark -> isExhausted within the same Pacific day', () => {
    const reg = createModelExhaustionRegistry();
    expect(reg.isExhausted('gemini', NOW)).toBe(false);
    reg.markExhausted('gemini', NOW);
    expect(reg.isExhausted('gemini', NOW)).toBe(true);
    // Another model unaffected.
    expect(reg.isExhausted('gemma', NOW)).toBe(false);
  });

  it('resets automatically at the next Pacific day', () => {
    const reg = createModelExhaustionRegistry();
    reg.markExhausted('gemini', NOW);
    expect(reg.isExhausted('gemini', NOW)).toBe(true);
    // Cross into the next Pacific day -> stale entry dropped, eligible again.
    expect(reg.isExhausted('gemini', NEXT_DAY)).toBe(false);
    // The stale entry was pruned by the check above.
    expect(reg.size()).toBe(0);
  });

  it('allExhausted is true only when every configured model is exhausted', () => {
    const reg = createModelExhaustionRegistry();
    const models = ['gemini', 'gemma'];
    expect(reg.allExhausted(models, NOW)).toBe(false);
    reg.markExhausted('gemini', NOW);
    expect(reg.allExhausted(models, NOW)).toBe(false); // gemma still alive
    reg.markExhausted('gemma', NOW);
    expect(reg.allExhausted(models, NOW)).toBe(true);
  });

  it('allExhausted with a single configured model', () => {
    const reg = createModelExhaustionRegistry();
    expect(reg.allExhausted(['gemini'], NOW)).toBe(false);
    reg.markExhausted('gemini', NOW);
    expect(reg.allExhausted(['gemini'], NOW)).toBe(true);
  });

  it('allExhausted resets at next Pacific day', () => {
    const reg = createModelExhaustionRegistry();
    reg.markExhausted('gemini', NOW);
    reg.markExhausted('gemma', NOW);
    expect(reg.allExhausted(['gemini', 'gemma'], NOW)).toBe(true);
    expect(reg.allExhausted(['gemini', 'gemma'], NEXT_DAY)).toBe(false);
  });

  it('allExhausted returns false for an empty model list (never short-circuit)', () => {
    const reg = createModelExhaustionRegistry();
    expect(reg.allExhausted([], NOW)).toBe(false);
    expect(reg.allExhausted([''], NOW)).toBe(false);
  });

  it('resetAtFor returns the earliest reset among exhausted models', () => {
    const reg = createModelExhaustionRegistry();
    reg.markExhausted('gemini', NOW);
    expect(reg.resetAtFor(['gemini', 'gemma'], NOW)).toBe('2026-05-30T07:00:00.000Z');
  });
});

/**
 * Cross-process persistence (migration 0033) survives worker restarts. `hydrate`
 * seeds the Map from `llm_model_exhaustion`; `setPersister` is how the mark
 * gets there in the first place (markExhausted is called from the LLM HTTP
 * path, which has no db handle).
 */
describe('modelExhaustionRegistry persistence hooks', () => {
  it('notifies the persister on the first mark of a Pacific day', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));

    reg.markExhausted('gemini', NOW);
    expect(writes).toEqual([
      { model: 'gemini', day: '2026-05-29', resetAt: '2026-05-30T07:00:00.000Z' },
    ]);
  });

  it('does not re-write on repeat marks within the same Pacific day', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));

    reg.markExhausted('gemini', NOW);
    reg.markExhausted('gemini', NOW + 60_000);
    reg.markExhausted('gemini', NOW + 120_000);
    // The row is a pure function of (model, day) — one write is enough.
    expect(writes).toHaveLength(1);
    // A DIFFERENT model is its own bucket, so it does write.
    reg.markExhausted('gemma', NOW);
    expect(writes.map((w) => w.model)).toEqual(['gemini', 'gemma']);
  });

  it('writes again after a Pacific-day rollover', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));

    reg.markExhausted('gemini', NOW);
    reg.markExhausted('gemini', NEXT_DAY);
    expect(writes.map((w) => w.day)).toEqual(['2026-05-29', '2026-05-30']);
  });

  it('a throwing persister never breaks the in-memory guard', () => {
    const reg = createModelExhaustionRegistry();
    reg.setPersister(() => {
      throw new Error('relation "llm_model_exhaustion" does not exist');
    });
    expect(() => reg.markExhausted('gemini', NOW)).not.toThrow();
    expect(reg.isExhausted('gemini', NOW)).toBe(true);
  });

  it('setPersister(null) detaches the sink', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));
    reg.setPersister(null);
    reg.markExhausted('gemini', NOW);
    expect(writes).toHaveLength(0);
  });
});

describe('modelExhaustionRegistry.hydrate', () => {
  it('restores a stored mark so a fresh process skips the dead model', () => {
    const reg = createModelExhaustionRegistry();
    expect(reg.isExhausted('gemini', NOW)).toBe(false);

    const loaded = reg.hydrate(
      [{ model: 'gemini', resetAt: '2026-05-30T07:00:00.000Z' }],
      NOW,
    );
    expect(loaded).toBe(1);
    expect(reg.isExhausted('gemini', NOW)).toBe(true);
    expect(reg.resetAtFor(['gemini'], NOW)).toBe('2026-05-30T07:00:00.000Z');
  });

  it('hydrated entries still expire at the next Pacific midnight', () => {
    const reg = createModelExhaustionRegistry();
    reg.hydrate([{ model: 'gemini', resetAt: '2026-05-30T07:00:00.000Z' }], NOW);
    expect(reg.isExhausted('gemini', NEXT_DAY)).toBe(false);
  });

  it('does not fire the persister (the record came FROM the store)', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));
    reg.hydrate([{ model: 'gemini', resetAt: '2026-05-30T07:00:00.000Z' }], NOW);
    expect(writes).toHaveLength(0);
  });

  it('never overwrites a mark made in this process', () => {
    const reg = createModelExhaustionRegistry();
    reg.markExhausted('gemini', NOW);
    const loaded = reg.hydrate(
      // A stale-looking resetAt from an older row must not clobber the
      // in-process mark, which is at least as recent.
      [{ model: 'gemini', resetAt: '1999-01-01T00:00:00.000Z' }],
      NOW,
    );
    expect(loaded).toBe(0);
    expect(reg.resetAtFor(['gemini'], NOW)).toBe('2026-05-30T07:00:00.000Z');
  });

  it('skips blank model names and missing resetAt without inventing a pause', () => {
    const reg = createModelExhaustionRegistry();
    const loaded = reg.hydrate(
      [
        { model: '', resetAt: '2026-05-30T07:00:00.000Z' },
        { model: 'gemma', resetAt: '' },
      ],
      NOW,
    );
    expect(loaded).toBe(0);
    expect(reg.isExhausted('gemma', NOW)).toBe(false);
  });
});

describe('Pacific provider exhaustion recovery', () => {
  it('does not reset or persist again at UTC midnight within the same quota day', () => {
    const reg = createModelExhaustionRegistry();
    const writes: ExhaustionRecord[] = [];
    reg.setPersister((r) => writes.push(r));
    reg.markExhausted('gemini', Date.parse('2026-09-11T23:59:00Z'));
    const afterUtcMidnight = Date.parse('2026-09-12T00:01:00Z');
    expect(reg.isExhausted('gemini', afterUtcMidnight)).toBe(true);
    reg.markExhausted('gemini', afterUtcMidnight);
    expect(writes).toEqual([{ model: 'gemini', day: '2026-09-11', resetAt: '2026-09-12T07:00:00.000Z' }]);
  });

  it('honors a stored actual resetAt within a quota day', () => {
    const reg = createModelExhaustionRegistry();
    const resetAt = NOW + 3600000;
    reg.hydrate([{ model: 'gemini', resetAt: new Date(resetAt).toISOString() }], NOW);
    expect(reg.isExhausted('gemini', resetAt - 1)).toBe(true);
    expect(reg.isExhausted('gemini', resetAt)).toBe(false);
    expect(reg.size()).toBe(0);
  });

  it('does not hydrate an expired or malformed stored mark', () => {
    const reg = createModelExhaustionRegistry();
    expect(reg.hydrate([
      { model: 'gemini', resetAt: new Date(NOW).toISOString() },
      { model: 'gemma', resetAt: 'invalid' },
    ], NOW)).toBe(0);
  });
});
