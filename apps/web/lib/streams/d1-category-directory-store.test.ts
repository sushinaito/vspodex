// @vitest-environment node
// The category store refuses any read its request was not admitted for
// (cloudflare/search-budget.ts, classes `category` and `index`), before any
// SQL, so a path the Worker classifier misses fails closed on D1.
import { describe, expect, it } from 'vitest';
import { NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import {
  currentNativeWebContext,
  withNativeWebStorage,
  type NativeSearchAdmission,
  type NativeWebBinding,
} from '@/lib/db/native-web-context';
import { isSearchBusyError } from '@/lib/search/budget-error';
import { createD1CategoryDirectoryStore } from './d1-category-directory-store';

/** Every statement reports `rows` rows read and returns no rows. */
function fake(rows = 10) {
  const calls: string[] = [];
  const statement = (sql: string): Record<string, unknown> => ({ sql, bind: () => statement(sql) });
  const binding = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { sql: string }[]) => {
      calls.push(statements.map((s) => s.sql).join('|'));
      return statements.map(() => ({ success: true, results: [], meta: { rows_read: rows, rows_written: 0, size_after: 0 } }));
    },
  } as unknown as NativeWebBinding;
  return { binding, calls };
}
const options = { namespace: 'category-store-test', textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD };
const admission = (state: NativeSearchAdmission['state'], ceilingRows = 1_000_000): NativeSearchAdmission =>
  ({ state, ceilingRows, retryAfterSeconds: 42 });
type Store = ReturnType<typeof createD1CategoryDirectoryStore>;
const scoped = <T>(f: ReturnType<typeof fake>, search: NativeSearchAdmission | undefined, run: (store: Store) => Promise<T>) =>
  withNativeWebStorage({ binding: f.binding, ...options, ...(search ? { search } : {}) },
    () => run(createD1CategoryDirectoryStore(currentNativeWebContext()!.binding)));
const READS: Array<[string, (store: Store) => Promise<unknown>]> = [
  ['gameTotals', (s) => s.gameTotals()],
  ['typeTotals', (s) => s.typeTotals()],
  ['liveTiles', (s) => s.liveTiles()],
  ['indexRows', (s) => s.indexRows()],
];
const busy = (error: unknown) => isSearchBusyError(error) && error.retryAfterSeconds === 42;

describe('category store admission gate', () => {
  it.each(READS)('%s refuses a denied or exempt request before any SQL', async (_, read) => {
    for (const state of ['denied', 'exempt'] as const) {
      const f = fake();
      await expect(scoped(f, admission(state), read)).rejects.toSatisfy(busy);
      expect(f.calls, state).toEqual([]);
    }
  });

  it.each(READS)('%s reads for an admitted request', async (_, read) => {
    const f = fake();
    await expect(scoped(f, admission('admitted'), read)).resolves.toBeDefined();
    expect(f.calls.length).toBeGreaterThan(0);
  });

  it.each(READS)('%s is ungated without an admission (tests and the parity harness)', async (_, read) => {
    const f = fake();
    await expect(scoped(f, undefined, read)).resolves.toBeDefined();
    expect(f.calls.length).toBeGreaterThan(0);
  });

  it('refuses the next statement once an admitted request has read its ceiling', async () => {
    const f = fake(100);
    // gameTotals reads the totals, then box art: the second read starts at 100 rows.
    await expect(scoped(f, admission('admitted', 100), (s) => s.gameTotals())).rejects.toSatisfy(busy);
    expect(f.calls).toHaveLength(1);
    const g = fake(100);
    await expect(scoped(g, admission('admitted', 101), async (s) => { await s.gameTotals(); return s.typeTotals(); })).rejects.toSatisfy(busy);
    expect(g.calls).toHaveLength(2);
  });
});
